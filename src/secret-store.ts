// Where an owner's sign-ins are kept on their own machine (plan step 1.5): the
// operating system's keychain where there is one to ask, and otherwise files only the
// owner can read. A secret reaches a command on its input, never in its arguments,
// which others on the machine can read.
//
// Tested by hand on macOS 26 with `security`. `secret-tool` is unverified: its use
// here follows its manual page (docs/credentials.md, "Still unverified").
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeText } from "./schema.ts";
import { Failure, message, type ExecResult, type Tools } from "./tools.ts";

export interface SecretStore {
  kind: "keychain" | "keyring" | "file";
  // undefined when nothing is kept under the name.
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  // Done when nothing is kept under the name, whether or not anything was.
  delete(name: string): Promise<void>;
}

export interface SecretStoreOptions {
  platform: NodeJS.Platform;
  tools: Tools;
  // Where the files go when no keychain answers.
  directory: string;
}

const SERVICE = "dev.keelson.sign-in";

// An instance's ID: a name is part of a command line and of a path.
function check(name: string): string {
  if (!/^[a-z0-9]([a-z0-9-]{0,70}[a-z0-9])?$/.test(name)) throw new Failure(`${escapeText(name)} isn't an instance's name`);
  return name;
}

// A keychain keeps text, and `security -i` reads a line of words: any value goes in as
// letters and digits.
// `security -i` stops reading a line a little past 4,000 characters (it took 3,000 and
// failed at 4,070, on macOS 26). A sign-in is a few hundred. One limit for every store,
// so what one machine keeps another can.
const LONGEST = 2000;

function sized(name: string, value: string): string {
  if (Buffer.byteLength(value, "utf8") > LONGEST) throw new Failure(`the sign-in of ${name} is longer than can be kept`);
  return value;
}

const pack = (value: string) => Buffer.from(value, "utf8").toString("base64");
const unpack = (text: string) => Buffer.from(text.trim(), "base64").toString("utf8");

type Run = (args: readonly string[], input?: string) => Promise<ExecResult>;

function runner(tools: Tools, command: string): Run {
  return async (args, input) => {
    try {
      return await tools.exec(command, args, input === undefined ? {} : { input });
    } catch (e) {
      // The program isn't there. Never its output: it may hold what it was given.
      return { code: 127, stdout: "", stderr: message(e) };
    }
  };
}

// macOS's exit code for an item that isn't in the keychain (errSecItemNotFound).
const NOT_FOUND = 44;

function keychain(tools: Tools): SecretStore {
  const run = runner(tools, "security");
  const failed = (what: string, name: string, r: ExecResult) => new Refused(`can't ${what} the sign-in of ${name} ${what === "keep" ? "in" : "from"} the keychain (security exited with ${r.code})`, `security exited with ${r.code}`);
  return {
    kind: "keychain",
    async get(name) {
      const r = await run(["find-generic-password", "-a", check(name), "-s", SERVICE, "-w"]);
      if (r.code === NOT_FOUND) return undefined;
      if (r.code !== 0) throw failed("read", name, r);
      return unpack(r.stdout);
    },
    async set(name, value) {
      // `security` takes a password as an argument, or typed. Its interactive mode reads
      // whole commands from its input, which is how the value stays out of the arguments.
      const r = await run(["-i"], `add-generic-password -U -a ${check(name)} -s ${SERVICE} -w ${pack(sized(name, value))}\n`);
      if (r.code !== 0) throw failed("keep", name, r);
    },
    async delete(name) {
      const r = await run(["delete-generic-password", "-a", check(name), "-s", SERVICE]);
      if (r.code !== 0 && r.code !== NOT_FOUND) throw failed("delete", name, r);
    },
  };
}

function keyring(run: Run): SecretStore {
  const of = (name: string) => ["service", SERVICE, "account", check(name)];
  const failed = (what: string, name: string, r: ExecResult) => new Refused(`can't ${what} the sign-in of ${name} ${what === "keep" ? "in" : "from"} the keyring (secret-tool exited with ${r.code})`, `secret-tool exited with ${r.code}`);
  return {
    kind: "keyring",
    async get(name) {
      const r = await run(["lookup", ...of(name)]);
      // It exits with 1 and says nothing for a name it doesn't hold.
      if (r.code === 1 && r.stdout === "" && r.stderr.trim() === "") return undefined;
      if (r.code !== 0) throw failed("read", name, r);
      return unpack(r.stdout);
    },
    async set(name, value) {
      const r = await run(["store", "--label", `Keelson sign-in for ${check(name)}`, ...of(name)], pack(sized(name, value)));
      if (r.code !== 0) throw failed("keep", name, r);
    },
    async delete(name) {
      const r = await run(["clear", ...of(name)]);
      if (r.code !== 0) throw failed("delete", name, r);
    },
  };
}

