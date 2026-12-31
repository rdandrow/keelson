// The instance commands' arguments, files and output. What they do is tested in
// lifecycle.test.ts, and against a real Docker in lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend, Group, PartState } from "./backend.ts";
import { age, lazyIdentity, main, type BuildIo, type InstanceIo } from "./cli.ts";
import { FAKE_OWNER, fakeIdentity, memoryLastOwner } from "./fake-identity.test-helper.ts";
import { TOOLBOX } from "./image.ts";
import { memoryStore } from "./memory-store.test-helper.ts";
import { Failure } from "./tools.ts";

const MANIFEST = 'version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: https://github.com/example/sample\nruntime: claude-code\nimage:\n  base: node:24-bookworm\n';

const NOTHING_DONE = `files ${"f".repeat(40)}\nhead refs/heads/main\ncommits 0\nignored 0\nbundle eA==\n`;

function io(groups: Group[] = [], files: Record<string, string> = {}, locked: string[] = [], ran = "", printed = NOTHING_DONE): BuildIo & Partial<InstanceIo> & { calls: string[] } {
  const calls: string[] = [];
  const backend: Backend = {
    platform: async () => "linux/arm64",
    engine: async () => "docker:test",
    async create() {},
    async start() {},
    async stop() {},
    async destroy(id) {
      calls.push(`destroy ${id}`);
    },
    exec: async (_id, _part, command) => ({ code: 0, stdout: command[0] === "node" ? JSON.stringify({ locked }) : ({ "keelson-run": ran, "keelson-where": "/h/-workspace", "keelson-save-work": printed })[command[4] ?? ""] ?? "", stderr: "" }),
    async attach(_id, _part, command) {
      calls.push(`attach ${command[0] === TOOLBOX ? command.slice(4).join(" ") : command[0]}`);
      return 5;
    },
    async openCopy() {},
    copy: async () => true,
    async closeCopy() {},
    list: async () => groups,
  };
  return {
    calls,
    backend,
    store: memoryStore(new Map([["1/p/sessions/sample-1/context.json", Buffer.from('{"tokens":13149}')]])),
    lastOwner: memoryLastOwner(FAKE_OWNER),
    identity: fakeIdentity({ stored: async () => (locked.length > 0 ? undefined : { github: null, model: null }) }),
    now: () => new Date("2026-01-03T00:00:00Z"),
    readFile(path) {
      if (files[path] === undefined) throw new Error("ENOENT");
      return files[path];
    },
    exists: (path) => files[path] !== undefined,
    writeFile() {},
    tools: { exec: async () => ({ code: 1, stdout: "", stderr: "not here" }), fetchText: async () => "", log() {} },
  };
}
const group = (instance: string, created: string, agent: PartState = "running", owner = "someone"): Group => ({
  labels: { instance, owner, ownerId: "1", project: "p", repo: "https://github.com/example/sample", commit: "1".repeat(40), created, version: "v", runMaxTurns: "100", runMaxTime: "1h", githubApp: "", githubRepository: "" },
  parts: { agent, keeper: "running" },
});

test("list prints a row for each instance, with what a locked one needs", async () => {
  const groups = [group("sample-1", "2026-01-02T23:30:00Z"), group("a-longer-name-2", "2026-01-01T00:00:00Z", "stopped", "x\u001b[2J")];
  assert.equal((await main(["list"], io(groups))).stdout, [
    "INSTANCE         OWNER       AGE  CONTEXT  STATUS",
    "sample-1         someone     30m  13.1k    running",
    "a-longer-name-2  x\\u001b[2J  2d   ?        stopped",
    "",
  ].join("\n"));
  assert.match((await main(["list"], io([group("sample-1", "2026-01-02T00:00:00Z")], {}, ["github", "model"]))).stdout, /24h +13\.1k +locked \(GitHub, the model\)\n$/);
  assert.match((await main(["list"], io([group("sample-1", "2026-01-02T00:00:00Z")], {}, ["model"]))).stdout, / locked \(the model\)\n$/);
  assert.match((await main(["list"], io([group("sample-1", "2026-01-02T00:00:00Z", "paused")]))).stdout, / paused \(keelson up --resume sample-1 starts it again\)\n$/);
  assert.deepEqual(await main(["list"], io()), { code: 0, stdout: "No instances.\n", stderr: "" });
});

test("the way the command is given to read the model key is the one that is used", async () => {
  let reads = 0;
  const f = { ...io([group("sample-1", "2026-01-02T00:00:00Z")], {}, ["model"]), identity: fakeIdentity(), modelKey: async () => (reads++, null) };
  await main(["list"], f);
  assert.equal(reads, 1);
});

