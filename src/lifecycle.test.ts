// What up, list, attach and down decide, and in what order, against a backend held in
// memory. What Docker does is tested in lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Backend, Group, Part, PartState, Spec } from "./backend.ts";
import { memoryLastOwner, fakeIdentity, FAKE_OWNER, NO_CREDENTIALS } from "./fake-identity.test-helper.ts";
import type { Identity, SignInRequest } from "./identity.ts";
import { managedSettings, setupScript, TOOLBOX } from "./image.ts";
import { parseEventLine } from "./event-log.ts";
import { EventWriter } from "./event-writer.ts";
import { Keeper } from "./keeper.ts";
import { attach, down, eventsPrefix, list, listSaved, resume, run, savedInstance, up, type Context } from "./lifecycle.ts";
import type { Lock } from "./lock.ts";
import { validateManifest } from "./manifest.ts";
import type { Rules } from "./rules.ts";
import { memoryStore } from "./memory-store.test-helper.ts";
import { workPrefix, type SavedWork } from "./saved-work.ts";
import { sessionPrefix } from "./session.ts";
import { Failure, type ExecResult, type Tools } from "./tools.ts";

const hex = (c: string, n = 64) => c.repeat(n);
const COMMIT = hex("1", 40);

const read = validateManifest(
  'version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: https://github.com/example/sample\nruntime: claude-code\nimage:\n  base: node:24-bookworm\nlimits:\n  cpu: 1.5\n  memory: 512m\n',
  "0.1.0",
);
assert.ok(read.ok);
const manifest = read.manifest;
const lock: Lock = {
  version: 0,
  keelson: "0.1.0",
  source: { repo: manifest.project.repo, commit: COMMIT },
  base: { image: "node:24-bookworm", digest: `sha256:${hex("b")}` },
  runtime: { name: "claude-code", version: "2.1.332", sha256: { "linux/amd64": hex("a"), "linux/arm64": hex("c") } },
  marketplaces: [],
  image: { "linux/arm64": `sha256:${hex("d")}` },
  keeper: { "linux/arm64": `sha256:${hex("e")}` },
};
const CLAUDE = { shell: false, fresh: false };
const RULES: Rules = { manifest, lock, commit: COMMIT };

const result = (more: object) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", permission_denials: [], ...more });
const CONTEXT = result({ result: "## Context Usage\n\n**Model:** m  \n**Tokens:** 13.1k / 1m (1%)\n" });

// What save-work.sh prints of an instance nothing was done in, and of one with work.
const FILES = hex("f", 40);
const CLEAN = `files ${FILES}\nindex ${FILES}\nhead refs/heads/main\ncommits 0\nignored 0\nbundle ${Buffer.from("a bundle").toString("base64")}\n`;
const WORKED = CLEAN.replace("commits 0", `ref ${hex("2", 40)} refs/heads/side\ncommits 2\nchanged`);
const SAVE = `copy: keelson-save-work ${COMMIT} 268435456 /keelson-copy/workspace`;

// A backend in memory, with a real Keeper answering in each group. `answer` can
// replace what a command in a part gives, or throw to fail a call.
function world(more: { identity?: Partial<Identity>; answer?: (call: string) => Partial<ExecResult> | void; signal?: AbortSignal } = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const groups = new Map<string, Group>();
  const keepers = new Map<string, Keeper>();
  const kept = new Map<string, unknown>();
  const objects = new Map<string, Buffer>();
  let images = 0;
  const group = (id: string) => {
    const g = groups.get(id);
    if (g === undefined) throw new Failure(`no group ${id}`);
    return g;
  };
  const note = (call: string) => {
    calls.push(call);
    return more.answer?.(call);
  };
  const ok = (r: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout: "", stderr: "", ...r });
  const backend: Backend = {
    platform: async () => "linux/arm64",
    engine: async () => "docker:test",
    async create(spec: Spec) {
      note("create");
      groups.set(spec.labels.instance, { labels: spec.labels, parts: { agent: "created", keeper: "created" } });
      specs.push(spec);
    },
    async start(id, part) {
      note(`start ${part}`);
      group(id).parts[part] = "running";
      // Whatever a keeper held is gone when its process starts again.
      if (part === "keeper") {
        const { labels } = group(id);
        const key = `${eventsPrefix(labels)}log.jsonl`;
        const end = { tail: async () => objects.get(key) ?? Buffer.alloc(0), append: async (bytes: Buffer) => void (await memoryStore(objects).append(key, bytes)) };
        keepers.set(id, new Keeper(new EventWriter(labels, end)));
      }
    },
    async stop(id, part) {
      note(`stop ${part}`);
      group(id).parts[part] = "stopped";
    },
    async destroy(id) {
      note("destroy");
      groups.delete(id);
    },
    async exec(id, part, command, input) {
      // A script of session.ts is named by its $0, with its arguments after.
      const call = `${part}: ${command.slice(command[0] === TOOLBOX ? 4 : part === "keeper" ? 2 : 3).join(" ")}`;
      if (input !== undefined && part === "agent") inputs.push(input);
      const given = note(call);
      if (given) return ok(given);
      if (part === "keeper") {
        const keeper = keepers.get(id) as Keeper;
        if (command.at(-1) === "unlock") {
          keeper.unlock(input ?? "");
          handed.push(JSON.parse(input ?? ""));
        }
        if (command.at(-1) === "log") await keeper.log.write([JSON.parse(input ?? "")]);
        return ok({ stdout: JSON.stringify(keeper.status()) });
      }
      return ok({ stdout: { [SAVE]: CLEAN, "copy: keelson-where": "/root/.claude/projects/-workspace\n", "agent: keelson-context": CONTEXT }[call] ?? "" });
    },
    async openCopy() {
      note("open copy");
    },
    async copy(_id, path) {
      return note(`copy ${path}`)?.code !== 1;
    },
    async closeCopy() {
      note("close copy");
    },
    async attach(_id, part, command) {
      note(`attach ${part}: ${command[0] === TOOLBOX ? command.slice(4).join(" ") : command[0]}`);
      return 3;
    },
    list: async () => [...groups.values()].map((g) => structuredClone(g)),
  };
  const specs: Spec[] = [];
  const inputs: string[] = [];
  // What each read of the base branch was signed in with.
  const reads: (string | undefined)[] = [];
  // What each keeper was unlocked with, in turn.
  const handed: unknown[] = [];
  // A keeper that crashed is back at once, with nothing it held.
  const crash = (id: string) => void keepers.set(id, new Keeper(new EventWriter(group(id).labels, { tail: async () => Buffer.alloc(0), append: async () => {} })));
  const tools: Tools = {
    async exec(_command, args, given = {}) {
      if (args[0] === "ls-remote") return ok({ stdout: `${COMMIT}\t${args.at(-1)}\n`, ...(void reads.push(given.env?.["GIT_CONFIG_KEY_1"]), {}) });
      if (args[0] === "info") return ok({ stdout: "io.containerd.snapshotter" });
      if (args[0] === "run") return ok({ stdout: setupScript([]) + managedSettings(manifest) });
      if (args[0] === "image") images++;
      return ok();
    },
    fetchText: async () => "",
    log: (line) => void logs.push(line),
  };
  const ctx: Context = {
    backend,
    store: memoryStore(objects),
    lastOwner: memoryLastOwner(),
    tools,
    identity: fakeIdentity({
      async keep(id, signIn) {
        kept.set(id, signIn);
      },
      stored: async (id) => (kept.has(id) ? NO_CREDENTIALS : undefined),
      async forget(id) {
        kept.delete(id);
      },
      ...more.identity,
    }),
    keelsonRoot: "/nowhere",
    keelsonVersion: "0.1.0",
    now: () => new Date("2026-01-02T03:04:05Z"),
    sleep: async () => {},
    ...(more.signal === undefined ? {} : { signal: more.signal }),
  };
  const set = (id: string, part: Part, state: PartState) => void (group(id).parts[part] = state);
  // An instance's log, one line for each event: what happened, how it went and why.
  const logOf = (id: string) => {
    const [key] = [...objects.keys()].filter((k) => k.endsWith(`/events/${id}/log.jsonl`));
    return String(objects.get(key ?? "") ?? "").split("\n").filter(Boolean).map((line, i) => {
      const r = parseEventLine(line);
      assert.ok(r.ok && r.event.seq === i && r.event.instance === id && r.event.owner === FAKE_OWNER.login, line);
      const { event: e } = r;
      return [e.type === "lifecycle" ? e.action : e.type === "outcome" ? e.kind : e.type, "status" in e ? e.status : "", e.reason ?? ""].filter(Boolean).join(" ");
    });
  };
  return { ctx, handed, crash, objects, logOf, inputs, calls, logs, groups, kept, specs, set, reads, imagesAsked: () => images };
}

const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message);

