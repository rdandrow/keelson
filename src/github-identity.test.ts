// Signing in to GitHub for an instance, keeping the sign-in and renewing it, with
// stand-ins for GitHub, the keychain and the clock.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignInAgain, type GitHub, type Token } from "./github.ts";
import { gitHubIdentity } from "./github-identity.ts";
import type { SecretStore } from "./secret-store.ts";
import { Failure } from "./tools.ts";

const CLIENT = "Iv23liAbCdEfGhIjKlMnOp";
const REPO = "https://github.com/example/sample";
const REQUEST = { repo: REPO, clientId: CLIENT };
const START = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message) && !/gh[ur]_/.test(e.message);

const token = (n: number, at: number): Token => ({
  access: { value: `ghu_access${n}`, expires_at: new Date(at + 8 * HOUR).toISOString() },
  refresh: { value: `ghr_refresh${n}`, expires_at: new Date(at + 180 * 24 * HOUR).toISOString() },
});

function world(t: TestContext, more: Partial<GitHub> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "keelson-identity-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const w = {
    now: START,
    engine: "engine-a",
    model: { value: "sk-ant-model-key" } as { value: string } | undefined,
    modelKey: undefined as (() => Promise<{ value: string } | undefined>) | undefined,
    logs: [] as string[],
    calls: [] as string[],
    held: new Map<string, string>(),
    slept: [] as number[],
    issued: 0,
    reach: [1296269],
  };
  const github: GitHub = {
    async requestCode(clientId) {
      w.calls.push(`code ${clientId}`);
      return { deviceCode: "d", userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device", expiresAt: w.now + 900_000, interval: 5 };
    },
    async waitForToken(clientId, _code, repositoryId) {
      w.calls.push(`token ${clientId} ${repositoryId}`);
      return token(++w.issued, w.now);
    },
    async refresh(clientId, refreshToken) {
      w.calls.push(`refresh ${clientId} ${refreshToken}`);
      return token(++w.issued, w.now);
    },
    async user(access) {
      w.calls.push(`user ${access}`);
      return { login: "octocat", id: 583231 };
    },
    async reach(access) {
      w.calls.push(`reach ${access}`);
      return w.reach;
    },
    async repository(repo, access) {
      w.calls.push(`repository ${repo.owner}/${repo.name}${access === undefined ? "" : " with a token"}`);
      if (repo.name === "hidden") return access === undefined ? undefined : { id: 42, private: true };
      return repo.name === "sample" ? { id: 1296269, private: false } : undefined;
    },
    ...more,
  };
  const store: SecretStore = {
    kind: "file",
    get: async (name) => w.held.get(name),
    set: async (name, value) => void w.held.set(name, value),
    delete: async (name) => void w.held.delete(name),
  };
  const identity = gitHubIdentity({
    github, store, directory,
    now: () => w.now,
    sleep: async (ms) => void w.slept.push(ms),
    log: (line) => void w.logs.push(line),
    modelKey: async () => (w.modelKey === undefined ? w.model : w.modelKey()),
    engine: async () => w.engine,
  });
  Object.assign(w, { github, store, directory });
  return { ...w, w: w as typeof w & { github: GitHub; store: SecretStore; directory: string }, identity, directory, store };
}

test("a sign-in shows the code, limits the token to the project's repository, and is checked before it is used", async (t) => {
  const { w, identity } = world(t);
  const signed = await identity.signIn(REQUEST);
  assert.deepEqual(signed, {
    owner: { login: "octocat", id: 583231 },
    credentials: { github: { value: "ghu_access1", expires_at: "2026-01-01T08:00:00.000Z" }, model: { value: "sk-ant-model-key" } },
  });
  assert.deepEqual(w.calls, ["repository example/sample", `code ${CLIENT}`, `token ${CLIENT} 1296269`, "user ghu_access1", "reach ghu_access1"]);
  assert.deepEqual(w.logs, ["To sign in to GitHub for example/sample, open https://github.com/login/device and enter the code WDJB-MJHT"]);
  // With no model key the instance still gets GitHub.
  w.model = undefined;
  assert.equal((await identity.signIn(REQUEST)).credentials.model, null);
});