test("the owner's own sign-in never reads the model key: only a keeper about to be unlocked does", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "keelson-cli-test-"));
  const directory = join(state, "keelson", "sign-ins");
  const before = { XDG_STATE_HOME: process.env["XDG_STATE_HOME"], KEELSON_MODEL_KEY_COMMAND: process.env["KEELSON_MODEL_KEY_COMMAND"] };
  Object.assign(process.env, { XDG_STATE_HOME: state, KEELSON_MODEL_KEY_COMMAND: "print-the-key" });
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(state, { recursive: true, force: true });
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const good = (value: string) => ({ value, expires_at: "2099-01-01T00:00:00Z" });
  writeFileSync(join(directory, "sample-1"), JSON.stringify({ version: 1, owner: { login: "someone", id: 1 }, repo: "https://github.com/example/sample", repository_id: 42, client_id: "Iv23liAbCdEfGhIjKlMnOp", access: good("ghu_a"), refresh: good("ghr_a") }), { mode: 0o600 });
  // The owner's command fails, as a locked password manager's does.
  const asked = async (command: string, locked: string[], more: Partial<InstanceIo> = {}) => {
    let reads = 0;
    const { identity: _, ...f } = io([group("sample-1", "2026-01-02T00:00:00Z")], {}, locked);
    f.tools.exec = async (_command, args) => (args[1] === "print-the-key" && reads++, { code: 1, stdout: "", stderr: "" });
    const r = await main([command, "sample-1"].slice(0, command === "list" ? 1 : 2), { ...f, ...more });
    return [r.code, reads, /there is no model key/.test(r.stderr)];
  };
  assert.deepEqual(await asked("attach", []), [5, 0, false]);
  assert.deepEqual(await asked("attach", ["model"]), [1, 1, true]);
  assert.deepEqual((await asked("list", ["model"])).slice(0, 2), [0, 1]);
  // A stand-in for the sign-in doesn't bring the owner's real key with it.
  assert.deepEqual((await asked("list", ["model"], { identity: fakeIdentity() })).slice(0, 2), [0, 0]);
});

test("an age is in the largest unit that says something", () => {
  const now = new Date("2026-01-10T00:00:00Z");
  const ago = (seconds: number) => age(new Date(now.getTime() - seconds * 1000).toISOString(), now);
  assert.deepEqual([-5, 0, 59, 60, 3599, 3600, 172799, 172800].map(ago), ["0s", "0s", "59s", "1m", "59m", "1h", "47h", "2d"]);
  assert.equal(age("", now), "?");
});