test("up unlocks the keeper before the agent's container starts, then creates the work branch", async () => {
  const w = world();
  const labels = await up(RULES, {}, w.ctx);
  assert.match(labels.instance, /^sample-[0-9a-f]{8}$/);
  assert.deepEqual(w.calls, [
    "create", "start keeper", "keeper: status", "keeper: unlock", "keeper: status", "keeper: log", "start agent", "keeper: log", "agent: keelson-relay",
    `agent: switch --quiet --create keelson/${labels.instance}`, "agent: keelson-settings", "agent: keelson-prepare", "agent: keelson-context",
  ]);
  assert.deepEqual(w.specs, [
    {
      labels: {
        instance: labels.instance, owner: FAKE_OWNER.login, ownerId: "1", project: "sample", repo: "https://github.com/example/sample",
        commit: COMMIT, created: "2026-01-02T03:04:05.000Z", version: "0.1.0", runMaxTurns: "100", runMaxTime: "1h", githubApp: "", githubRepository: "",
      },
      image: `keelson-local/sample:linux-arm64-${hex("d", 12)}@sha256:${hex("d")}`,
      keeper: `keelson-keeper:linux-arm64-${hex("e", 12)}@sha256:${hex("e")}`,
      cpu: 1.5,
      memory: "512m",
      mount: { source: `/the/store/1/sample/events/${labels.instance}/`, target: "/var/lib/keelson/events", user: "501:20" },
      // The first process carries gh's socket to the broker, and Git and gh are sent there.
      command: ["/opt/keelson/relay", "/run/keelson/gh.sock", "keeper", "8080"],
      env: {
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.http://keeper:8080/github/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/",
        GH_CONFIG_DIR: "/opt/keelson/gh", GH_TOKEN: "keelson-placeholder", GH_NO_UPDATE_NOTIFIER: "1", GH_REPO: "example/sample",
      },
      // The manifest's "default" model endpoint is the provider's own.
      keeperEnv: { KEELSON_REPO: "https://github.com/example/sample", KEELSON_MODEL: "https://api.anthropic.com", KEELSON_GITHUB: "https://github.com", KEELSON_GITHUB_API: "https://api.github.com" },
    },
  ]);
  assert.deepEqual([...w.kept.keys()], [labels.instance]);
});

test("up carries the manifest's own model endpoint and a stand-in for GitHub to the keeper", async () => {
  const w = world();
  const rules = { ...RULES, manifest: { ...RULES.manifest, agent: { ...RULES.manifest.agent, model: { endpoint: "https://gateway.example/v" } } } };
  await up(rules, {}, { ...w.ctx, github: { web: "http://127.0.0.1:9200", api: "http://127.0.0.1:9201" } });
  assert.deepEqual(w.specs[0]?.keeperEnv, { KEELSON_REPO: "https://github.com/example/sample", KEELSON_MODEL: "https://gateway.example/v", KEELSON_GITHUB: "http://127.0.0.1:9200", KEELSON_GITHUB_API: "http://127.0.0.1:9201" });
  // The owner's key goes where the project's manifest says, so up says where, before
  // anything is made. The provider's own address isn't news.
  assert.deepEqual(w.logs.filter((line) => line.includes("model")), ["model requests from this instance, with your model key, go to https://gateway.example/v: this project's keelson.yaml says so"]);
  const usual = world();
  await up(RULES, {}, usual.ctx);
  assert.deepEqual(usual.logs.filter((line) => line.includes("model")), []);
});

test("up says where the model key goes before anything is made", async () => {
  const w = world();
  const { log } = w.ctx.tools;
  const made: number[] = [];
  const tools = { ...w.ctx.tools, log: (line: string) => (line.includes("with your model key") && made.push(w.calls.length), log(line)) };
  const at = (endpoint: string) => ({ ...RULES, manifest: { ...RULES.manifest, agent: { ...RULES.manifest.agent, model: { endpoint } } } });
  await up(at("https://gateway.example/\u001b[31m"), {}, { ...w.ctx, tools });
  assert.deepEqual(made, [0]);
  assert.ok(!w.logs.join("").includes("\u001b"));
});

test("the model key is read when a keeper is handed it, and is no part of the sign-in that is kept", async () => {
  const w = world();
  let reads = 0;
  const ctx = { ...w.ctx, modelKey: async () => (reads++, { value: "sk-the-key" }) };
  const { instance: id } = await up(RULES, {}, ctx);
  assert.equal(reads, 1);
  assert.deepEqual(w.kept.get(id), { owner: FAKE_OWNER, credentials: NO_CREDENTIALS });
  assert.deepEqual(w.handed, [{ github: null, model: { value: "sk-the-key" } }]);
  // An unlocked keeper has it already.
  await list(ctx);
  await attach(id, CLAUDE, ctx);
  assert.equal(reads, 1);
  w.crash(id);
  await attach(id, CLAUDE, ctx);
  w.crash(id);
  await list(ctx);
  w.set(id, "agent", "stopped");
  w.set(id, "keeper", "stopped");
  await resume(id, ctx);
  assert.equal(reads, 4);
  assert.equal(w.handed.length, 4);
  assert.deepEqual(new Set(w.handed.map((c) => JSON.stringify(c))).size, 1);
});

test("a model key that can't be read stops what needs it, and neither a removal nor the list", async () => {
  const w = world();
  const [one, two] = [(await up(RULES, {}, w.ctx)).instance, (await up(RULES, {}, w.ctx)).instance];
  const noKey = { ...w.ctx, modelKey: async () => Promise.reject(new Failure("no model key")) };
  w.crash(one);
  assert.deepEqual((await list(noKey)).map((i) => [i.group.labels.instance, i.status]), [[one, "locked"], [two, "running"]]);
  assert.ok(w.logs.includes("no model key"));
  await assert.rejects(attach(one, CLAUDE, noKey), failure(/^no model key$/));
  // Before anything is made, and before anything of a stopped instance is started.
  let before = w.calls.length;
  await assert.rejects(up(RULES, {}, noKey), failure(/^no model key$/));
  assert.deepEqual(w.calls.slice(before), []);
  w.set(two, "agent", "stopped");
  w.set(two, "keeper", "stopped");
  before = w.calls.length;
  await assert.rejects(resume(two, noKey), failure(/^no model key$/));
  assert.deepEqual(w.calls.slice(before).filter((call) => /^(start|stop)/.test(call)), []);
  await down(one, { discard: true }, noKey);
  await down(two, { discard: false }, noKey);
  assert.equal(w.groups.size, 0);
});

test("the model key is read before the owner is asked to sign in, so one that can't be read costs no sign-in", async () => {
  let signIns = 0;
  const token = () => ({ github: { value: `ghu_${signIns}` }, model: null });
  const w = world({ identity: { signIn: async () => (signIns++, { owner: FAKE_OWNER, credentials: token() }) } });
  const { instance: id } = await up(RULES, {}, w.ctx);
  // GitHub ended the one that was kept, and the keeper, which is running, still has it.
  w.kept.clear();
  await assert.rejects(attach(id, CLAUDE, { ...w.ctx, modelKey: async () => Promise.reject(new Failure("no model key")) }), failure(/^no model key$/));
  assert.deepEqual([w.kept.size, signIns], [0, 1]);
  let reads = 0;
  await attach(id, CLAUDE, { ...w.ctx, modelKey: async () => (reads++, { value: "sk-the-key" }) });
  assert.deepEqual(w.handed.at(-1), { github: { value: "ghu_2" }, model: { value: "sk-the-key" } });
  assert.equal(reads, 1);
  const noKey = { ...w.ctx, modelKey: async () => Promise.reject(new Failure("no model key")) };
  const later = { request: { repo: RULES.manifest.project.repo }, read: async () => RULES };
  for (const rules of [RULES, later]) await assert.rejects(up(rules, {}, noKey), failure(/^no model key$/));
  assert.equal(signIns, 2);
  // Removing an instance signs in without the key.
  w.kept.clear();
  await down(id, { discard: true }, noKey);
  assert.equal(w.groups.size, 0);
});

test("a keeper that is running gets the model key again with a renewed sign-in, which replaces all it held", async () => {
  const w = world({ identity: { renewed: () => true } });
  const { instance: id } = await up(RULES, {}, w.ctx);
  await attach(id, CLAUDE, { ...w.ctx, modelKey: async () => ({ value: "sk-the-key" }) });
  assert.equal(w.handed.length, 2);
  assert.deepEqual(w.handed[1], { github: null, model: { value: "sk-the-key" } });
});

test("an instance whose relay never listens is still made, and up says gh has no route", async () => {
  const w = world({ answer: (call) => (call === "agent: keelson-relay" ? { code: 1 } : undefined) });
  const labels = await up(RULES, {}, w.ctx);
  assert.equal(w.calls.filter((call) => call === "agent: keelson-relay").length, 10);
  assert.deepEqual(w.logs.filter((line) => line.includes("gh")), [`gh can't reach GitHub from ${labels.instance}: nothing listens at /run/keelson/gh.sock. docker logs keelson-${labels.instance}-agent says why`]);
  assert.ok(w.calls.includes(`agent: switch --quiet --create keelson/${labels.instance}`));
});

test("a lock file that can't be used is refused before the owner is asked to sign in", async () => {
  let asked = 0;
  const w = world({ identity: { signIn: async () => (asked++, { owner: FAKE_OWNER, credentials: NO_CREDENTIALS }) } });
  await assert.rejects(up({ ...RULES, lock: { ...lock, image: { "linux/amd64": `sha256:${hex("d")}` } } }, {}, w.ctx), failure(/no image for linux\/arm64/));
  assert.deepEqual([asked, w.calls], [0, []]);
});

