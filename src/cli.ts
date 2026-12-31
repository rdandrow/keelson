#!/usr/bin/env node
// The keelson command. `validate` checks a manifest, `build` builds its image, and
// `up`, `list`, `attach`, `run` and `down` run instances of it (plan steps 1.2 to 1.4,
// docs/plans/keelson-v1.md).
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Backend } from "./backend.ts";
import { build, parsePlatform } from "./build.ts";
import { dockerBackend } from "./docker-backend.ts";
import { gitHub } from "./github.ts";
import { gitHubIdentity } from "./github-identity.ts";
import { lastOwnerFile, type Identity, type LastOwner } from "./identity.ts";
import { readModelKey } from "./model-key.ts";
import { secretStore } from "./secret-store.ts";
import type { CredentialName } from "./keeper.ts";
import { attach, down, list, listSaved, NoInstance, resume, run as runInstance, savedInstance, signInFor, up, workBranch, type Context, type Instance, type RulesAfterSignIn } from "./lifecycle.ts";
import { LOCK_FILE, PLATFORMS, serializeLock, validateLock, type Lock, type Platform } from "./lock.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { escapeControls, escapeText } from "./schema.ts";
import { GITHUB, GITHUB_API, parseRepo } from "./broker.ts";
import { readRules, type Rules } from "./rules.ts";
import { holdsWork, type SavedWork } from "./saved-work.ts";
import type { Outcome } from "./session.ts";
import { localStore, localStorePath, type StateStore } from "./state-store.ts";
import { Failure, message, type ExecResult, type Tools } from "./tools.ts";
import pkg from "../package.json" with { type: "json" };

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const USAGE = `keelson ${pkg.version}
${pkg.description}

Usage:
  keelson validate [<manifest>]   Check a manifest (default: ./keelson.yaml)
  keelson build [<manifest>]      Build the manifest's image and write keelson.lock
      --platform <platform>       Build for linux/amd64 or linux/arm64 only (default:
                                  both; repeat it to name each)
      --source <directory>        Use the commit checked out in this directory as the
                                  app's code, instead of cloning project.repo
      --update                    Resolve the base image and plugins again
      --push                      Push the images to the manifest's image.registry
  keelson up <repository-url>     Make an instance from the base branch's keelson.yaml
                                  and keelson.lock, and its code
  keelson up <manifest>           The same from a manifest on this machine and the
                                  keelson.lock next to it
      --source <directory>        With a manifest: use the commit checked out in this
                                  directory as the app's code
  keelson up --resume <instance>  Start a stopped or paused instance again, or make a new
                                  one with the work and conversations of one that was
                                  removed. The rules come from the project's repository,
                                  or from a manifest given after it, as above
  keelson list                    Show every instance: its owner, age, the size of its
                                  starting context, and status
      --saved                     Show the removed instances whose work is saved
  keelson attach <instance>       Open Claude Code in an instance, on this terminal, at
                                  its latest conversation. Ends a session left open
      --new                       Start a new conversation
      --shell                     Open a shell instead
  keelson run <instance> <task>   Give Claude Code one task and print its answer. It can
                                  read, and edit files in the checkout and Claude Code's
                                  own memory. It has no shell
      --continue                  Carry on the latest conversation
  keelson down <instance>         Save an instance's work and conversations, and remove it.
                                  Files Git ignores aren't saved: it names them
      --discard                   Save nothing, and delete what is saved of it already
  keelson --version               Print the version
  keelson --help                  Show this help

\`up\` signs you in to GitHub through the project's GitHub App (github.app_client_id in
keelson.yaml): it prints a code to enter on GitHub's page. Your model key is read from
KEELSON_MODEL_KEY_COMMAND, a command that prints it, or from ANTHROPIC_API_KEY.
`;

// What a command may touch outside its arguments. Tests pass their own.
export interface Io {
  // Returns the file's text, or throws.
  readFile(path: string): string;
}

const realIo: Io = { readFile: (path) => readFileSync(path, "utf8") };

// What `build` touches besides: a lock file to write, and Docker, Git and the network.
export interface BuildIo extends Io {
  exists(path: string): boolean;
  writeFile(path: string, text: string): void;
  tools: Tools;
}

