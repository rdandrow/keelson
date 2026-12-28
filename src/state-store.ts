// The state store (docs/architecture.md, seam 6): everything that must outlive an
// instance, as objects under keys `<owner id>/<project>/<kind>/<instance>/<rest>`. A
// directory on the owner's machine is the first implementation and a shared store the
// second (plan step 7.2).
import { appendFileSync, chmodSync, chownSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { escapeText } from "./schema.ts";
import { Failure, message } from "./tools.ts";

// How a keeper reaches its part of the store: a directory of this machine, mounted into
// its container, and the user its process has to be to write there.
export interface KeeperMount {
  source: string;
  user?: string;
}

export interface StateStore {
  // Where it is, for a person.
  place: string;
  // Writes an object whole: a reader gets the old one or the new one.
  put(key: string, bytes: Buffer): Promise<void>;
  // Adds to the end of an object, making it if it isn't there. Only event logs use it.
  append(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  // Lets one instance's keeper write what is under a prefix, and nothing else.
  mount(prefix: string): Promise<KeeperMount>;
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

// "node", the user the keeper's image runs as (docker/keeper.Dockerfile).
const KEEPER_USER = 1000;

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
  const makeDirectory = (path: string) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    // The root may have been made by something else, with another mode.
    chmodSync(root, 0o700);
  };
  const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
  const directoryOf = (prefix: string) => {
    if (!prefix.endsWith("/")) throw new Failure(`a prefix ends in "/": ${escapeText(prefix)}`);
    return join(root, check(prefix.slice(0, -1)));
  };
  return {
    place: root,
    async put(key, bytes) {
      const path = join(root, check(key));
      attempt("write", key, () => {
        makeDirectory(dirname(path));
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
    async append(key, bytes) {
      const path = join(root, check(key));
      attempt("write", key, () => {
        makeDirectory(dirname(path));
        appendFileSync(path, bytes, { mode: 0o600 });
      });
    },
    async mount(prefix) {
      const source = directoryOf(prefix);
      return attempt("open", prefix, () => {
        makeDirectory(source);
        const [uid, gid] = [process.getuid?.(), process.getgid?.()];
        if (uid === undefined || gid === undefined) return { source };
        if (uid !== 0) return { source, user: `${uid}:${gid}` };
        // The keeper doesn't run as root because the owner does: it gets the directory.
        chownSync(source, KEEPER_USER, KEEPER_USER);
        return { source, user: `${KEEPER_USER}:${KEEPER_USER}` };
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
      const from = directoryOf(prefix);
      return attempt("list", prefix, () => {
        try {
          return readdirSync(from, { recursive: true, withFileTypes: true })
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