test("wrong arguments are usage errors, and nothing is looked at", async () => {
  for (const [args, why] of [
    [["up"], /needs a repository's URL, or a manifest's path/],
    [["up", "a", "b"], /unexpected argument: b/],
    [["up", "a", "--source"], /--source needs a value/],
    [["up", "a", "--source", "b", "--source", "c"], /--source was given twice/],
    [["up", "--discard", "a"], /unknown option: --discard/],
    [["up", "--resume", "a", "b", "c"], /unexpected argument: c/],
    [["list", "--saved", "a"], /unexpected argument: a/],
    [["up", "https://github.com/a/b", "--source", "."], /--source goes with a manifest's path/],
    [["up", "http://github.com/a/b"], /a repository's URL is https:\/\/github\.com\/<owner>\/<name>/],
    [["up", "https://token@github.com/a/b"], /a repository's URL is https:\/\/github\.com\/<owner>\/<name>/],
    [["up", "file:///etc"], /a repository's URL is https:\/\/github\.com\/<owner>\/<name>/],
    [["up", "https://gitlab.com/a/b"], /a repository's URL is https:\/\/github\.com\/<owner>\/<name>/],
    [["up", "https://github.com/a/b/tree/main"], /a repository's URL is https:\/\/github\.com\/<owner>\/<name>/],
    [["up", "ext::sh://x"], /can't read|unexpected/],
    [["list", "a"], /unexpected argument: a/],
    [["list", "--all"], /unknown option: --all/],
    [["attach"], /attach needs an instance/],
    [["attach", "a", "--shell", "--new"], /--shell opens none/],
    [["run"], /run needs an instance and a task/],
    [["run", "a"], /run needs an instance and a task/],
    [["run", "a", " "], /run needs an instance and a task/],
    [["run", "a", "fix", "it"], /unexpected argument: it/],
    [["run", "a", "-fix"], /unknown option: -fix/],
    [["attach", "--resume", "a"], /unknown option: --resume/],
    [["down"], /down needs an instance/],
    [["down", "a", "b"], /unexpected argument: b/],
  ] as [string[], RegExp][]) {
    const f = io([group("a", "")]);
    const r = await main(args, f);
    assert.match(r.stderr, why, args.join(" "));
    assert.equal(r.code, args[1] === "ext::sh://x" ? 1 : 2, args.join(" "));
    assert.deepEqual([r.stdout, f.calls], ["", []]);
  }
  assert.match((await main(["constructor"], io())).stderr, /unknown command: constructor/);
});

test("up from a path needs a valid manifest and the lock file next to it", async () => {
  assert.match((await main(["up", "p/keelson.yaml"], io())).stderr, /can't read p\/keelson\.yaml/);
  assert.deepEqual(await main(["up", "p/keelson.yaml"], io([], { "p/keelson.yaml": MANIFEST })), {
    code: 1, stdout: "", stderr: "keelson: there is no p/keelson.lock. Run keelson build first\n",
  });
  assert.match((await main(["up", "p/keelson.yaml"], io([], { "p/keelson.yaml": MANIFEST, "p/keelson.lock": "{}" }))).stderr, /p\/keelson\.lock is not a valid lock file\n$/);
});

test("the released command signs in through the project's GitHub App, and says what it lacks before making anything", async (t) => {
  const lock = JSON.stringify({
    version: 0, keelson: "0.1.0", source: { repo: "https://github.com/example/sample", commit: "1".repeat(40) }, base: { image: "node:24-bookworm", digest: `sha256:${"b".repeat(64)}` },
    runtime: { name: "claude-code", version: "2.1.332", sha256: { "linux/amd64": "a".repeat(64), "linux/arm64": "c".repeat(64) } }, marketplaces: [],
    image: { "linux/arm64": `sha256:${"d".repeat(64)}` }, keeper: { "linux/arm64": `sha256:${"e".repeat(64)}` },
  });
  // The real sign-in keeps its list under the state directory: not this machine's own.
  const state = mkdtempSync(join(tmpdir(), "keelson-cli-test-"));
  const before = process.env["XDG_STATE_HOME"];
  process.env["XDG_STATE_HOME"] = state;
  t.after(() => {
    if (before === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = before;
    rmSync(state, { recursive: true, force: true });
  });
  const { identity: _, ...f } = io([], { "keelson.yaml": MANIFEST, "keelson.lock": lock });
  const r = await main(["up", "keelson.yaml"], f);
  assert.deepEqual([r.code, r.stderr], [1, "keelson: this project's keelson.yaml names no GitHub App to sign in through. Add github.app_client_id (docs/manifest.md)\n"]);
  // With one named, GitHub is asked about the repository first: here a stand-in nothing listens at.
  const named = { ...f, files: undefined, github: { web: "http://127.0.0.1:1", api: "http://127.0.0.1:1" } };
  const withApp = io([], { "keelson.yaml": `${MANIFEST}github:\n  app_client_id: Iv23liAbCdEfGhIjKlMnOp\n`, "keelson.lock": lock });
  const { identity: __, ...g } = withApp;
  const asked = await main(["up", "keelson.yaml"], { ...g, github: named.github });
  assert.deepEqual([asked.code, asked.stderr], [1, "keelson: GitHub couldn't be reached for the question of which repository example/sample is\n"]);
  assert.deepEqual(withApp.calls, []);
});

test("up --resume signs in through the app the removed instance named, then reads the rules with the sign-in", async () => {
  const made = group("sample-1", "");
  made.labels = { ...made.labels, githubApp: "Iv23liAbCdEfGhIjKlMnOp", githubRepository: "42" };
  const f = io([made], {}, [], "", NOTHING_DONE.replace("commits 0", "changed\ncommits 1"));
  assert.equal((await main(["down", "sample-1"], f)).code, 0);
  const steps: string[] = [];
  const identity = fakeIdentity({
    signIn: async (request) => (steps.push(`sign in ${JSON.stringify(request)}`), { owner: { login: "someone", id: 1 }, credentials: { github: { value: "ghu_0123456789abcdefghij" }, model: null } }),
  });
  const tools = { ...f.tools, exec: async (command: string, args: readonly string[], options: { env?: Record<string, string> } = {}) => (steps.push(`${command} ${args[0]} ${options.env?.["GIT_CONFIG_KEY_1"] ?? "unsigned"}`), { code: args[0] === "init" ? 0 : 1, stdout: "", stderr: "no network" }) };
  const r = await main(["up", "--resume", "sample-1"], { ...f, identity, tools, backend: { ...(f.backend as Backend), list: async () => [] } });
  // No hint about a manifest: the sign-in was there, and the failure is the network's.
  assert.equal(r.stderr, "keelson: can't read https://github.com/example/sample: no network\n");
  assert.deepEqual(steps, [
    'sign in {"repo":"https://github.com/example/sample","clientId":"Iv23liAbCdEfGhIjKlMnOp","repositoryId":42}',
    "git init http.https://github.com/example/sample.extraheader",
    "git ls-remote http.https://github.com/example/sample.extraheader",
  ]);
});

test("the sign-in the released command makes on first use is given every argument of every call", async () => {
  const calls: unknown[][] = [];
  let made = 0;
  const note = (name: string) => async (...args: unknown[]) => void calls.push([name, ...args]);
  const identity = lazyIdentity(async () => {
    made++;
    return {
      signIn: async (...args) => (calls.push(["signIn", ...args]), { owner: FAKE_OWNER, credentials: { github: null, model: null } }),
      keep: note("keep"),
      stored: async (...args) => (calls.push(["stored", ...args]), undefined),
      forget: note("forget"),
      renewed: (...args) => (calls.push(["renewed", ...args]), true),
      handed: note("handed"),
      sweep: note("sweep"),
    };
  });
  // Nothing was renewed by a store nobody has asked yet, and asking this doesn't make it.
  assert.deepEqual([identity.renewed("a"), made], [false, 0]);
  const signal = new AbortController().signal;
  const signed = await identity.signIn({ repo: "r" }, signal);
  await identity.keep("a", signed);
  await identity.stored("a", { proof: true });
  await identity.stored("a", { lasting: 5 });
  await identity.forget("a");
  await identity.handed("a", "t");
  await identity.sweep(["a"], 7);
  assert.equal(identity.renewed("a"), true);
  assert.deepEqual(calls, [
    ["signIn", { repo: "r" }, signal], ["keep", "a", signed], ["stored", "a", { proof: true }], ["stored", "a", { lasting: 5 }],
    ["forget", "a"], ["handed", "a", "t"], ["sweep", ["a"], 7], ["renewed", "a"],
  ]);
  assert.equal(made, 1);
});

test("attach passes on the exit code of what it ran, and down says what it removed", async () => {
  const f = io([group("sample-1", "")]);
  assert.equal((await main(["attach", "sample-1"], f)).code, 5);
  assert.equal((await main(["attach", "--new", "sample-1"], f)).code, 5);
  assert.equal((await main(["attach", "--shell", "sample-1"], f)).code, 5);
  assert.deepEqual(await main(["down", "sample-1"], f), { code: 0, stdout: "sample-1: removed\n", stderr: "" });
  assert.deepEqual(f.calls, ["attach keelson-open latest", "attach keelson-open new", "attach sh", "destroy sample-1"]);
  assert.deepEqual(await main(["down", "x\u001b[2J"], f), { code: 1, stdout: "", stderr: "keelson: there is no instance x\\u001b[2J. keelson list shows them. If it was removed without Keelson, keelson down --discard x\\u001b[2J deletes its sign-in from this machine\n" });
});

test("a progress line can't send control codes to the terminal, whatever Docker or a repository put in it", async () => {
  const unguarded = group("sample-1", "2026-01-02T00:00:00Z");
  unguarded.parts.keeper = "stopped";
  const i = io([unguarded]);
  const lines: string[] = [];
  i.tools.log = (line) => lines.push(line);
  i.backend = { ...(i.backend as Backend), stop: async () => Promise.reject(new Failure("no\u001b[2Jway")) };
  assert.equal((await main(["list"], i)).code, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0] as string, /couldn't be stopped: no\\u001b\[2Jway/);
});

test("run prints the answer's own lines, and what its owner has to know apart from them", async () => {
  const say = (more: object, args = ["run", "sample-1", "x"]) => main(args, io([group("sample-1", "")], {}, [], JSON.stringify({ type: "result", subtype: "success", result: "", ...more })));
  assert.deepEqual(await say({ result: "one\r\n\ttwo \u001b[2J\n" }), { code: 0, stdout: "one\n\ttwo \\u001b[2J\n", stderr: "" });
  assert.deepEqual(await say({ result: "ok" }, ["run", "--continue", "sample-1", "--", "- a list"]), { code: 0, stdout: "ok\n", stderr: "" });
  const refused = await say({ result: "ok", permission_denials: [{ tool_name: "Write" }] });
  assert.deepEqual([refused.code, refused.stderr], [0, "keelson: refused, because nobody was there to ask: Write\n"]);
  // A tool's name is the agent's word too.
  assert.equal((await say({ permission_denials: [{ tool_name: "a\u001b[2J" }, null] })).stderr, "keelson: refused, because nobody was there to ask: a\\u001b[2J, undefined\n");
  const turns = await say({ subtype: "error_max_turns" });
  assert.deepEqual([turns.code, turns.stdout], [1, ""]);
  assert.match(turns.stderr, /^keelson: stopped at the manifest's limits\.run\.max_turns\. keelson run --continue sample-1/);
  assert.match((await say({ is_error: true, result: "API Error" })).stderr, /reported that the task failed/);
  const nothing = await main(["run", "sample-1", "x"], io([group("sample-1", "")]));
  assert.deepEqual([nothing.code, nothing.stderr], [1, "keelson: Claude Code didn't finish the task: it ended with code 0 and said nothing\n"]);
});

test("down says what it saved, list --saved shows it, and up --resume looks for its rules in the project's repository", async () => {
  const f = io([group("sample-1", "")], {}, [], "", NOTHING_DONE.replace("commits 0", `changed\nstash ${"a".repeat(40)}\nlost ${"b".repeat(40)}\nlost ${"c".repeat(40)}\ncommits 1`));
  const what = "changed files, 1 commit, 1 stash, 2 commits on no branch";
  assert.deepEqual(await main(["down", "sample-1"], f), { code: 0, stdout: `sample-1: removed. Saved: ${what}. keelson up --resume sample-1 brings it back\n`, stderr: "" });
  const gone: typeof f = { ...f, backend: { ...(f.backend as Backend), list: async () => [] }, now: () => new Date("2026-01-03T02:00:00Z") };
  assert.deepEqual(await main(["list", "--saved"], gone), { code: 0, stdout: `INSTANCE  PROJECT  SAVED   WORK\nsample-1  p        2h ago  ${what}\n`, stderr: "" });
  const ran: string[] = [];
  gone.tools = { ...gone.tools, exec: async (command, args) => (ran.push([command, ...args].join(" ")), { code: args[0] === "init" ? 0 : 1, stdout: "", stderr: "no network" }) };
  assert.match((await main(["up", "--resume", "sample-1"], gone)).stderr, /no network/);
  assert.equal(ran.at(-1), "git ls-remote --symref -- https://github.com/example/sample HEAD");
  // Where something stands in for GitHub, the rules are fetched from it.
  await main(["up", "--resume", "sample-1"], { ...gone, github: { web: "http://127.0.0.1:9200", api: "http://127.0.0.1:9201" } });
  assert.equal(ran.at(-1), "git ls-remote --symref -- http://127.0.0.1:9200/example/sample HEAD");
  // Or in a manifest that is named.
  assert.match((await main(["up", "--resume", "sample-1", "p/keelson.yaml"], gone)).stderr, /can't read p\/keelson\.yaml/);
  // A repository that can't be read may be private, and a URL names no app to sign in through.
  assert.equal((await main(["up", "https://github.com/example/sample"], gone)).stderr, "keelson: can't read https://github.com/example/sample: no network. If the repository is private, run keelson up with the path of its checkout's keelson.yaml, which names the GitHub App to sign in through\n");
  assert.match((await main(["up", "--resume", "sample-2"], gone)).stderr, /there is no instance sample-2\. keelson list shows them, and keelson list --saved the removed ones/);
  assert.deepEqual(await main(["down", "--discard", "sample-1"], gone), { code: 0, stdout: "sample-1: removed\n", stderr: "" });
  assert.deepEqual(await main(["list", "--saved"], gone), { code: 0, stdout: "No saved work.\n", stderr: "" });
});

test("up --resume on an instance that is there is about that one, whatever is saved under its name", async () => {
  const f = io([group("sample-1", "")], {}, [], "", NOTHING_DONE.replace("commits 0", "commits 1"));
  assert.equal((await main(["down", "sample-1"], f)).code, 0);
  assert.deepEqual(await main(["up", "--resume", "sample-1"], f), { code: 1, stdout: "", stderr: "keelson: sample-1 is already running\n" });
  const logs: string[] = [];
  const stopped: typeof f = { ...io([group("sample-1", "", "stopped")]) };
  stopped.tools = { ...stopped.tools, log: (line) => void logs.push(line) };
  assert.equal((await main(["up", "--resume", "sample-1", "keelson.yaml"], stopped)).stdout, "sample-1: running\n");
  assert.match(logs.join("\n"), /started as it is: a manifest and --source are for one that was removed/);
});