// Variables that point Git at one repository whatever directory it runs in. A Git hook
// or alias sets them, and Keelson's Git commands would then act on the user's own
// repository instead of the temporary one they are for.
const GIT_LOCATION = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE", "GIT_NAMESPACE"];

function environment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !GIT_LOCATION.includes(name)));
}

// `progress` is where a shown command's output goes: the user's standard error.
export function createTools(progress: { write(chunk: Buffer | string): unknown }): Tools {
  return {
  exec(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      const env = { ...environment(), ...options.env };
      const source = options.from && spawn(options.from.command, options.from.args, { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      const child = spawn(command, args, {
        cwd: options.cwd,
        env,
        // A build's progress goes straight to the user. Its result is read from
        // files and from standard output, never from the progress.
        stdio: options.interactive ? "inherit" : [options.input === undefined && source === undefined ? "ignore" : "pipe", "pipe", options.show ? "inherit" : "pipe"],
      });
      // A command that ends without reading its input closes the pipe. Its exit code
      // says what happened; the failed write adds nothing.
      child.stdin?.on("error", () => {});
      let sourceFailed: Promise<ExecResult | undefined> = Promise.resolve(undefined);
      if (source === undefined) child.stdin?.end(options.input);
      else {
        let said = "";
        source.stderr?.setEncoding("utf8").on("data", (chunk: string) => (said += chunk));
        source.stdout?.pipe(child.stdin as NodeJS.WritableStream);
        // One that nobody reads any more would wait for ever.
        child.on("close", () => source.stdout?.destroy());
        sourceFailed = new Promise((done) => source.on("close", (code) => done(code === 0 ? undefined : { code: code ?? 1, stdout: "", stderr: said })));
        source.on("error", (e) => {
          child.kill();
          reject(e);
        });
      }
      let stdout = "";
      let stderr = "";
      // Output arrives in pieces that can end inside a character, so each stream is
      // decoded as one text and never piece by piece.
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        // docker push reports its progress on standard output. Keelson's own
        // standard output is kept for its result, so the user sees it on the other.
        if (options.show) progress.write(chunk);
      });
      child.stderr?.on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", async (code) => {
        const own = { code: code ?? 1, stdout, stderr };
        const failed = await sourceFailed;
        // A source cut short because its reader failed isn't the reason.
        resolve(failed === undefined || (own.code !== 0 && failed.stderr === "") ? own : failed);
      });
    });
  },
  async fetchText(url) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.text();
  },
  log: (line) => void progress.write(`keelson: ${line}\n`),
  };
}