test("a sign-in is asked for with the project's repository and its GitHub App, at up and for the instance later", async () => {
  const asked: SignInRequest[] = [];
  const signIn = async (request: SignInRequest) => (asked.push(request), { owner: FAKE_OWNER, credentials: NO_CREDENTIALS });
  const w = world({ identity: { signIn } });
  const app = "Iv23liAbCdEfGhIjKlMnOp";
  const labels = await up({ ...RULES, manifest: { ...RULES.manifest, github: { app_client_id: app, repository_id: 42 } } }, {}, w.ctx);
  assert.deepEqual([labels.githubApp, labels.githubRepository], [app, "42"]);
  // A machine that holds no sign-in for it signs in again, through the app the instance names.
  w.kept.clear();
  await down(labels.instance, { discard: true }, w.ctx);
  const request = { repo: "https://github.com/example/sample", clientId: app, repositoryId: 42 };
  assert.deepEqual(asked, [request, request]);
  // A manifest that names none says so to the sign-in, and a label that isn't an ID's shape isn't passed on.
  asked.length = 0;
  const none = await up(RULES, {}, w.ctx);
  assert.deepEqual([none.githubApp, none.githubRepository], ["", ""]);
  const odd = w.groups.get(none.instance);
  assert.ok(odd);
  odd.labels = { ...odd.labels, githubApp: "https://example.com/another-app", githubRepository: "1e3" };
  w.kept.clear();
  await down(none.instance, { discard: true }, w.ctx);
  assert.deepEqual(asked, [{ repo: "https://github.com/example/sample" }, { repo: "https://github.com/example/sample" }]);
});

test("the base branch is read with the owner's sign-in, and without one when the sign-in gave none", async () => {
  const signed = world({ identity: { signIn: async () => ({ owner: FAKE_OWNER, credentials: { github: { value: "ghu_0123456789abcdefghij" }, model: null } }) } });
  await up({ manifest, lock }, {}, signed.ctx);
  assert.deepEqual(signed.reads, ["http.https://github.com/example/sample.extraheader"]);
  const none = world();
  await up({ manifest, lock }, {}, none.ctx);
  assert.deepEqual(none.reads, [undefined]);
});

test("rules that can only be read signed in are read after the sign-in, and must be for what was signed in for", async () => {
  const app = "Iv23liAbCdEfGhIjKlMnOp";
  const steps: string[] = [];
  const w = world({ identity: { signIn: async (request) => (steps.push(`sign in ${JSON.stringify(request)}`), { owner: FAKE_OWNER, credentials: { github: { value: "ghu_0123456789abcdefghij" }, model: null } }) } });
  const request = { repo: "https://github.com/example/sample", clientId: app, repositoryId: 42 };
  const hidden: Rules = { ...RULES, manifest: { ...manifest, github: { app_client_id: app, repository_id: 42 } } };
  const read = (rules: Rules) => async (token: string | undefined) => (steps.push(`read with ${token}`), rules);
  const labels = await up({ request, read: read(hidden) }, {}, w.ctx);
  assert.deepEqual(steps, [`sign in ${JSON.stringify(request)}`, "read with ghu_0123456789abcdefghij"]);
  assert.deepEqual([labels.githubApp, labels.githubRepository], [app, "42"]);
  // A base branch that names another app, another number or none: the token was limited by a label's word.
  for (const github of [{ app_client_id: "Iv23liZzZzZzZzZzZzZz", repository_id: 42 }, { app_client_id: app, repository_id: 43 }, { app_client_id: app }, undefined]) {
    const { github: _, ...rest } = manifest;
    const other: Rules = { ...RULES, manifest: github === undefined ? rest : { ...rest, github } };
    const before = w.groups.size;
    await assert.rejects(up({ request, read: read(other) }, {}, w.ctx), failure(/^keelson\.yaml on the base branch names another repository or GitHub App than you signed in for/));
    assert.equal(w.groups.size, before);
  }
});

test("every command that looks at instances has the sign-ins of the ones that are gone deleted", async () => {
  const swept: [readonly string[], number][] = [];
  const w = world({ identity: { sweep: async (present, asOf) => void swept.push([present, asOf]) } });
  const labels = await up(RULES, {}, w.ctx);
  swept.length = 0;
  await list(w.ctx);
  // As of when the instances were listed: one made since isn't gone.
  assert.deepEqual(swept, [[[labels.instance], Date.parse("2026-01-02T03:04:05Z")]]);
});