// Group or other may do nothing with it.
const OTHERS = 0o077;

function files(directory: string): SecretStore {
  const open = (path: string) => (statSync(path).mode & OTHERS) !== 0;
  const exposed = (what: string) => new Failure(`${escapeText(what)} can be read or changed by others on this machine, so the sign-ins in it aren't used. Delete it, and sign in again`);
  const ready = () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (open(directory)) throw exposed(directory);
  };
  const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
  return {
    kind: "file",
    async get(name) {
      const path = join(directory, check(name));
      try {
        if (open(directory) || open(path)) throw exposed(path);
        return readFileSync(path, "utf8");
      } catch (e) {
        if (missing(e)) return undefined;
        if (e instanceof Failure) throw e;
        throw new Failure(`can't read the sign-in of ${name}: ${escapeText(message(e))}`);
      }
    },
    async set(name, value) {
      const path = join(directory, check(name));
      // Beside it first, so a write that stops part way leaves the old one whole.
      const next = `${path}.${process.pid}.next`;
      try {
        sized(name, value);
        ready();
        // A new file, whatever an earlier command left under the name.
        rmSync(next, { force: true });
        writeFileSync(next, value, { mode: 0o600, flag: "wx" });
        renameSync(next, path);
      } catch (e) {
        if (e instanceof Failure) throw e;
        throw new Failure(`can't keep the sign-in of ${name}: ${escapeText(message(e))}`);
      } finally {
        rmSync(next, { force: true });
      }
    },
    async delete(name) {
      try {
        rmSync(join(directory, check(name)), { force: true });
      } catch (e) {
        throw new Failure(`can't delete the sign-in of ${name}: ${escapeText(message(e))}`);
      }
    },
  };
}

// A keychain with the files behind it. A sign-in the keychain doesn't take is kept in a
// file, and the owner is told. One is looked for in both, and deleted from both: a
// file a session without the keychain left would otherwise outlive its instance, with
// a token good for months in it.
function behind(first: SecretStore, second: SecretStore, directory: string, tools: Tools): SecretStore {
  return {
    kind: first.kind,
    async get(name) {
      // The file first: there is one only when the keychain refused a later sign-in than
      // the one it holds.
      return (await second.get(name)) ?? (await first.get(name));
    },
    async set(name, value) {
      try {
        await first.set(name, value);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        await second.set(name, value);
        tools.log(`the ${first.kind} didn't take the sign-in of ${name} (${e.why}), so it is kept in a file only you can read, in ${escapeText(directory)}`);
        return;
      }
      await second.delete(name);
    },
    async delete(name) {
      // A file that can't be read (others can reach its directory) is still one to delete.
      const inFile = await second.get(name).then((value) => value !== undefined, () => true);
      await second.delete(name);
      try {
        await first.delete(name);
      } catch (e) {
        // A keychain that refused the sign-in, which went to the file, refuses this too.
        if (!inFile || !(e instanceof Refused)) throw e;
        tools.log(`the ${first.kind} wasn't asked to delete the sign-in of ${name} (${e.why}): it was kept in a file, which is deleted`);
      }
    },
  };
}

// A keychain's own refusal, as against a value Keelson won't give it.
class Refused extends Failure {
  why: string;
  constructor(text: string, why: string) {
    super(text);
    this.why = why;
  }
}

// The store for this machine. On Linux the keyring is asked for a name it can't hold:
// a keyring that answers "no" is one that works, and anything else (the program isn't
// installed, no service runs, the keyring is locked) means files.
//
// A keychain can answer in one session and not in the next (a desk, then SSH), so the
// files stand behind it: see `behind`.
export async function secretStore({ platform, tools, directory }: SecretStoreOptions): Promise<SecretStore> {
  if (platform === "darwin") return behind(keychain(tools), files(directory), directory, tools);
  if (platform === "linux") {
    const run = runner(tools, "secret-tool");
    const probe = await run(["lookup", "service", SERVICE, "account", "keelson-probe"]);
    if ((probe.code === 0 || probe.code === 1) && probe.stderr.trim() === "") return behind(keyring(run), files(directory), directory, tools);
    tools.log(`no keyring answers on this machine, so sign-ins are kept in files only you can read, in ${escapeText(directory)}`);
  }
  return files(directory);
}