// What the instance commands touch besides. Each has a real default; tests, and
// scripts/dev-keelson.ts for the sign-in, give their own.
export interface InstanceIo {
  backend: Backend;
  identity: Identity;
  store: StateStore;
  lastOwner: LastOwner;
  signal: AbortSignal;
  // Where GitHub is, when it isn't GitHub: a test's stand-in.
  github: { web: string; api: string };
  modelKey: NonNullable<Context["modelKey"]>;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

const realTools = createTools(process.stderr);

const realBuildIo: BuildIo = {
  ...realIo,
  exists: existsSync,
  writeFile: (path, text) => writeFileSync(path, text),
  tools: realTools,
};

// Keelson's own directory: the one that holds docker/ and src/.
const KEELSON_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const DEFAULT_MANIFEST = "keelson.yaml";

// Exit codes: 0 success, 1 the command ran and the answer is no (an invalid
// manifest), 2 usage error. Takes its file access as `io` so tests can call it
// directly.
export function run(argv: readonly string[], io: Io = realIo): RunResult {
  const [first, ...rest] = argv;
  let result: RunResult;
  switch (first) {
    case "validate":
      if (rest.length > 1) return usageError(`unexpected argument: ${rest[1]}`);
      if (rest[0]?.startsWith("-")) return usageError(`unknown option: ${rest[0]}`);
      return validate(rest[0] ?? DEFAULT_MANIFEST, io);
    case undefined:
    case "--help":
    case "-h":
      result = { code: 0, stdout: USAGE, stderr: "" };
      break;
    case "--version":
    case "-v":
      result = { code: 0, stdout: `${pkg.version}\n`, stderr: "" };
      break;
    default:
      // An unknown command is reported before any extra arguments it was given.
      return usageError(`unknown command: ${first}`);
  }
  if (rest.length > 0) {
    return usageError(`unexpected argument: ${rest[0]}`);
  }
  return result;
}

// Reads and checks the manifest at `path`. Every command that reads one starts here.
function readManifest(path: string, io: Io): { manifest: Manifest } | { failed: RunResult } {
  // A path is text too: a file's name can hold a line break or an escape sequence.
  const shown = escapeText(path);
  let text: string;
  try {
    text = io.readFile(path);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // The system's message repeats the path.
    return { failed: { code: 1, stdout: "", stderr: `keelson: can't read ${shown}: ${escapeText(why)}\n` } };
  }
  const r = validateManifest(text, pkg.version);
  if (!r.ok) {
    // A parser's message can repeat text from the file (a tag's name, an alias's).
    // validateManifest escapes its errors already; escaping again changes nothing.
    const lines = r.errors.map((error) => `${shown}: ${escapeControls(error)}\n`).join("");
    return { failed: { code: 1, stdout: "", stderr: `${lines}keelson: ${shown} is not a valid manifest\n` } };
  }
  return { manifest: r.manifest };
}

function validate(path: string, io: Io): RunResult {
  const r = readManifest(path, io);
  if ("failed" in r) return r.failed;
  return { code: 0, stdout: `${escapeText(path)}: valid (manifest version ${r.manifest.version})\n`, stderr: "" };
}

// Commands that wait on something outside this process. Everything else is `run`.
export async function main(argv: readonly string[], io: BuildIo & Partial<InstanceIo> = realBuildIo): Promise<RunResult> {
  const [first, ...rest] = argv;
  if (first === "build") return buildCommand(rest, io);
  const command = INSTANCE_COMMANDS.get(first ?? "");
  if (command === undefined) return run(argv, io);
  // Progress names branches and addresses from a manifest or a repository.
  const tools: Tools = { ...io.tools, log: (line) => io.tools.log(escapeControls(line)) };
  const backend = io.backend ?? dockerBackend(tools);
  const now = io.now ?? (() => new Date());
  // The owner's own key goes with their own sign-in: a stand-in's instances get none by default.
  const modelKey = io.modelKey ?? (io.identity === undefined ? async () => (await readModelKey(process.env, tools)) ?? null : undefined);
  const ctx: Context = {
    tools,
    backend,
    identity: io.identity ?? signInToGitHub(tools, backend, io.github ?? { web: GITHUB, api: GITHUB_API }, now, io.sleep ?? sleep),
    store: io.store ?? localStore(localStorePath()),
    lastOwner: io.lastOwner ?? lastOwnerFile(join(localStorePath(), "owner.json")),
    keelsonRoot: KEELSON_ROOT,
    keelsonVersion: pkg.version,
    now,
    sleep: io.sleep ?? sleep,
    ...(io.signal === undefined ? {} : { signal: io.signal }),
    ...(io.github === undefined ? {} : { github: io.github }),
    ...(modelKey === undefined ? {} : { modelKey }),
  };
  try {
    return await command(rest, ctx, io);
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    return { code: 1, stdout: "", stderr: `keelson: ${e.message.split("\n").map(escapeControls).join("\n")}\n` };
  }
}

// The owner's sign-in to GitHub (src/github-identity.ts). Which store keeps it is asked
// of the machine once, when a command first needs a sign-in.
function signInToGitHub(tools: Tools, backend: Backend, addresses: { web: string; api: string }, now: () => Date, pause: (ms: number) => Promise<void>): Identity {
  return lazyIdentity(async () => {
      const directory = join(localStorePath(), "sign-ins");
      return (gitHubIdentity({
        github: gitHub({ addresses, now: () => now().getTime(), sleep: (ms) => pause(ms) }),
        store: await secretStore({ platform: process.platform, tools, directory }),
        directory,
        now: () => now().getTime(),
        log: tools.log,
        engine: () => backend.engine(),
      }));
  });
}

// An identity that is made when something is first asked of it, and then given every
// argument of every call as it came.
export function lazyIdentity(make: () => Promise<Required<Identity>>): Required<Identity> {
  let made: Promise<Required<Identity>> | undefined;
  let there: Required<Identity> | undefined;
  const real = () => (made ??= make().then((identity) => (there = identity)));
  return {
    signIn: async (...args) => (await real()).signIn(...args),
    keep: async (...args) => (await real()).keep(...args),
    stored: async (...args) => (await real()).stored(...args),
    forget: async (...args) => (await real()).forget(...args),
    // Nothing is renewed before the store is asked.
    renewed: (...args) => there?.renewed(...args) ?? false,
    handed: async (...args) => (await real()).handed(...args),
    sweep: async (...args) => (await real()).sweep(...args),
  };
}

const INSTANCE_COMMANDS = new Map([["up", upCommand], ["list", listCommand], ["attach", attachCommand], ["run", runCommand], ["down", downCommand]]);

// An instance command's options and its arguments. `values` names the options that
// take a value, and `flags` those that don't. What follows `--` is never an option, so a
// task can start with "-".
function parse(args: readonly string[], values: readonly string[], flags: readonly string[], most = 1) {
  const options = new Map<string, string>();
  const given: string[] = [];
  let plain = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!plain && arg === "--") plain = true;
    else if (!plain && values.includes(arg)) {
      const value = args[++i];
      if (value === undefined || value === "") return { error: `${arg} needs a value` };
      if (options.has(arg)) return { error: `${arg} was given twice` };
      options.set(arg, value);
    } else if (!plain && flags.includes(arg)) options.set(arg, "");
    else if (!plain && arg.startsWith("-")) return { error: `unknown option: ${escapeText(arg)}` };
    else if (given.length === most) return { error: `unexpected argument: ${escapeText(arg)}` };
    else given.push(arg);
  }
  return { options, argument: given[0], second: given[1] };
}