test("a sign-in the owner abandons leaves nothing, and no image is looked at", async () => {
  const w = world({ identity: { signIn: async () => Promise.reject(new Failure("you didn't approve the sign-in")) } });
  await assert.rejects(up(RULES, {}, w.ctx), failure(/didn't approve/));
  assert.deepEqual([w.calls, w.groups.size, w.kept.size, w.imagesAsked()], [[], 0, 0, 0]);
});

test("an up that fails at any step removes what it made and forgets the sign-in", async () => {
  // Each call a whole `up` makes, failed in turn.
  const whole = world();
  await up(RULES, {}, whole.ctx);
  assert.equal(whole.calls.length, 13);
  for (const [i, call] of whole.calls.entries()) {
    let n = 0;
    const w = world({
      answer: () => {
        if (n++ !== i) return;
        if (call.startsWith("keeper: ") || call.startsWith("agent: ")) return { code: 1, stderr: "broken" };
        throw new Failure("broken");
      },
    });
    const done = up(RULES, {}, w.ctx);
    // A keeper that doesn't answer the first time is asked again, and so is the relay; an
    // instance works without the size of its context.
    if (i === 2 || call === "agent: keelson-relay" || call === "agent: keelson-context") {
      await done;
      continue;
    }
    await assert.rejects(done, Failure, `call ${i}: ${call}`);
    assert.equal(w.calls.at(-1), "destroy", `call ${i}: ${call}`);
    assert.deepEqual([w.groups.size, w.kept.size], [0, 0]);
  }
});

test("a keeper that never answers ends up, instead of waiting forever", async () => {
  const w = world({ answer: (call) => (call === "keeper: status" ? { code: 1 } : undefined) });
  await assert.rejects(up(RULES, {}, w.ctx), failure(/the keeper of sample-\S+ doesn't answer/));
  assert.ok(!w.calls.includes("start agent"));
  assert.equal(w.groups.size, 0);
});

test("an interrupt during up removes what it made", async () => {
  for (const at of ["create", "start agent", "agent: switch", "agent: keelson-context"]) {
    const interrupt = new AbortController();
    const w = world({ signal: interrupt.signal, answer: (call) => void (call.startsWith(at) && interrupt.abort()) });
    await assert.rejects(up(RULES, {}, w.ctx), failure(/^interrupted$/), at);
    assert.equal(w.calls.at(-1), "destroy", at);
    assert.equal(w.groups.size, 0);
  }
});

test("when the removal fails too, up says both and keeps the sign-in that down needs", async () => {
  const w = world({
    answer: (call) => {
      if (call === "start agent") throw new Failure("no room");
      if (call === "destroy") throw new Failure("couldn't remove all of it");
    },
  });
  await assert.rejects(up(RULES, {}, w.ctx), failure(/^no room\nkeelson: couldn't remove all of it\. Run keelson down sample-[0-9a-f]{8}$/));
  assert.equal(w.kept.size, 1);
});

// An instance that is up, with what up did left out of `calls`.
async function running(more: Parameters<typeof world>[0] = {}) {
  const w = world(more);
  const { instance: id } = await up(RULES, {}, w.ctx);
  w.calls.length = 0;
  return { ...w, id };
}
const statuses = async (ctx: Context) => (await list(ctx)).map((i) => [i.status, ...i.locked]);

test("list shows running, and stopped whatever the keeper's state", async () => {
  const w = await running();
  assert.deepEqual(await statuses(w.ctx), [["running"]]);
  for (const agent of ["stopped", "created", "missing"] as const) {
    for (const keeper of ["running", "stopped", "missing"] as const) {
      w.set(w.id, "agent", agent);
      w.set(w.id, "keeper", keeper);
      assert.deepEqual(await statuses(w.ctx), [["stopped"]], `${agent} ${keeper}`);
    }
  }
  assert.ok(!w.calls.includes("stop agent"));
});

test("an agent's container without a running keeper is stopped by every command that finds it", async () => {
  for (const keeper of ["stopped", "missing", "created", "paused"] as const) {
    for (const agent of ["running", "paused", "restarting"] as const) {
      const w = await running();
      w.set(w.id, "agent", agent);
      w.set(w.id, "keeper", keeper);
      assert.deepEqual(await statuses(w.ctx), [["unguarded"]]);
      assert.deepEqual(w.calls, ["stop agent"], `${agent} ${keeper}`);
    }
  }
  for (const command of [
    (id: string, ctx: Context) => attach(id, CLAUDE, ctx),
    (_id: string, ctx: Context) => assert.rejects(attach("another", CLAUDE, ctx)).then(() => Promise.reject(new Failure("done"))),
  ]) {
    const w = await running();
    w.set(w.id, "keeper", "stopped");
    await assert.rejects(command(w.id, w.ctx), Failure);
    assert.deepEqual(w.calls, ["stop agent"]);
  }
});

test("a keeper that is coming back from a crash isn't taken for a dead one", async () => {
  const w = await running();
  w.set(w.id, "keeper", "restarting");
  let waits = 0;
  w.ctx.sleep = async () => {
    if (++waits === 3) w.set(w.id, "keeper", "running");
  };
  assert.deepEqual(await statuses(w.ctx), [["running"]]);
  assert.equal(waits, 3);
  // One that keeps crashing is.
  w.set(w.id, "keeper", "restarting");
  assert.deepEqual(await statuses(w.ctx), [["unguarded"]]);
});

test("a locked keeper gets its credentials back from the owner's next command, and only from the owner", async () => {
  const w = await running();
  await w.ctx.backend.start(w.id, "keeper");
  const mine = w.ctx.identity.stored;
  w.ctx.identity.stored = async () => undefined;
  assert.deepEqual(await statuses(w.ctx), [["locked", "github", "model"]]);
  w.ctx.identity.stored = mine;
  assert.deepEqual(await statuses(w.ctx), [["running"]]);

  await w.ctx.backend.start(w.id, "keeper");
  w.calls.length = 0;
  assert.equal(await attach(w.id, CLAUDE, w.ctx), 3);
  assert.deepEqual(w.calls, ["keeper: status", "keeper: status", "keeper: unlock", "keeper: status", "attach agent: keelson-open latest", "agent: keelson-save 268435456"]);
});

test("a keeper that doesn't answer, or answers nonsense, is shown locked and never running", async () => {
  for (const reply of [{ code: 1 }, { stdout: "" }, { stdout: "{}" }, { stdout: '{"locked":"no"}' }]) {
    const w = await running();
    w.ctx.identity.stored = async () => undefined;
    const exec = w.ctx.backend.exec;
    w.ctx.backend.exec = async (id, part, ...rest) => (part === "keeper" ? { code: 0, stdout: "", stderr: "", ...reply } : exec(id, part, ...rest));
    assert.deepEqual(await statuses(w.ctx), [["locked", "github", "model"]], JSON.stringify(reply));
  }
});

test("one instance that can't be unlocked doesn't stop the others being listed", async () => {
  const w = await running();
  await up(RULES, {}, w.ctx);
  await w.ctx.backend.start(w.id, "keeper");
  const { stored } = w.ctx.identity;
  // Expired, so the keeper stays locked after the handover.
  w.ctx.identity.stored = async (id) => (id === w.id ? { github: { value: "x", expires_at: "2020-01-01T00:00:00Z" }, model: null } : stored(id));
  assert.deepEqual(await statuses(w.ctx), [["locked", "github", "model"], ["running"]]);
  assert.match(w.logs.at(-1) ?? "", /is still locked/);
});

test("a sign-in that can't be read keeps one instance locked, and the others are still listed", async () => {
  const w = await running();
  await up(RULES, {}, w.ctx);
  await w.ctx.backend.start(w.id, "keeper");
  const { stored } = w.ctx.identity;
  w.ctx.identity.stored = async (id) => (id === w.id ? Promise.reject(new Failure("can't read the sign-in of it from the keychain (security exited with 36)")) : stored(id));
  assert.deepEqual(await statuses(w.ctx), [["locked", "github", "model"], ["running"]]);
  assert.match(w.logs.at(-1) ?? "", /^can't read the sign-in of it from the keychain/);
});

test("each command asks of a kept sign-in only what it needs", async () => {
  const w = await running();
  const needs: unknown[] = [];
  const { stored } = w.ctx.identity;
  w.ctx.identity.stored = async (id, need) => (needs.push(need), stored(id, need));
  // A terminal has no limit, so an hour; a run has its own; removing needs proof alone.
  const group = w.groups.get(w.id);
  assert.ok(group);
  group.labels = { ...group.labels, runMaxTime: "2h" };
  await attach(w.id, CLAUDE, w.ctx);
  await run(w.id, "a task", { resume: false }, w.ctx).catch(() => undefined);
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual(needs, [{ lasting: 3_600_000 }, { lasting: 7_200_000 }, { proof: true }]);
});

test("attach refuses a stopped instance and says how to start it", async () => {
  const w = await running();
  w.set(w.id, "agent", "stopped");
  await assert.rejects(attach(w.id, CLAUDE, w.ctx), failure(/is stopped\. Start it with keelson up --resume sample-/));
  w.set(w.id, "agent", "running");
  assert.equal(await attach(w.id, { shell: true, fresh: false }, w.ctx), 3);
  assert.equal(w.calls.at(-2), "attach agent: sh");
  await assert.rejects(attach("nope", CLAUDE, w.ctx), failure(/there is no instance nope/));
});

test("a machine without the sign-in can use an instance only as the account that made it", async () => {
  const other = { signIn: async () => ({ owner: { login: "dev-owner", id: 2 }, credentials: NO_CREDENTIALS }) };
  for (const command of [
    (id: string, ctx: Context) => attach(id, CLAUDE, ctx),
    (id: string, ctx: Context) => down(id, { discard: true }, ctx),
    async (id: string, ctx: Context) => {
      await ctx.backend.stop(id, "agent");
      await resume(id, ctx);
    },
  ]) {
    const w = await running();
    w.kept.clear();
    const { signIn } = w.ctx.identity;
    // The same login with another account's ID: a login can be taken over once renamed.
    Object.assign(w.ctx.identity, other);
    await assert.rejects(command(w.id, w.ctx), failure(/belongs to dev-owner, and you signed in as dev-owner/));
    assert.deepEqual([w.groups.size, w.kept.size], [1, 0]);
    assert.ok(!w.calls.some((c) => c.startsWith("attach") || c.startsWith("start")));
    w.ctx.identity.signIn = signIn;
    await command(w.id, w.ctx);
  }
});

test("resume starts the keeper, unlocks it, then the agent's container", async () => {
  const w = await running();
  await assert.rejects(resume(w.id, w.ctx), failure(/already running/));
  for (const keeper of ["stopped", "running"] as const) {
    w.set(w.id, "agent", "stopped");
    w.set(w.id, "keeper", keeper);
    w.calls.length = 0;
    await resume(w.id, w.ctx);
    assert.deepEqual(w.calls, ["start keeper", "keeper: status", "keeper: unlock", "keeper: status", "start agent", "keeper: log"]);
  }
  // Found unguarded: stopped first, then started with a keeper.
  w.set(w.id, "keeper", "stopped");
  w.calls.length = 0;
  await resume(w.id, w.ctx);
  assert.equal(w.calls[0], "stop agent");
  assert.deepEqual(await statuses(w.ctx), [["running"]]);
});

test("a resume that fails stops both parts and removes nothing", async () => {
  let broken = false;
  const w = await running({ answer: (call) => (broken && call === "keeper: unlock" ? { code: 1 } : undefined) });
  w.set(w.id, "agent", "stopped");
  broken = true;
  await assert.rejects(resume(w.id, w.ctx), failure(/still locked/));
  assert.deepEqual(w.groups.get(w.id)?.parts, { agent: "stopped", keeper: "stopped" });
  assert.equal(w.kept.size, 1);
});

test("resume refuses an instance that was never finished or lost its keeper", async () => {
  const w = await running();
  for (const agent of ["created", "missing"] as const) {
    w.set(w.id, "agent", agent);
    await assert.rejects(resume(w.id, w.ctx), failure(/never finished/));
  }
  w.set(w.id, "agent", "stopped");
  w.set(w.id, "keeper", "missing");
  await assert.rejects(resume(w.id, w.ctx), failure(/lost its keeper/));
  assert.ok(!w.calls.some((c) => c.startsWith("start")));
});

const SAVING = ["agent: keelson-end", "stop agent", "open copy", "copy: keelson-where", "copy /root/.claude/projects/-workspace", "copy: keelson-save 268435456 /keelson-copy/-workspace", "copy /workspace", SAVE];

test("down stops an instance, reads a copy of its files, and removes it when nothing was done in it", async () => {
  const w = await running();
  assert.equal(await down(w.id, { discard: false }, w.ctx), undefined);
  assert.deepEqual([w.groups.size, w.kept.size], [0, 0]);
  assert.deepEqual(w.calls, ["keeper: status", ...SAVING, "close copy", "destroy"]);
  assert.deepEqual([...w.objects.keys()].filter((key) => key.includes("/work/")), []);
});

test("down saves the work before it removes anything, whatever state the instance is in", async () => {
  for (const [agent, keeper] of [["running", "running"], ["stopped", "running"], ["stopped", "stopped"], ["stopped", "missing"], ["paused", "running"], ["running", "stopped"]] as const) {
    let kept: string[] = [];
    const w = await running({ answer: (call) => (call === SAVE ? { stdout: WORKED } : void (call === "destroy" && (kept = [...w.objects.keys()].filter((key) => key.includes("/work/"))))) });
    w.set(w.id, "agent", agent);
    w.set(w.id, "keeper", keeper);
    const { labels } = structuredClone(w.groups.get(w.id) as Group);
    const saved = await down(w.id, { discard: false }, w.ctx);
    const what = `${agent} ${keeper}`;
    assert.deepEqual(saved, {
      v: 0, labels, branch: `keelson/${w.id}`, saved: "2026-01-02T03:04:05.000Z", changed: true, commits: 2, stashes: 0, lost: 0,
      lines: [`files ${FILES}`, `index ${FILES}`, "head refs/heads/main", `ref ${hex("2", 40)} refs/heads/side`],
    }, what);
    assert.deepEqual(kept, [`${workPrefix(labels)}work.bundle`, `${workPrefix(labels)}work.json`], what);
    assert.equal(String(w.objects.get(`${workPrefix(labels)}work.bundle`)), "a bundle");
    assert.deepEqual(await listSaved(w.ctx), [saved], what);
    // A session can only be ended where one can run.
    assert.equal(w.calls.includes("agent: keelson-end"), agent === "running" && keeper === "running", what);
    assert.deepEqual(w.logOf(w.id).slice(-2), ["save_work ok", "destroy ok"], what);
  }
});

test("an instance whose work can't be saved isn't removed, until it is discarded", async () => {
  for (const [at, why, reply] of [
    [SAVE, /: there is no Git repository in its checkout\. It is stopped: keelson up --resume/, { code: 1, stderr: "warning: x\nkeelson: there is no Git repository in its checkout\n" }],
    [SAVE, /: Git ended with code 9/, { code: 9 }],
    [SAVE, /is over 256 MB/, { code: 77 }],
    [SAVE, /couldn't be read whole/, { stdout: "" }],
    ["copy /workspace", /it has no \/workspace/, { code: 1 }],
    ["copy: keelson-where", /can't tell where/, { code: 1 }],
    ["copy: keelson-save 268435456 /keelson-copy/-workspace", /can't read the conversations .*gone wrong/, { code: 1, stderr: "gone wrong" }],
  ] as [string, RegExp, Partial<ExecResult>][]) {
    const w = await running({ answer: (call) => (call === at ? reply : undefined) });
    await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(why));
    assert.deepEqual([w.groups.size, w.kept.size, w.calls.at(-2)], [1, 1, "close copy"], String(why));
    assert.match(w.logOf(w.id).at(-1) as string, /^save_work failed ./);
    await down(w.id, { discard: true }, w.ctx);
    assert.equal(w.groups.size, 0);
  }
  const full = await running();
  full.ctx.store.put = async () => Promise.reject(new Failure("the disk is full"));
  await assert.rejects(down(full.id, { discard: false }, full.ctx), Failure).then(() => assert.fail("nothing to keep"), () => {});
});

test("an instance whose container never ran, or is gone, is removed with nothing to save", async () => {
  for (const agent of ["created", "missing"] as const) {
    const w = await running();
    w.set(w.id, "agent", agent);
    await down(w.id, { discard: false }, w.ctx);
    assert.deepEqual([w.groups.size, w.calls], [0, ["destroy"]]);
    assert.equal(w.logs.some((line) => /is gone, so there is nothing to save/.test(line)), agent === "missing");
  }
});

test("conversations alone are saved work, and files Git ignores are named before anything is removed", async () => {
  const w = await running({ answer: (call) => (call === SAVE ? { stdout: CLEAN.replace("ignored 0", `ignored 12\nunfinished\nunfinished\n${Array.from({ length: 12 }, (_, i) => `left f${i}\n`).join("")}`.trimEnd()) } : call === "destroy" ? void (told = [...w.logs]) : undefined) });
  let told: string[] = [];
  await w.ctx.store.put(`${sessionPrefix((w.groups.get(w.id) as Group).labels)}history/a.json`, Buffer.from("{}"));
  assert.equal((await down(w.id, { discard: false }, w.ctx))?.changed, false);
  assert.match(told.join("\n"), /not saved, because Git ignores it: f0, f1, .*f9 and 2 more\na merge or a rebase was going on/);
});

// Work saved from an instance that is gone.
async function removed(more: Parameters<typeof world>[0] = {}) {
  const w = await running({ ...more, answer: (call) => more.answer?.(call) ?? (call === SAVE ? { stdout: WORKED } : undefined) });
  const work = (await down(w.id, { discard: false }, w.ctx)) as SavedWork;
  w.calls.length = 0;
  w.inputs.length = 0;
  return { ...w, work };
}

test("saved work goes into a new instance, on the commit it was made on and before Claude Code starts there", async () => {
  const w = await removed();
  await w.ctx.store.put(`${sessionPrefix(w.work.labels)}history/a.json`, Buffer.from('{"a.jsonl":"eA=="}'));
  const { instance: id, commit } = await up({ ...RULES, commit: hex("9", 40) }, { work: w.work }, w.ctx);
  assert.equal(commit, COMMIT);
  assert.deepEqual(w.calls.slice(w.calls.findIndex((c) => c.startsWith("agent: switch"))), [
    `agent: switch --quiet --create keelson/${id}`, `agent: keelson-restore-work ${COMMIT} keelson/${id} keelson/${w.id}`, "agent: keelson-restore a.jsonl 0", "keeper: log",
    "agent: keelson-settings", "agent: keelson-prepare", "agent: keelson-context",
  ]);
  assert.equal(w.inputs[0], `${w.work.lines.join("\n")}\n\n${Buffer.from("a bundle").toString("base64")}\n`);
  assert.equal(w.logOf(id).at(-1), `restore_work ok from ${w.id}`);
  // It stays saved: the new instance has only a copy.
  assert.deepEqual(await savedInstance(w.id, w.ctx), w.work);
});

test("saved work goes only to its owner, and into its own project", async () => {
  const w = await removed();
  const other = { ...manifest, project: { ...manifest.project, repo: "https://github.com/example/other" } };
  await assert.rejects(up({ manifest: other, lock: { ...lock, source: { ...lock.source, repo: other.project.repo } } }, { work: w.work }, w.ctx), failure(/is for https:\/\/github\.com\/example\/sample, and this manifest for/));
  w.ctx.identity.signIn = async () => ({ owner: { login: "other", id: 2 }, credentials: NO_CREDENTIALS });
  await assert.rejects(up(RULES, { work: w.work }, w.ctx), failure(/belongs to dev-owner, and you signed in as other/));
  assert.deepEqual(w.calls, []);
  // The wrong account doesn't hide it from its owner.
  assert.deepEqual(await listSaved(w.ctx), [w.work]);
});

test("work is found again by whoever's instance it was, though another account was used since", async () => {
  const w = await running({ answer: (call) => (call === SAVE ? { stdout: WORKED } : undefined) });
  w.ctx.lastOwner.write({ login: "other", id: 2 });
  const saved = await down(w.id, { discard: false }, w.ctx);
  assert.deepEqual(await savedInstance(w.id, w.ctx), saved);
  assert.deepEqual(w.ctx.lastOwner.read(), { login: "dev-owner", id: 1 });
});

test("an instance can be removed where who used it can't be written down", async () => {
  const w = await running();
  w.ctx.lastOwner.write = () => {
    throw new Failure("the disk is full");
  };
  // Unless something is to be saved, which nobody would find.
  await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(/isn't removed, since its saved work couldn't be found again: the disk is full/));
  assert.deepEqual([w.groups.size, w.calls.includes("stop agent")], [1, false]);
  await down(w.id, { discard: true }, w.ctx);
  assert.equal(w.groups.size, 0);
  assert.match(w.logs.join("\n"), /the disk is full/);
});

test("work that the lock file's image can't be taken back to says which lock file can", async () => {
  const w = await removed();
  const moved = { ...RULES, lock: { ...lock, source: { ...lock.source, commit: hex("9", 40) } } };
  w.ctx.keelsonRoot = fileURLToPath(new URL("..", import.meta.url));
  const exec = w.ctx.tools.exec;
  w.ctx.tools.exec = async (command, args, options) => (args.includes("build") || args.includes("buildx") ? { code: 1, stdout: "", stderr: "has submodules" } : exec(command, args, options));
  await assert.rejects(up(moved, { work: w.work }, w.ctx), failure(new RegExp(`started from ${COMMIT}, and keelson\\.lock is for ${hex("9", 40)}\\. .*check out a keelson\\.yaml and keelson\\.lock`)));
  assert.equal(w.groups.size, 0);
});

test("work that can't be put back leaves no instance, and stays saved", async () => {
  const w = await removed({ answer: (call) => (call.startsWith("agent: keelson-restore-work") ? { code: 1, stderr: "warning: a\nfatal: no room" } : undefined) });
  await assert.rejects(up(RULES, { work: w.work }, w.ctx), failure(/can't put the saved work of sample-\S+ into sample-\S+: fatal: no room/));
  assert.equal(w.groups.size, 0);
  assert.deepEqual(await listSaved(w.ctx), [w.work]);
  w.objects.delete(`${workPrefix(w.work.labels)}work.bundle`);
  await assert.rejects(up(RULES, { work: w.work }, w.ctx), failure(/has no bundle/));
});

test("work saved by a removal that failed doesn't outlive the instance's own changes to it", async () => {
  for (const [agent, left] of [["stopped", 0], ["missing", 1]] as const) {
    let [printed, broken] = [WORKED, true];
    const w = await running({ answer: (call) => { if (call === SAVE) return { stdout: printed }; if (broken && call === "destroy") throw new Failure("in use"); } });
    await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(/in use/));
    assert.equal((await listSaved(w.ctx)).length, 1);
    [printed, broken] = [CLEAN, false];
    // With its container gone, what was saved is all there is.
    w.set(w.id, "agent", agent);
    assert.equal(await down(w.id, { discard: false }, w.ctx), undefined);
    assert.equal((await listSaved(w.ctx)).length, left, agent);
  }
});

test("saved work is listed the latest last, and a record that isn't Keelson's own form is skipped", async () => {
  const w = await removed();
  const save = (instance: string, more: Partial<SavedWork>) => {
    const record = { ...w.work, labels: { ...w.work.labels, instance }, ...more };
    w.objects.set(`${workPrefix(record.labels)}work.json`, Buffer.from(JSON.stringify(record)));
  };
  save("a-newer", { saved: "2027-01-01T00:00:00.000Z" });
  save("z-older", { saved: "2025-01-01T00:00:00.000Z" });
  save("odd", { lines: [...w.work.lines, "ref x"] });
  assert.deepEqual((await listSaved(w.ctx)).map((work) => work.labels.instance), ["z-older", w.id, "a-newer"]);
  assert.match(w.logs.at(-1) as string, /odd\/work\.json in the state store can't be read/);
});

test("a copy that can't be removed is said, and doesn't stop a removal", async () => {
  const w = await running({ answer: (call) => { if (call === "close copy") throw new Failure("can't remove the copy"); } });
  await down(w.id, { discard: false }, w.ctx);
  assert.equal(w.groups.size, 0);
  assert.match(w.logs.join("\n"), /can't remove the copy/);
});

test("a removed instance's work is deleted only when its owner says so", async () => {
  const w = await removed();
  await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(/is removed already, and its work is saved: keelson up --resume/));
  const theirs = `1/sample/work/${w.id}0/work.json`;
  await w.ctx.store.put(theirs, Buffer.from("x"));
  const similar = `1/a/work/a${w.id}/work.json`;
  await w.ctx.store.put(similar, Buffer.from(JSON.stringify(w.work)));
  assert.deepEqual(await savedInstance(w.id, w.ctx), w.work);
  // Its record is another's: it would bring back what isn't there.
  assert.deepEqual(await listSaved(w.ctx), [w.work]);
  await w.ctx.store.delete(similar);
  await w.ctx.store.put(`${sessionPrefix(w.work.labels)}history/a.json`, Buffer.from("x"));
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual([...w.objects.keys()].filter((key) => !key.includes("/events/")), [theirs]);
  // One that can't be read doesn't hide the others.
  w.objects.set(`1/sample/work/${w.id}/work.json`, Buffer.from(JSON.stringify(w.work)));
  assert.deepEqual(await listSaved(w.ctx), [w.work]);
  assert.match(w.logs.at(-1) as string, /work\.json in the state store can't be read/);
});

test("an owner whose stored sign-in expired signs in again to use the instance, and needn't to remove it", async () => {
  const old = { github: { value: "x", expires_at: "2020-01-01T00:00:00Z" }, model: null };
  for (const use of ["attach", "resume"] as const) {
    let asked = 0;
    const w = await running();
    const { signIn } = w.ctx.identity;
    w.ctx.identity.signIn = async (repo) => (asked++, signIn(repo));
    w.ctx.identity.stored = async () => old;
    await w.ctx.backend.start(w.id, "keeper");
    if (use === "resume") w.set(w.id, "agent", "stopped");
    await (use === "attach" ? attach(w.id, CLAUDE, w.ctx) : resume(w.id, w.ctx));
    assert.equal(asked, 1, use);
    await down(w.id, { discard: false }, w.ctx);
    assert.equal(asked, 1, use);
  }
});

test("an instance whose agent can't be stopped is reported, and the others can still be used", async () => {
  let broken = true;
  const w = await running({ answer: (call) => { if (broken && call === "stop agent") throw new Failure("timed out"); } });
  const { instance: other } = await up(RULES, {}, w.ctx);
  w.set(w.id, "keeper", "stopped");
  assert.deepEqual(await statuses(w.ctx), [["unguarded"], ["running"]]);
  assert.match(w.logs.at(-1) ?? "", /couldn't be stopped: timed out\. Run keelson list to try again/);
  for (const use of [() => attach(w.id, CLAUDE, w.ctx), () => resume(w.id, w.ctx), () => down(w.id, { discard: false }, w.ctx)]) {
    await assert.rejects(use(), failure(/couldn't be stopped: timed out/));
  }
  // Nor is one whose files may still change taken for saved.
  await assert.rejects(down(other, { discard: false }, w.ctx), failure(/timed out\. Try again, or keelson down --discard/));
  broken = false;
  await down(other, { discard: false }, w.ctx);
  await down(w.id, { discard: true }, w.ctx);
  assert.equal(w.groups.size, 0);
});

test("a stop that failed because the container had ended, or was removed, isn't a problem", async () => {
  for (const gone of [false, true]) {
    const w = await running({
      answer: (call) => {
        if (call !== "stop agent") return;
        if (gone) w.groups.delete(w.id);
        else w.set(w.id, "agent", "stopped");
        throw new Failure("no such container");
      },
    });
    w.set(w.id, "keeper", "stopped");
    const logged = w.logs.length;
    assert.deepEqual(await statuses(w.ctx), gone ? [] : [["unguarded"]]);
    assert.equal(w.logs.length, logged);
  }
});

test("down forgets the sign-in of an instance that is already gone only when told to discard it", async () => {
  const w = await running();
  const { instance: other } = await up(RULES, {}, w.ctx);
  w.groups.delete(w.id);
  await list(w.ctx);
  assert.equal(w.kept.size, 2);
  await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(/there is no instance .*down --discard/));
  assert.equal(w.kept.size, 2);
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual([...w.objects.keys()].filter((key) => key.includes(`/sessions/${w.id}/`)), []);
  await assert.rejects(down(w.id, { discard: true }, w.ctx), failure(/there is no instance .*nothing of it is saved\. Any sign-in .* is deleted/));
  assert.deepEqual([...w.kept.keys()], [other]);
});

test("attach leaves an unlocked keeper's credentials alone, unless the owner just signed in again", async () => {
  const w = await running();
  const unlocks = () => w.calls.filter((c) => c === "keeper: unlock").length;
  const before = unlocks();
  await attach(w.id, CLAUDE, w.ctx);
  assert.equal(unlocks(), before);
  w.ctx.identity.stored = async () => ({ github: { value: "x", expires_at: "2020-01-01T00:00:00Z" }, model: null });
  await attach(w.id, CLAUDE, w.ctx);
  assert.equal(unlocks(), before + 1);
  // A sign-in this machine renewed is newer than the keeper's, whose token GitHub may have ended.
  w.ctx.identity.stored = async () => ({ github: { value: "y", expires_at: "2030-01-01T00:00:00Z" }, model: null });
  w.ctx.identity.renewed = (id) => id === w.id;
  const handed: string[] = [];
  w.ctx.identity.handed = async (id, token) => void handed.push(`${id} given ${token} after ${unlocks() - before} handovers`);
  await attach(w.id, CLAUDE, w.ctx);
  assert.equal(unlocks(), before + 2);
  // The sign-in's store is told once the keeper has it, and not before.
  assert.deepEqual(handed, [`${w.id} given y after 2 handovers`]);
});

test("a group with no owner is removed by down --discard, with no sign-in, and never saved", async () => {
  let asked = 0;
  const w = await running({ identity: { signIn: async () => (asked++, { owner: FAKE_OWNER, credentials: NO_CREDENTIALS }) } });
  const group = w.groups.get(w.id);
  assert.ok(group);
  // What something else labelled keelson.instance, or what lost its other labels.
  group.labels = { ...group.labels, owner: "", ownerId: "", repo: "", githubApp: "", githubRepository: "" };
  w.kept.clear();
  w.calls.length = 0;
  asked = 0;
  await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(new RegExp(`^${w.id} has no owner, so there is no one to save its work for\\. keelson down --discard ${w.id} removes it, and what is in it$`)));
  assert.deepEqual([asked, w.calls.filter((c) => c === "destroy")], [0, []]);
  assert.equal(await down(w.id, { discard: true }, w.ctx), undefined);
  assert.deepEqual([asked, w.calls.filter((c) => c === "destroy"), w.groups.has(w.id)], [0, ["destroy"], false]);
  // An owner's instance is still its owner's alone.
  const owned = await running();
  owned.kept.clear();
  owned.ctx.identity.signIn = async () => ({ owner: { login: "dev-owner", id: 2 }, credentials: NO_CREDENTIALS });
  await assert.rejects(down(owned.id, { discard: true }, owned.ctx), failure(/belongs to/));
});

test("a down that can't remove everything keeps the sign-in, so it can be run again", async () => {
  const w = await running({ answer: (call) => { if (call === "destroy") throw new Failure("left"); } });
  await assert.rejects(down(w.id, { discard: false }, w.ctx), failure(/^left$/));
  assert.equal(w.kept.size, 1);
});

const saved = (id: string) => `1/sample/sessions/${id}/`;

test("up measures the starting context, keeps it for list, and warns when it is over the manifest's budget", async () => {
  const w = world();
  const { instance: id } = await up(RULES, {}, w.ctx);
  assert.deepEqual((await list(w.ctx)).map((i) => i.context), [13100]);
  assert.deepEqual([...w.objects.keys()].filter((k) => !k.includes("/events/")), [`${saved(id)}context.json`]);
  assert.ok(!w.logs.some((l) => l.includes("context_budget_tokens")));
  for (const [budget, over] of [[13100, false], [13099, true]] as const) {
    const b = world();
    await up({ ...RULES, manifest: { ...manifest, agent: { ...manifest.agent, context_budget_tokens: budget } } }, {}, b.ctx);
    assert.equal(b.logs.some((l) => l.includes(`agent.context_budget_tokens (${budget})`)), over);
  }
});

test("an instance whose context can't be measured or recorded still comes up", async () => {
  for (const reply of [{ code: 1, stderr: "no" }, { stdout: "" }, { stdout: result({ result: "Unknown command" }) }]) {
    const w = world({ answer: (call) => (call === "agent: keelson-context" ? reply : undefined) });
    await up(RULES, {}, w.ctx);
    assert.deepEqual((await list(w.ctx)).map((i) => [i.status, i.context]), [["running", undefined]]);
    assert.match(w.logs.at(-1) ?? "", /didn't say how large/);
  }
  const w = world();
  w.ctx.store.put = async () => Promise.reject(new Failure("disk full"));
  await up(RULES, {}, w.ctx);
  assert.equal(w.logs.at(-1), "disk full");
});

const ID = "0a11c1de-0000-4000-8000-000000000001";

test("attach opens the latest conversation, or a new one, and saves what was said", async () => {
  const w = await running({ answer: (call) => (call.startsWith("agent: keelson-save 268435456") ? { stdout: `${ID}\n${Buffer.from(`./${ID}.jsonl`).toString("base64")} c2FpZA==\n` } : undefined) });
  await attach(w.id, CLAUDE, w.ctx);
  await attach(w.id, { shell: false, fresh: true }, w.ctx);
  assert.deepEqual(w.calls.filter((c) => c.startsWith("attach")), ["attach agent: keelson-open latest", "attach agent: keelson-open new"]);
  assert.deepEqual(JSON.parse(String(w.objects.get(`${saved(w.id)}history/${ID}.json`))), { [`${ID}.jsonl`]: "c2FpZA==" });
  // A save that fails is said, and the session's own exit code still comes back.
  w.ctx.store.put = async () => Promise.reject(new Failure("disk full"));
  assert.equal(await attach(w.id, CLAUDE, w.ctx), 3);
  assert.equal(w.logs.at(-1), "disk full");
});

test("run gives the task on the input, under the limits the instance was made with", async () => {
  const w = await running({ answer: (call) => (call.startsWith("agent: keelson-run") ? { stdout: result({ result: "done" }) } : undefined) });
  assert.deepEqual(await run(w.id, "--do it", { resume: false }, w.ctx), { kind: "ended", ok: true, text: "done", refused: [], turns: false });
  await run(w.id, "more", { resume: true }, w.ctx);
  const runs = w.calls.filter((c) => c.startsWith("agent: keelson-run"));
  assert.match(runs[0] as string, /^agent: keelson-run 3600 new --print .*--max-turns 100$/);
  assert.match(runs[1] as string, /^agent: keelson-run 3600 latest --print .*--max-turns 100$/);
  assert.ok(!runs.some((c) => c.includes("do it")));
  assert.deepEqual(w.inputs.slice(-2), ["--do it", "more"]);
  assert.equal(w.calls.at(-1), "agent: keelson-save 268435456");
});

test("a run needs an instance that is up and has limits", async () => {
  const w = await running();
  w.set(w.id, "agent", "stopped");
  await assert.rejects(run(w.id, "x", { resume: false }, w.ctx), failure(/is stopped\. Start it/));
  w.set(w.id, "agent", "running");
  (w.groups.get(w.id) as Group).labels.runMaxTime = "";
  await assert.rejects(run(w.id, "x", { resume: false }, w.ctx), failure(/has no usable run limits/));
  assert.ok(!w.calls.some((c) => c.startsWith("agent: keelson-run")));
});

test("an interrupted run is ended in the instance, and what it said is saved", async () => {
  const interrupt = new AbortController();
  const w = await running({ signal: interrupt.signal, answer: (call) => (call.startsWith("agent: keelson-run") ? (interrupt.abort(), { code: 130 }) : undefined) });
  // Ending it takes a while, and nothing is saved until it has ended.
  const { exec } = w.ctx.backend;
  w.ctx.backend.exec = async (id, part, command, input) => {
    if (command[4] === "keelson-end") await new Promise((r) => setTimeout(r, 20));
    return exec(id, part, command, input);
  };
  await assert.rejects(run(w.id, "x", { resume: false }, w.ctx), failure(/^interrupted$/));
  assert.deepEqual(w.calls.slice(-3), ["agent: keelson-end", "keeper: log", "agent: keelson-save 268435456"]);
  assert.equal(w.logOf(w.id).at(-1), "run_finished failed its owner interrupted it");
});

test("a run that was interrupted before it began starts nothing in the instance", async () => {
  const interrupt = new AbortController();
  const w = await running({ signal: interrupt.signal });
  interrupt.abort();
  await assert.rejects(run(w.id, "x", { resume: false }, w.ctx), failure(/^interrupted$/));
  assert.deepEqual(w.calls.filter((c) => c.startsWith("agent: keelson-")), []);
});

test("an instance whose labels name nothing the store takes is still listed, with no context", async () => {
  const w = await running();
  (w.groups.get(w.id) as Group).labels.ownerId = "../1";
  assert.deepEqual((await list(w.ctx)).map((i) => [i.status, i.context]), [["running", undefined]]);
});

test("only a failure that was said is passed over: anything else after a session ends the command", async () => {
  const w = await running();
  w.ctx.store.put = async () => Promise.reject(new TypeError("a bug"));
  const { exec } = w.ctx.backend;
  w.ctx.backend.exec = async (id, part, command, input) =>
    command[4] === "keelson-save" ? { code: 0, stdout: `${ID}\n${Buffer.from(`./${ID}.jsonl`).toString("base64")} c2FpZA==\n`, stderr: "" } : exec(id, part, command, input);
  await assert.rejects(attach(w.id, CLAUDE, w.ctx), TypeError);
});

test("a run that ends by a signal is out of time only when its time was up", async () => {
  for (const [minutes, kind] of [[59, "stopped"], [60, "time"]] as const) {
    let now = Date.parse("2026-01-02T03:04:05Z");
    const w = await running({ answer: (call) => (call.startsWith("agent: keelson-run") ? ((now += minutes * 60_000), { code: 143 }) : undefined) });
    w.ctx.now = () => new Date(now);
    assert.deepEqual(await run(w.id, "x", { resume: false }, w.ctx), { kind });
  }
});

test("a paused agent's container is shown as that, can't be used, and starts again with resume", async () => {
  for (const [keeper, first] of [["running", ["stop agent", "start keeper"]], ["paused", ["stop agent", "stop keeper", "start keeper"]]] as const) {
    const w = await running();
    w.set(w.id, "agent", "paused");
    if (keeper === "running") {
      assert.deepEqual(await statuses(w.ctx), [["paused"]]);
      await assert.rejects(attach(w.id, CLAUDE, w.ctx), failure(/is paused\. Start it with keelson up --resume/));
    }
    w.set(w.id, "keeper", keeper);
    w.calls.length = 0;
    await resume(w.id, w.ctx);
    assert.deepEqual(w.calls.filter((c) => /^(stop|start)/.test(c)), [...first, "start agent"]);
    assert.deepEqual(await statuses(w.ctx), [["running"]]);
  }
});

test("a paused keeper is stopped before it is started, so the first resume works", async () => {
  const w = await running();
  w.set(w.id, "keeper", "paused");
  await resume(w.id, w.ctx);
  assert.deepEqual(w.calls.filter((c) => /^(stop|start)/.test(c)), ["stop agent", "stop keeper", "start keeper", "start agent"]);
});

test("down keeps the conversations, and --discard deletes them with the instance", async () => {
  const w = await running();
  const { instance: other } = await up(RULES, {}, w.ctx);
  const [mine, theirs] = [`${saved(w.id)}history/a`, `${saved(other)}history/a`];
  for (const key of [mine, theirs]) w.objects.set(key, Buffer.from("x"));
  await down(other, { discard: false }, w.ctx);
  assert.ok(w.objects.has(theirs));
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual([...w.objects.keys()].filter((k) => k.startsWith(saved(w.id))), []);
  assert.ok(w.objects.has(theirs));
});

test("a discard also deletes what another terminal saved while the instance was being removed", async () => {
  const w = await running();
  const { destroy } = w.ctx.backend;
  const key = `${sessionPrefix((w.groups.get(w.id) as Group).labels)}history/late`;
  w.ctx.backend.destroy = async (id) => {
    await w.ctx.store.put(key, Buffer.from("x"));
    return destroy(id);
  };
  await down(w.id, { discard: true }, w.ctx);
  assert.equal(await w.ctx.store.get(key), undefined);

  // If that fails, the instance is gone, and so is its sign-in.
  const again = await running();
  const forgotten: string[] = [];
  again.ctx.identity.forget = async (id) => void forgotten.push(id);
  const { delete: remove } = again.ctx.store;
  again.ctx.store.delete = async (k) => (again.groups.size === 0 ? Promise.reject(new Failure("still there")) : remove(k));
  await assert.rejects(down(again.id, { discard: true }, again.ctx), failure(/^still there$/));
  assert.deepEqual(forgotten, [again.id]);
});

test("conversations that can't be deleted stop a discard, so it can be tried again", async () => {
  const w = await running();
  const { delete: remove } = w.ctx.store;
  w.ctx.store.delete = async () => Promise.reject(new Failure("read-only"));
  await assert.rejects(down(w.id, { discard: true }, w.ctx), failure(/^read-only$/));
  assert.equal(w.groups.size, 1);
  w.ctx.store.delete = remove;
  // A group whose labels name nothing in the store can still be removed.
  (w.groups.get(w.id) as Group).labels.project = "../..";
  await down(w.id, { discard: true }, w.ctx);
  assert.equal(w.groups.size, 0);
});

test("up marks the first start done beside what the image already set, and stops at a file it can't read", async () => {
  const settings = (stdout: string) => world({ answer: (call) => (call === "agent: keelson-settings" ? { stdout } : undefined) });
  const trusted = { "/workspace": { hasTrustDialogAccepted: true } };
  for (const [had, wrote] of [
    ["", { hasCompletedOnboarding: true, projects: trusted }],
    ['{"a":1,"hasCompletedOnboarding":false,"projects":{"/other":{"b":2},"/workspace":{"c":3,"hasTrustDialogAccepted":false}}}\n', { a: 1, hasCompletedOnboarding: true, projects: { "/other": { b: 2 }, "/workspace": { c: 3, hasTrustDialogAccepted: true } } }],
    ['{"projects":[1]}', { hasCompletedOnboarding: true, projects: trusted }],
  ] as const) {
    const w = settings(had);
    await up(RULES, {}, w.ctx);
    assert.deepEqual(w.inputs.map((text) => JSON.parse(text)), [wrote]);
  }
  for (const had of ["{", "[]", "null"]) await assert.rejects(up(RULES, {}, settings(had).ctx), failure(/\.claude\.json can't be read/));
});

test("an instance's log says when it was made, started, stopped, resumed and removed, and outlives it", async () => {
  const w = await running();
  const first = String(w.objects.get(`1/sample/events/${w.id}/log.jsonl`)).split("\n")[0] as string;
  const { v, seq, ts, ...create } = JSON.parse(first) as Record<string, unknown>;
  assert.deepEqual(create, { instance: w.id, owner: FAKE_OWNER.login, type: "lifecycle", action: "create", status: "ok", project: "sample", backend: "docker", image: `sha256:${hex("d")}`, keelson: "0.1.0" });
  // No keeper runs, so the command writes the stop itself.
  w.set(w.id, "keeper", "stopped");
  await list(w.ctx);
  await list(w.ctx);
  await resume(w.id, w.ctx);
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual(w.logOf(w.id), ["create ok", "start ok", "stop ok its keeper wasn't running", "resume ok", "destroy ok"]);
});

test("an up or a resume that fails, and a removal that does, say so in the log with the reason", async () => {
  const w = world({ answer: (call) => { if (call === "start agent") throw new Failure("no room"); } });
  await assert.rejects(up(RULES, {}, w.ctx), failure(/no room/));
  const [key] = [...w.objects.keys()];
  assert.deepEqual(w.logOf((key as string).split("/")[3] as string), ["create ok", "destroy ok up didn't finish: no room"]);

  // The keeper may be left, and is the one to write then.
  for (const [keeper, by] of [["running", 1], ["missing", 0]] as const) {
    const left = await running({ answer: (call) => { if (call === "destroy") throw new Failure("in use"); } });
    const { destroy } = left.ctx.backend;
    left.ctx.backend.destroy = async (id) => {
      left.set(id, "keeper", keeper);
      return destroy(id);
    };
    await assert.rejects(down(left.id, { discard: true }, left.ctx), failure(/^in use$/));
    assert.equal(left.logOf(left.id).at(-1), "destroy failed in use");
    assert.equal(left.calls.filter((c) => c === "keeper: log").length, by);
  }

  let broken = false;
  const r = await running({ answer: (call) => { if (broken && call === "start agent") throw new Failure("no room"); } });
  r.set(r.id, "agent", "stopped");
  broken = true;
  await assert.rejects(resume(r.id, r.ctx), failure(/no room/));
  assert.equal(r.logOf(r.id).at(-1), "resume failed no room");
});

test("a run's end is logged with its session, and one that never began isn't", async () => {
  const cases = [
    [{ stdout: result({ session_id: "s1", result: "the agent's own words" }) }, "run_finished ok"],
    [{ stdout: result({ session_id: "s1", subtype: "error_max_turns", is_error: true }), code: 1 }, "run_finished stopped_at_limit limits.run.max_turns"],
    [{ stdout: result({ session_id: "s1", is_error: true }), code: 1 }, "run_finished failed"],
    [{ code: 143 }, "run_finished failed it was ended before it finished"],
    [{ code: 1, stderr: "the agent's own words" }, "run_finished failed Claude Code didn't report a result"],
    [{ code: 75 }, "start ok"],
    [{ code: 76 }, "start ok"],
  ] as const;
  for (const [reply, line] of cases) {
    const w = await running({ answer: (call) => (call.startsWith("agent: keelson-run") ? reply : undefined) });
    await run(w.id, "x", { resume: false }, w.ctx);
    assert.equal(w.logOf(w.id).at(-1), line);
    const text = String(w.objects.get(`1/sample/events/${w.id}/log.jsonl`));
    assert.ok(!text.includes("own words"));
    assert.equal(text.includes('"session":"s1"'), "stdout" in reply);
  }
});

test("nothing new runs in an instance whose log can't be written, and it can still be removed", async () => {
  // An up whose keeper can't write never starts the agent's container.
  const never = world({ answer: (call) => (call === "keeper: status" ? { stdout: '{"locked":[],"unlogged":"no space"}' } : undefined) });
  await assert.rejects(up(RULES, {}, never.ctx), failure(/the event log of sample-\S+ can't be written, so nothing new runs in it: no space/));
  assert.ok(!never.calls.includes("start agent"));
  const refused = world({ answer: (call) => (call === "keeper: log" ? { code: 1, stdout: '{"error":"no space"}' } : undefined) });
  await assert.rejects(up(RULES, {}, refused.ctx), failure(/can't write to the event log of/));
  assert.ok(!refused.calls.includes("start agent"));

  let full = false;
  const w = await running({ answer: (call) => (full && call === "keeper: status" ? { stdout: '{"locked":[],"unlogged":"no space"}' } : undefined) });
  full = true;
  assert.deepEqual((await list(w.ctx)).map((i) => [i.status, i.unlogged]), [["running", "no space"]]);
  assert.match(w.logs.at(-1) ?? "", /can't be written, so nothing new runs in it: no space/);
  for (const use of [() => attach(w.id, CLAUDE, w.ctx), () => run(w.id, "x", { resume: false }, w.ctx)]) await assert.rejects(use(), failure(/can't be written/));
  // Losing the line about a removal is said, and doesn't stop it.
  w.ctx.store.append = async () => Promise.reject(new Failure("no space"));
  await down(w.id, { discard: false }, w.ctx);
  assert.equal(w.groups.size, 0);
  assert.match(w.logs.at(-1) ?? "", /can't write to the event log of sample-\S+: no space/);
});

test("a run's end is logged when its keeper stopped or crashed meanwhile", async () => {
  // Stopped: the command writes it. Crashed: the keeper does, once it is back.
  const docker = { code: 1, stderr: "Error response from daemon: Container 1a2b is restarting, wait until the container is running" };
  for (const [state, byKeeper, refusal] of [["stopped", 0, docker], ["restarting", 2, docker], ["restarting", 2, { code: 3, stderr: "connect ECONNREFUSED" }], ["restarting", 2, { code: 126, stderr: "OCI runtime exec failed: exec failed: cannot exec in a stopped container" }]] as const) {
    let refuse = false;
    const w = await running({
      answer: (call) => {
        if (call.startsWith("agent: keelson-run")) {
          w.set(w.id, "keeper", state);
          refuse = state === "restarting";
          return { stdout: result({ session_id: "s1" }) };
        }
        if (call === "keeper: log" && refuse) {
          refuse = false;
          return refusal;
        }
        return undefined;
      },
    });
    const before = w.calls.filter((c) => c === "keeper: log").length;
    await run(w.id, "x", { resume: false }, w.ctx);
    assert.equal(w.logOf(w.id).at(-1), "run_finished ok", state);
    assert.equal(w.calls.filter((c) => c === "keeper: log").length - before, byKeeper);
  }
  // After any other failure the keeper may have it, so it isn't sent again.
  let ran = false;
  const w = await running({
    answer: (call) => {
      if (call.startsWith("agent: keelson-run")) ran = true;
      return ran && call === "keeper: log" ? { code: 1, stderr: "the keeper didn't answer" } : undefined;
    },
  });
  w.calls.length = 0;
  await run(w.id, "x", { resume: false }, w.ctx);
  assert.equal(w.calls.filter((c) => c === "keeper: log").length, 1);
  assert.ok(w.logs.some((line) => /can't write to the event log of/.test(line)));
});

test("an instance from before there was an event log says how to get its files out", async () => {
  let old = false;
  const w = await running({ answer: (call) => (old && call === "keeper: log" ? { code: 2, stderr: "unknown command: log" } : undefined) });
  w.set(w.id, "agent", "stopped");
  old = true;
  await assert.rejects(resume(w.id, w.ctx), failure(/kept no event log.*docker cp keelson-sample-\S+-agent:\/workspace/));
});

test("events a stopped keeper lost are said to be missing in the line about its instance's end", async () => {
  const w = await running();
  w.objects.set(`1/sample/events/${w.id}/log.jsonl.missing`, Buffer.from("1"));
  await down(w.id, { discard: true }, w.ctx);
  assert.deepEqual(w.logOf(w.id).slice(-2), ["log_error the log couldn't be written, and its writer was restarted before it could say what is missing", "destroy ok"]);
  assert.ok(!w.objects.has(`1/sample/events/${w.id}/log.jsonl.missing`));
});
