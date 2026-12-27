// The state store (docs/architecture.md, seam 6): everything that must outlive an
// instance, as objects under keys `<owner id>/<project>/<kind>/<instance>/<rest>`. A
// directory on the owner's machine is the first implementation and a shared store the
// second (plan step 7.2). `append` joins it with the event log (1.6).
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { escapeText } from "./schema.ts";
import { Failure, message } from "./tools.ts";

export interface StateStore {
  // Where it is, for a person.
  place: string;
  // Writes an object whole: a reader gets the old one or the new one.
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  // The keys under a prefix, which ends in "/": `12/` never takes in `123/`.
  list(prefix: string): Promise<string[]>;
  // Removes one object, or everything under a prefix.
  delete(keyOrPrefix: string): Promise<void>;
}

// A name an instance gave a file becomes part of a key, and a key becomes a path here,
// so what a key may hold is a short list. A part that is only dots would lead elsewhere.
const PART = /^(?!\.+$)[A-Za-z0-9._-]{1,200}$/;

export function validKey(key: string): boolean {
  return key.length <= 900 && key.split("/").every((part) => PART.test(part));
}

function check(key: string): string {
  if (!validKey(key)) throw new Failure(`not a name the state store takes: ${escapeText(key)}`);
  return key;
}

// Where the local store is: the XDG base directory for state, on macOS too. One that
// isn't absolute is ignored, as the XDG specification says.
export function localStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env["XDG_STATE_HOME"];
  return join(base !== undefined && isAbsolute(base) ? base : join(homedir(), ".local", "state"), "keelson");
}

function running(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (e) {
    // Someone else's process can't be signalled, and is there.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// What it holds is as sensitive as everything the agent read, so only the owner's
// account on this machine can open it.
export function localStore(directory: string): StateStore {
  const root = resolve(directory);
  const attempt = <T>(what: string, key: string, act: () => T): T => {
    try {
      return act();
    } catch (e) {
      throw new Failure(`can't ${what} ${escapeText(key)} in the state store (${escapeText(root)}): ${escapeText(message(e))}`);
    }
  };
  const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
  return {
    place: root,
    async put(key, bytes) {
      const path = join(root, check(key));
      attempt("write", key, () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        // The root may have been made by something else, with another mode.
        chmodSync(root, 0o700);
        // A key can't hold "~", so this is never another object.
        const partial = `${path}~${process.pid}`;
        // What a killed command left half written goes, unless its process still runs.
        for (const name of readdirSync(dirname(path))) {
          const [own, pid] = name.split("~");
          if (own === basename(path) && pid !== undefined && !running(Number(pid))) rmSync(join(dirname(path), name), { force: true });
        }
        try {
          writeFileSync(partial, bytes, { mode: 0o600 });
          renameSync(partial, path);
        } catch (e) {
          rmSync(partial, { force: true });
          throw e;
        }
      });
    },
    async get(key) {
      const path = join(root, check(key));
      return attempt("read", key, () => {
        try {
          return readFileSync(path);
        } catch (e) {
          if (absent(e)) return undefined;
          throw e;
        }
      });
    },
    async list(prefix) {
      if (!prefix.endsWith("/")) throw new Failure(`a prefix ends in "/": ${escapeText(prefix)}`);
      const from = check(prefix.slice(0, -1));
      return attempt("list", prefix, () => {
        try {
          return readdirSync(join(root, from), { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
            .filter(validKey)
            .sort();
        } catch (e) {
          if (absent(e)) return [];
          throw e;
        }
      });
    },
    async delete(keyOrPrefix) {
      // By directory, so what a killed command left half written goes too.
      const recursive = keyOrPrefix.endsWith("/");
      const path = join(root, check(recursive ? keyOrPrefix.slice(0, -1) : keyOrPrefix));
      attempt("delete", keyOrPrefix, () => rmSync(path, { force: true, recursive, maxRetries: 3 }));
    },
  };
}