async function upCommand(args: readonly string[], ctx: Context, io: BuildIo): Promise<RunResult> {
  const p = parse(args, ["--source", "--resume"], []);
  if ("error" in p) return usageError(p.error as string);
  const source = p.options.get("--source");
  const resumed = p.options.get("--resume");
  let work: SavedWork | undefined;
  if (resumed !== undefined) {
    try {
      await resume(resumed, ctx);
      if (p.argument !== undefined || source !== undefined) ctx.tools.log("it was started as it is: a manifest and --source are for one that was removed");
      return { code: 0, stdout: `${resumed}: running\n`, stderr: "" };
    } catch (e) {
      if (!(e instanceof NoInstance)) throw e;
      work = await savedInstance(resumed, ctx);
      if (work === undefined) {
        const owner = ctx.lastOwner.read();
        throw new Failure(`${e.message}, and keelson list --saved the removed ones whose work is saved${owner === undefined ? "" : `, for ${escapeText(owner.login)}, who used Keelson last on this machine`}`);
      }
    }
  }
  const target = p.argument ?? work?.labels.repo;
  // No default: ./keelson.yaml may be on a branch an agent wrote, and the manifest sets
  // what the next instance is allowed.
  if (target === undefined) return usageError("up needs a repository's URL, or a manifest's path");
  let rules: Rules | RulesAfterSignIn;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(target)) {
    if (source !== undefined) return usageError("--source goes with a manifest's path, not a repository's URL");
    // As the manifest's project.repo is: one repository on GitHub, with no sign-in in it.
    const repo = parseRepo(target);
    if (repo === undefined) return usageError("a repository's URL is https://github.com/<owner>/<name>, with no sign-in in it");
    const from = ctx.github === undefined ? target : `${ctx.github.web}/${repo.owner}/${repo.name}`;
    const read = (token?: string) => readRules(target, pkg.version, ctx.tools, from, token);
    const again = work === undefined ? undefined : signInFor(work.labels);
    if (again?.clientId !== undefined) {
      // A removed instance's labels say what to sign in through, so a private repository's
      // rules can be read: with the sign-in, which comes first.
      rules = { request: again, read };
    } else {
      rules = await read().catch((e: unknown) => {
        if (!(e instanceof Failure) || !e.message.startsWith("can't read ")) throw e;
        throw new Failure(`${e.message}. If the repository is private, run keelson up with the path of its checkout's keelson.yaml, which names the GitHub App to sign in through`);
      });
    }
  } else {
    const read = readManifest(target, io);
    if ("failed" in read) return read.failed;
    const lock = readLock(target, io, "");
    if ("failed" in lock) return lock.failed;
    if (lock.lock === undefined) throw new Failure(`there is no ${lock.shown}. Run keelson build first`);
    rules = { manifest: read.manifest, lock: lock.lock };
  }
  const labels = await up(rules, { ...(source === undefined ? {} : { sourceDir: resolve(source) }), ...(work === undefined ? {} : { work }) }, ctx);
  return {
    code: 0,
    stdout: `${labels.instance}: running, on branch ${workBranch(labels.instance)} from ${labels.commit}${work === undefined ? "" : `, with the work saved from ${work.labels.instance}`}\n`,
    stderr: "",
  };
}