test("a token that reaches anything but the project's repository is never handed over", async (t) => {
  for (const [reach, why] of [
    [[], /^the sign-in reaches no repository\. Install the GitHub App Iv23liAbCdEfGhIjKlMnOp on example\/sample, and sign in again$/],
    [[1296269, 5], /^the sign-in reaches 2 repositories, and must reach example\/sample alone\. GitHub didn't limit it/],
    [[5], /^the sign-in reaches another repository than example\/sample/],
  ] as [number[], RegExp][]) {
    const { w, identity } = world(t);
    w.reach = reach;
    await assert.rejects(identity.signIn(REQUEST), failure(why));
  }
  const unclear = world(t, { reach: async () => { throw new Failure("GitHub didn't say clearly what the sign-in reaches"); } });
  await assert.rejects(unclear.identity.signIn(REQUEST), failure(/didn't say clearly/));
});

test("a private repository is signed in for by the number its manifest gives, which is then checked to be its own", async (t) => {
  const hidden = { repo: "https://github.com/example/hidden", clientId: CLIENT };
  const { w, identity } = world(t);
  w.reach = [42];
  const signed = await identity.signIn({ ...hidden, repositoryId: 42 });
  assert.equal(signed.credentials.github?.value, "ghu_access1");
  // Nothing is asked before there is a token: GitHub wouldn't say.
  assert.deepEqual(w.calls, [`code ${CLIENT}`, `token ${CLIENT} 42`, "user ghu_access1", "repository example/hidden with a token", "reach ghu_access1"]);
  await identity.keep("hidden-1a2b3c4d", signed);
  assert.equal((JSON.parse(w.held.get("hidden-1a2b3c4d") ?? "") as { repository_id: number }).repository_id, 42);
  // The number of another repository the owner can reach: the token is limited to that one, and isn't used.
  w.reach = [1296269];
  await assert.rejects(identity.signIn({ ...hidden, repositoryId: 1296269 }), failure(/^github\.repository_id in keelson\.yaml is 1296269, and example\/hidden is number 42 on GitHub$/));
  // A repository the account can't see even signed in.
  await assert.rejects(identity.signIn({ repo: "https://github.com/example/nowhere", clientId: CLIENT, repositoryId: 7 }), failure(/^GitHub shows your account no repository example\/nowhere$/));
  // Without the number, the message says how to get it.
  await assert.rejects(identity.signIn(hidden), failure(/^GitHub shows no repository example\/hidden to someone who hasn't signed in\. If it is private, add its number to keelson\.yaml as github\.repository_id: gh api repos\/example\/hidden --jq \.id prints it$/));
});

test("what a sign-in needs is asked for before GitHub is", async (t) => {
  const { w, identity } = world(t);
  await assert.rejects(identity.signIn({ repo: REPO }), failure(/^this project's keelson\.yaml names no GitHub App to sign in through\. Add github\.app_client_id/));
  await assert.rejects(identity.signIn({ repo: "https://gitlab.com/a/b", clientId: CLIENT }), failure(/isn't a repository on GitHub/));
  assert.deepEqual(w.calls, []);
  await assert.rejects(identity.signIn({ repo: "https://github.com/example/hidden", clientId: CLIENT }), failure(/^GitHub shows no repository example\/hidden to someone who hasn't signed in/));
  assert.deepEqual(w.calls, ["repository example/hidden"]);
  const gone = new AbortController();
  gone.abort();
  const stopped = world(t, { waitForToken: async (_c, _d, _r, signal) => { throw new Failure(signal?.aborted ? "the sign-in was given up" : "no signal"); } });
  await assert.rejects(stopped.identity.signIn(REQUEST, gone.signal), failure(/given up/));
});

test("a sign-in that is kept comes back for its instance, with the model key read again", async (t) => {
  const { w, identity } = world(t);
  const signed = await identity.signIn(REQUEST);
  assert.equal(await identity.stored("sample-1a2b3c4d"), undefined);
  await identity.keep("sample-1a2b3c4d", signed);
  w.model = { value: "sk-ant-another-key" };
  w.now += 7 * HOUR;
  w.calls.length = 0;
  assert.deepEqual(await identity.stored("sample-1a2b3c4d"), { github: signed.credentials.github, model: { value: "sk-ant-another-key" } });
  assert.equal(identity.renewed("sample-1a2b3c4d"), false);
  assert.deepEqual(w.calls, []);
  // What is kept is the sign-in and what renewing it takes, and no model key.
  const kept = JSON.parse(w.held.get("sample-1a2b3c4d") ?? "") as Record<string, unknown>;
  assert.deepEqual(Object.keys(kept).sort(), ["access", "client_id", "owner", "refresh", "repo", "repository_id", "version"]);
  assert.ok(!JSON.stringify(kept).includes("sk-ant"));
  // Only what this command signed in can be kept.
  await assert.rejects(identity.keep("sample-00000000", { ...signed }), failure(/isn't a sign-in this command made/));
  await identity.forget("sample-1a2b3c4d");
  assert.equal(await identity.stored("sample-1a2b3c4d"), undefined);
  assert.equal(w.held.size, 0);
});

test("a token that ran out is renewed once, checked again, and kept in place of the old one", async (t) => {
  const { w, identity } = world(t);
  await identity.keep("sample-1a2b3c4d", await identity.signIn(REQUEST));
  w.now += 8 * HOUR - 30_000;
  w.calls.length = 0;
  const [first, second] = await Promise.all([identity.stored("sample-1a2b3c4d"), identity.stored("sample-1a2b3c4d")]);
  assert.deepEqual(first?.github, { value: "ghu_access2", expires_at: new Date(w.now + 8 * HOUR).toISOString() });
  assert.deepEqual(second, first);
  // The keeper holds the old one, and the command is told to hand it the new.
  assert.equal(identity.renewed("sample-1a2b3c4d"), true);
  assert.equal(identity.renewed("sample-00000000"), false);
  // It stays owed, to this command and to later ones, until the keeper has it: an
  // interrupt before the handover would leave the keeper with a token GitHub ended.
  const later = gitHubIdentity({ github: w.github, store: w.store, directory: w.directory, now: () => w.now, log: () => undefined, modelKey: async () => w.model, engine: async () => w.engine });
  assert.equal(later.renewed("sample-1a2b3c4d"), false);
  await later.stored("sample-1a2b3c4d", { proof: true });
  assert.equal(later.renewed("sample-1a2b3c4d"), false);
  await later.stored("sample-1a2b3c4d");
  assert.equal(later.renewed("sample-1a2b3c4d"), true);
  // A keeper given an older token than the kept one is still owed the kept one.
  await later.handed("sample-1a2b3c4d", "ghu_access1");
  assert.equal(later.renewed("sample-1a2b3c4d"), true);
  assert.ok((w.held.get("sample-1a2b3c4d") ?? "").includes("owed"));
  await later.handed("sample-1a2b3c4d", "ghu_access2");
  assert.equal(later.renewed("sample-1a2b3c4d"), false);
  assert.ok(!(w.held.get("sample-1a2b3c4d") ?? "").includes("owed"));
  const after = gitHubIdentity({ github: w.github, store: w.store, directory: w.directory, now: () => w.now, log: () => undefined, modelKey: async () => w.model, engine: async () => w.engine });
  await after.stored("sample-1a2b3c4d");
  assert.equal(after.renewed("sample-1a2b3c4d"), false);
  // One renewal for two commands: the second's refresh token would be dead.
  assert.deepEqual(w.calls, [`refresh ${CLIENT} ghr_refresh1`, "reach ghu_access2"]);
  assert.match(w.held.get("sample-1a2b3c4d") ?? "", /ghr_refresh2/);
  assert.ok(!(w.held.get("sample-1a2b3c4d") ?? "").includes("ghr_refresh1"));
});

test("a renewal that fails leaves GitHub expired for the instance, and the owner signs in again", async (t) => {
  const expiredAt = "2026-01-01T08:00:00.000Z";
  const cases: [string, Partial<GitHub>, number[], RegExp | undefined][] = [
    ["GitHub no longer takes it", { refresh: async () => { throw new SignInAgain("GitHub no longer takes this sign-in (bad_refresh_token)"); } }, [1296269], undefined],
    ["GitHub can't be reached", { refresh: async () => { throw new Failure("GitHub couldn't be reached for the renewal"); } }, [1296269], /^the GitHub sign-in of sample-1a2b3c4d wasn't renewed: GitHub couldn't be reached for the renewal$/],
    ["the renewed token reaches more", {}, [1296269, 5], /^the renewed GitHub sign-in of sample-1a2b3c4d isn't used: the sign-in reaches 2 repositories/],
  ];
  for (const [what, more, reach, said] of cases) {
    const { w, identity } = world(t, more);
    await identity.keep("sample-1a2b3c4d", await identity.signIn(REQUEST));
    w.now += 9 * HOUR;
    w.reach = reach;
    w.logs.length = 0;
    const stored = await identity.stored("sample-1a2b3c4d");
    // The old token, run out: one that reaches too much is kept nowhere and goes nowhere.
    assert.equal(stored?.github?.value, "ghu_access1", what);
    assert.ok(!(w.held.get("sample-1a2b3c4d") ?? "").includes("ghu_access2"), what);
    assert.ok(Date.parse(stored?.github?.expires_at ?? "") <= w.now, what);
    assert.deepEqual(stored?.model, { value: "sk-ant-model-key" }, what);
    assert.equal(w.logs.length, said === undefined ? 0 : 1, what);
    assert.deepEqual(w.slept, [], what);
    if (said !== undefined) assert.match(w.logs[0] ?? "", said);
    assert.ok(!w.logs.join().includes("ghr_"));
  }
  // An answer about its reach that doesn't come is asked for again, before the owner is.
  let answers = 0;
  const flaky = world(t);
  const reach = flaky.w.github.reach;
  flaky.w.github.reach = async (access) => (++answers === 2 || answers === 3 ? Promise.reject(new Failure("GitHub answered the question of what the sign-in reaches with 502")) : reach(access));
  await flaky.identity.keep("sample-1a2b3c4d", await flaky.identity.signIn(REQUEST));
  flaky.w.now += 9 * HOUR;
  assert.equal((await flaky.identity.stored("sample-1a2b3c4d"))?.github?.value, "ghu_access2");
  assert.deepEqual([answers, flaky.w.slept], [4, [2000, 2000]]);
  assert.deepEqual(flaky.w.logs.slice(-2), Array(2).fill("asking GitHub again what the renewed sign-in of sample-1a2b3c4d reaches: GitHub answered the question of what the sign-in reaches with 502"));

  // The new refresh token is kept before anything else is asked: the old one is dead, and
  // an interrupt during the question would otherwise cost a new sign-in.
  const cut = world(t);
  await cut.identity.keep("sample-1a2b3c4d", await cut.identity.signIn(REQUEST));
  cut.w.now += 9 * HOUR;
  const asked = cut.w.github.reach;
  let keptThen = "";
  cut.w.github.reach = async (access) => ((keptThen = cut.w.held.get("sample-1a2b3c4d") ?? ""), asked(access));
  await cut.identity.stored("sample-1a2b3c4d");
  assert.ok(keptThen.includes("ghr_refresh2") && !keptThen.includes("ghu_access2") && !keptThen.includes("ghr_refresh1"));

  // A command that stopped waiting for this one and renewed again: its sign-in stands,
  // this one's token is dead, and so is this one's hold on the lock.
  const raced = world(t);
  await raced.identity.keep("sample-1a2b3c4d", await raced.identity.signIn(REQUEST));
  raced.w.now += 9 * HOUR;
  const lock = join(raced.directory, "sample-1a2b3c4d.lock");
  const theirs = (raced.w.held.get("sample-1a2b3c4d") ?? "").replace("ghr_refresh1", "ghr_refresh3").replace("ghu_access1", "ghu_access3").replace("2026-01-01T08:00:00.000Z", "2026-01-01T17:00:00.000Z");
  const plain = raced.w.github.reach;
  raced.w.github.reach = async (access) => {
    raced.w.held.set("sample-1a2b3c4d", theirs);
    writeFileSync(lock, "999999999 theirs");
    return plain(access);
  };
  assert.equal((await raced.identity.stored("sample-1a2b3c4d"))?.github?.value, "ghu_access3");
  assert.equal(raced.w.held.get("sample-1a2b3c4d"), theirs);
  assert.equal(raced.identity.renewed("sample-1a2b3c4d"), false);
  assert.equal(readFileSync(lock, "utf8"), "999999999 theirs");
  // A token whose refresh token ran out too isn't sent anywhere.
  const { w, identity } = world(t);
  await identity.keep("sample-1a2b3c4d", await identity.signIn(REQUEST));
  w.now += 200 * 24 * HOUR;
  w.calls.length = 0;
  assert.equal((await identity.stored("sample-1a2b3c4d"))?.github?.expires_at, expiredAt);
  assert.deepEqual(w.calls, []);
});

test("a command is given only what it needs: proof asks nothing of GitHub or the model key, and a long session renews first", async (t) => {
  const { w, identity } = world(t);
  const signed = await identity.signIn(REQUEST);
  await identity.keep("sample-1a2b3c4d", signed);
  // The command that prints the model key fails: removing an instance doesn't need it.
  let asked = 0;
  w.modelKey = async () => (asked++, Promise.reject(new Failure("KEELSON_MODEL_KEY_COMMAND failed (exit 1), so there is no model key")));
  w.now += 9 * HOUR;
  w.calls.length = 0;
  assert.deepEqual(await identity.stored("sample-1a2b3c4d", { proof: true }), { github: signed.credentials.github, model: null });
  assert.equal((await identity.signIn({ ...REQUEST, githubOnly: true })).credentials.model, null);
  assert.deepEqual([asked, w.calls.filter((c) => c.startsWith("refresh"))], [0, []]);
  await assert.rejects(identity.stored("sample-1a2b3c4d"), failure(/there is no model key/));

  // A token with ten minutes left is good for a command, and not for an hour's run.
  const later = world(t);
  await later.identity.keep("sample-1a2b3c4d", await later.identity.signIn(REQUEST));
  later.w.now += 8 * HOUR - 600_000;
  later.w.calls.length = 0;
  assert.equal((await later.identity.stored("sample-1a2b3c4d"))?.github?.value, "ghu_access1");
  assert.equal((await later.identity.stored("sample-1a2b3c4d", { lasting: 300_000 }))?.github?.value, "ghu_access1");
  assert.deepEqual(later.w.calls, []);
  assert.equal((await later.identity.stored("sample-1a2b3c4d", { lasting: HOUR }))?.github?.value, "ghu_access2");
  assert.equal(later.identity.renewed("sample-1a2b3c4d"), true);
  // A run longer than a token lasts doesn't renew one that was just renewed, at every command.
  later.w.calls.length = 0;
  assert.equal((await later.identity.stored("sample-1a2b3c4d", { lasting: 24 * HOUR }))?.github?.value, "ghu_access2");
  assert.deepEqual(later.w.calls, []);
  // GitHub's own refusal of a renewal ends the old token with it, good or not.
  const ended = world(t, { refresh: async () => { throw new SignInAgain("GitHub no longer takes this sign-in (bad_refresh_token)"); } });
  await ended.identity.keep("sample-1a2b3c4d", await ended.identity.signIn(REQUEST));
  ended.w.now += 8 * HOUR - 600_000;
  assert.equal((await ended.identity.stored("sample-1a2b3c4d", { lasting: HOUR }))?.github?.expires_at, new Date(ended.w.now).toISOString());
  // One that can't be renewed for now is used for as long as it is good.
  const offline = world(t, { refresh: async () => { throw new Failure("GitHub couldn't be reached for the renewal"); } });
  await offline.identity.keep("sample-1a2b3c4d", await offline.identity.signIn(REQUEST));
  offline.w.now += 8 * HOUR - 600_000;
  const asIs = await offline.identity.stored("sample-1a2b3c4d", { lasting: HOUR });
  assert.deepEqual(asIs?.github, { value: "ghu_access1", expires_at: "2026-01-01T08:00:00.000Z" });
});

test("what is kept under a name but isn't a sign-in is as good as none", async (t) => {
  const { w, identity } = world(t);
  await identity.keep("sample-1a2b3c4d", await identity.signIn(REQUEST));
  const whole = JSON.parse(w.held.get("sample-1a2b3c4d") ?? "") as Record<string, unknown>;
  assert.notEqual(await identity.stored("sample-1a2b3c4d"), undefined);
  // A later version's record may mean something else by the same fields.
  for (const text of ["", "not json", "[]", JSON.stringify({ ...whole, version: 2 }), JSON.stringify({ ...whole, refresh: undefined }), JSON.stringify({ ...whole, access: { value: "ghu_x", expires_at: "soon" } })]) {
    w.held.set("sample-1a2b3c4d", text);
    assert.equal(await identity.stored("sample-1a2b3c4d"), undefined, text);
  }
});

test("sign-ins of instances that are gone from this engine are deleted, and no other's", async (t) => {
  const { w, identity, directory, store } = world(t);
  for (const id of ["here-00000001", "gone-00000002"]) await identity.keep(id, await identity.signIn(REQUEST));
  w.engine = "engine-b";
  await identity.keep("other-00000003", await identity.signIn(REQUEST));
  // On engine-b, the two made on engine-a aren't known to be gone.
  w.now += 1000;
  await identity.sweep([], w.now);
  assert.deepEqual([...w.held.keys()].sort(), ["gone-00000002", "here-00000001"]);
  w.engine = "engine-a";
  // One kept since the instances were listed belongs to an instance the list is too old to show.
  await identity.keep("new-00000004", await identity.signIn(REQUEST));
  await identity.sweep(["here-00000001"], w.now - 1);
  assert.deepEqual([...w.held.keys()].sort(), ["here-00000001", "new-00000004"]);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "index.json"), "utf8")), { "here-00000001": { engine: "engine-a", at: START }, "new-00000004": { engine: "engine-a", at: START + 1000 } });
  await identity.forget("new-00000004");
  // A list that can't be read as one (a write a power cut ended) is started again, and
  // stops no command: not a sweep, and not the next sign-in kept.
  for (const text of ["", "not json", "[]"]) {
    writeFileSync(join(directory, "index.json"), text);
    await identity.sweep([], w.now);
    assert.deepEqual([...w.held.keys()], ["here-00000001"]);
    assert.match(w.logs.at(-1) ?? "", /^the list of sign-ins, .*index\.json, couldn't be read as one, and is started again$/);
    // Said once: the list is written again as an empty one.
    assert.equal(readFileSync(join(directory, "index.json"), "utf8"), "{}\n");
    const said = w.logs.length;
    await identity.sweep([], w.now);
    assert.equal(w.logs.length, said);
    await identity.keep("kept-00000005", await identity.signIn(REQUEST));
    assert.deepEqual(JSON.parse(readFileSync(join(directory, "index.json"), "utf8")), { "kept-00000005": { engine: "engine-a", at: w.now } });
    await identity.forget("kept-00000005");
  }
  // A store that fails stops no command either.
  await identity.keep("gone-00000006", await identity.signIn(REQUEST));
  w.now += 1000;
  store.delete = async () => Promise.reject(new Failure("can't delete the sign-in from the keychain"));
  await identity.sweep([], w.now);
  assert.equal(w.logs.at(-1), "sign-ins of removed instances weren't looked for: can't delete the sign-in from the keychain");
});