async function listCommand(args: readonly string[], ctx: Context): Promise<RunResult> {
  const p = parse(args, [], ["--saved"]);
  if ("error" in p) return usageError(p.error as string);
  if (p.argument !== undefined) return usageError(`unexpected argument: ${escapeText(p.argument)}`);
  if (p.options.has("--saved")) {
    const saved = await listSaved(ctx);
    if (saved.length === 0) return { code: 0, stdout: "No saved work.\n", stderr: "" };
    return { code: 0, stdout: table([["INSTANCE", "PROJECT", "SAVED", "WORK"], ...saved.map((work) => [escapeText(work.labels.instance), escapeText(work.labels.project), `${age(work.saved, ctx.now())} ago`, contents(work)])]), stderr: "" };
  }
  const instances = await list(ctx);
  if (instances.length === 0) return { code: 0, stdout: "No instances.\n", stderr: "" };
  return { code: 0, stdout: table([["INSTANCE", "OWNER", "AGE", "CONTEXT", "STATUS"], ...instances.map((i) => row(i, ctx.now()))]), stderr: "" };
}

// The last column isn't padded.
function table(rows: string[][]): string {
  const widths = (rows[0] as string[]).map((_, column) => Math.max(...rows.map((r) => (r[column] as string).length)));
  return rows.map((r) => `${r.map((cell, i) => (i < r.length - 1 ? cell.padEnd(widths[i] as number) : cell)).join("  ")}\n`).join("");
}

// What saved work consists of.
function contents(work: SavedWork): string {
  const many = (n: number, one: string, more = `${one}s`) => (n === 0 ? [] : [`${n} ${n === 1 ? one : more}`]);
  if (!holdsWork(work)) return "conversations only";
  return [
    ...(work.changed ? ["changed files"] : []), ...many(work.commits, "commit"), ...many(work.stashes, "stash", "stashes"),
    ...many(work.lost, "commit on no branch", "commits on no branch"),
  ].join(", ");
}

const CREDENTIAL_NAMES: Record<CredentialName, string> = { github: "GitHub", model: "the model" };

function row({ group, status, locked, context }: Instance, now: Date): string[] {
  const { instance, owner, created } = group.labels;
  const names = locked.map((name) => CREDENTIAL_NAMES[name]).join(", ");
  const shown = {
    running: "running", unguarded: "unguarded", stopped: "stopped", locked: `locked (${names})`,
    paused: `paused (keelson up --resume ${escapeText(instance)} starts it again)`,
  }[status];
  return [escapeText(instance), escapeText(owner), age(created, now), context === undefined ? "?" : `${(context / 1000).toFixed(1)}k`, shown];
}

export function age(created: string, now: Date): string {
  const seconds = Math.floor((now.getTime() - Date.parse(created)) / 1000);
  if (Number.isNaN(seconds)) return "?";
  if (seconds < 60) return `${Math.max(0, seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

async function attachCommand(args: readonly string[], ctx: Context): Promise<RunResult> {
  const p = parse(args, [], ["--shell", "--new"]);
  if ("error" in p) return usageError(p.error as string);
  if (p.argument === undefined) return usageError("attach needs an instance");
  const options = { shell: p.options.has("--shell"), fresh: p.options.has("--new") };
  if (options.shell && options.fresh) return usageError("--new starts a conversation, and --shell opens none");
  return { code: await attach(p.argument, options, ctx), stdout: "", stderr: "" };
}

async function runCommand(args: readonly string[], ctx: Context): Promise<RunResult> {
  const p = parse(args, [], ["--continue"], 2);
  if ("error" in p) return usageError(p.error as string);
  const { argument: id, second: task } = p;
  if (id === undefined || task === undefined || task.trim() === "") return usageError("run needs an instance and a task, as one quoted argument");
  const outcome = await runInstance(id, task, { resume: p.options.has("--continue") }, ctx);
  const { text, notes, ok } = describe(outcome, escapeText(id));
  return { code: ok ? 0 : 1, stdout: text, stderr: notes.map((note) => `keelson: ${note}\n`).join("") };
}

// What a run's end means for its owner. The answer is the agent's text: its lines are
// kept, and nothing in it can send the terminal a control code.
function describe(outcome: Outcome, id: string): { ok: boolean; text: string; notes: string[] } {
  const goOn = `keelson run --continue ${id} "..." carries it on, and keelson attach ${id} opens it`;
  const no = (note: string) => ({ ok: false, text: "", notes: [note] });
  switch (outcome.kind) {
    case "busy":
      return no(`a session is open in ${id}, or was left open by a terminal that closed. keelson attach ${id} opens it: end it there with /exit, then run the task`);
    case "no-conversation":
      return no(`${id} has no conversation to continue yet`);
    case "time":
      return no(`stopped at the manifest's limits.run.max_time. ${goOn}`);
    case "stopped":
      return no(`the run was ended before it finished. ${goOn}`);
    case "failed":
      return no(`Claude Code didn't finish the task: ${outcome.why}`);
    case "ended": {
      const notes: string[] = [];
      if (outcome.turns) notes.push(`stopped at the manifest's limits.run.max_turns. ${goOn}`);
      else if (!outcome.ok) notes.push("Claude Code reported that the task failed");
      if (outcome.refused.length > 0) notes.push(`refused, because nobody was there to ask: ${outcome.refused.map(escapeText).join(", ")}`);
      const text = outcome.text.replaceAll("\r\n", "\n").trimEnd().replace(/[^\n\t]+/g, escapeControls);
      return { ok: outcome.ok, text: text === "" ? "" : `${text}\n`, notes };
    }
  }
}

async function downCommand(args: readonly string[], ctx: Context): Promise<RunResult> {
  const p = parse(args, [], ["--discard"]);
  if ("error" in p) return usageError(p.error as string);
  if (p.argument === undefined) return usageError("down needs an instance");
  const saved = await down(p.argument, { discard: p.options.has("--discard") }, ctx);
  const how = saved && `. Saved: ${contents(saved)}. keelson up --resume ${p.argument} brings it back`;
  return { code: 0, stdout: `${p.argument}: removed${how ?? ""}\n`, stderr: "" };
}

// The lock file next to a manifest, or none if there is no such file. `hint` ends the
// message for one that isn't valid.
function readLock(manifestPath: string, io: BuildIo, hint: string): { lock: Lock | undefined; path: string; shown: string } | { failed: RunResult } {
  const path = join(dirname(manifestPath), LOCK_FILE);
  const shown = escapeText(path);
  if (!io.exists(path)) return { lock: undefined, path, shown };
  let text: string;
  try {
    text = io.readFile(path);
  } catch (e) {
    return { failed: { code: 1, stdout: "", stderr: `keelson: can't read ${shown}: ${escapeText(message(e))}\n` } };
  }
  const r = validateLock(text);
  if (!r.ok) {
    const lines = r.errors.map((error) => `${shown}: ${escapeControls(error)}\n`).join("");
    return { failed: { code: 1, stdout: "", stderr: `${lines}keelson: ${shown} is not a valid lock file${hint}\n` } };
  }
  return { lock: r.lock, path, shown };
}

async function buildCommand(args: readonly string[], io: BuildIo & Partial<InstanceIo>): Promise<RunResult> {
  let path: string | undefined;
  let sourceDir: string | undefined;
  let update = false;
  let push = false;
  const platforms: Platform[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--update") update = true;
    else if (arg === "--push") push = true;
    else if (arg === "--platform" || arg === "--source") {
      const value = args[++i];
      if (value === undefined || value === "") return usageError(`${arg} needs a value`);
      if (arg === "--source") {
        if (sourceDir !== undefined) return usageError("--source was given twice");
        // Docker runs in another directory, so a relative path is settled here.
        sourceDir = resolve(value);
      } else {
        const platform = parsePlatform(value);
        if (platform === undefined) return usageError(`unknown platform: ${escapeText(value)} (use ${PLATFORMS.join(" or ")})`);
        if (!platforms.includes(platform)) platforms.push(platform);
      }
    } else if (arg.startsWith("-")) return usageError(`unknown option: ${escapeText(arg)}`);
    else if (path !== undefined) return usageError(`unexpected argument: ${escapeText(arg)}`);
    else path = arg;
  }
  path ??= DEFAULT_MANIFEST;
  const read = readManifest(path, io);
  if ("failed" in read) return read.failed;

  // An earlier build's lock file keeps the base image and plugins where they were.
  // One that can't be read is refused, not ignored: ignoring it would move them.
  const lock = readLock(path, io, ". Delete it to build without it");
  if ("failed" in lock) return lock.failed;
  const { lock: previous, path: lockPath, shown: shownLock } = lock;

  const result = await build(
    {
      manifest: read.manifest,
      ...(previous === undefined ? {} : { previous }),
      platforms: platforms.length > 0 ? platforms : PLATFORMS,
      update,
      push,
      ...(sourceDir === undefined ? {} : { sourceDir }),
      keelsonRoot: KEELSON_ROOT,
      keelsonVersion: pkg.version,
      signIn: async () => {
        const tools: Tools = { ...io.tools, log: (line) => io.tools.log(escapeControls(line)) };
        const identity = io.identity ?? signInToGitHub(tools, dockerBackend(tools), io.github ?? { web: GITHUB, api: GITHUB_API }, io.now ?? (() => new Date()), io.sleep ?? sleep);
        const { github } = read.manifest;
        const request = { repo: read.manifest.project.repo, ...(github === undefined ? {} : { clientId: github.app_client_id, ...(github.repository_id === undefined ? {} : { repositoryId: github.repository_id }) }) };
        // Used for this build's clone, and kept nowhere.
        const token = (await identity.signIn(request, io.signal)).credentials.github?.value;
        if (token === undefined) throw new Failure("the sign-in gave no GitHub token");
        return token;
      },
    },
    io.tools,
  );
  if (!result.ok) return { code: 1, stdout: "", stderr: `keelson: build failed: ${result.error}\n` };
  try {
    io.writeFile(lockPath, serializeLock(result.lock));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { code: 1, stdout: "", stderr: `keelson: can't write ${shownLock}: ${escapeText(why)}\n` };
  }
  const built = PLATFORMS.filter((p) => result.lock.image[p] !== undefined)
    .map((p) => `  ${p}  image ${result.lock.image[p]}  keeper ${result.lock.keeper[p]}\n`)
    .join("");
  return { code: 0, stdout: `${built}${shownLock}: written\n`, stderr: "" };
}

function usageError(message: string): RunResult {
  return { code: 2, stdout: "", stderr: `keelson: ${message}\nRun 'keelson --help' for usage.\n` };
}

// Runs the command line and leaves its exit code. The first interrupt of an `up` lets
// it remove what it made, and of a `run` lets it end the task in the instance (Docker's
// own commands get the terminal's interrupt too, and end early); a second ends it at
// once. Any other command ends at the first.
export async function runCli(argv: readonly string[], more: Partial<InstanceIo> = {}): Promise<void> {
  const interrupt = new AbortController();
  if (argv[0] === "up" || argv[0] === "run") for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => interrupt.abort());
  const result = await main(argv, { ...realBuildIo, signal: interrupt.signal, ...more });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}

if (import.meta.main) await runCli(process.argv.slice(2));
