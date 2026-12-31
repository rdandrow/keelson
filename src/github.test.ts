// The sign-in's requests, against a stand-in for GitHub that answers as GitHub's pages
// on the device flow say it does (docs/credentials.md). What GitHub itself does is in
// that page's trials.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { gitHub, type GitHub } from "./github.ts";
import { Failure } from "./tools.ts";

const CLIENT = "Iv23liAbCdEfGhIjKlMnOp";
const ACCESS = `ghu_${"A1b2".repeat(9)}`;
const REFRESH = `ghr_${"C3d4".repeat(19)}`;
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message) && !/gh[ur]_|SECRET/.test(e.message);

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  form: Record<string, string>;
}
type Answer = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

// One server for both of GitHub's hosts: the test tells them apart by path.
async function standIn(t: TestContext, answer: (seen: Seen, count: number) => Answer) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const s = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, form: Object.fromEntries(new URLSearchParams(body)) };
    seen.push(s);
    const a = answer(s, seen.length);
    res.writeHead(a.status ?? 200, { "content-type": a.json === undefined ? "text/html" : "application/json", ...a.headers });
    res.end(a.json === undefined ? (a.text ?? "") : JSON.stringify(a.json));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const slept: number[] = [];
  let now = Date.parse("2026-01-01T00:00:00Z");
  const client: GitHub = gitHub({
    addresses: { web: origin, api: origin },
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
  });
  return { client, seen, slept, origin, pass: (ms: number) => void (now += ms) };
}

const CODE = { device_code: "d".repeat(40), user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 };
const TOKEN = { access_token: ACCESS, expires_in: 28800, refresh_token: REFRESH, refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" };

test("a sign-in asks for a code, waits as GitHub says to, and comes back with a token for one repository", async (t) => {
  const g = await standIn(t, (s, count) => {
    if (s.url === "/login/device/code") return { json: CODE };
    // Not yet, twice; then slower; then the token.
    if (count <= 3) return { json: { error: "authorization_pending" } };
    if (count === 4) return { json: { error: "slow_down", interval: 10 } };
    return { json: TOKEN };
  });
  const code = await g.client.requestCode(CLIENT);
  assert.deepEqual(code, { deviceCode: CODE.device_code, userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device", expiresAt: Date.parse("2026-01-01T00:15:00Z"), interval: 5 });
  const token = await g.client.waitForToken(CLIENT, code, 1296269);
  assert.deepEqual(token, {
    access: { value: ACCESS, expires_at: "2026-01-01T08:00:25.000Z" },
    refresh: { value: REFRESH, expires_at: "2026-07-04T00:00:25.000Z" },
  });
  assert.deepEqual(g.slept, [5000, 5000, 5000, 10000]);
  const [first, ...polls] = g.seen;
  assert.deepEqual([first?.method, first?.url, first?.form, first?.headers.accept], ["POST", "/login/device/code", { client_id: CLIENT }, "application/json"]);
  assert.equal(polls.length, 4);
  for (const poll of polls) {
    assert.deepEqual([poll.method, poll.url], ["POST", "/login/oauth/access_token"]);
    assert.deepEqual(poll.form, { client_id: CLIENT, device_code: CODE.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code", repository_id: "1296269" });
  }
});

test("a sign-in that is declined, runs out of time or is given up ends with a line that says which", async (t) => {
  const ending = async (error: string) => {
    const g = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: CODE } : { json: { error, error_description: "SECRET" } }));
    return g.client.waitForToken(CLIENT, await g.client.requestCode(CLIENT), 1);
  };
  await assert.rejects(ending("access_denied"), failure(/^the sign-in was declined on GitHub's page$/));
  await assert.rejects(ending("expired_token"), failure(/^the code wasn't entered in time\. Run the command again for a new one$/));
  await assert.rejects(ending("device_flow_disabled"), failure(/^the GitHub App Iv23liAbCdEfGhIjKlMnOp doesn't have the device flow turned on/));
  await assert.rejects(ending("incorrect_client_credentials"), failure(/^GitHub doesn't know a GitHub App with the client ID Iv23liAbCdEfGhIjKlMnOp/));
  await assert.rejects(ending("some_new_error"), failure(/^GitHub refused the sign-in \(some_new_error\)$/));
  await assert.rejects(ending("an error\nwith [31m more"), failure(/^GitHub refused the sign-in$/));
  // GitHub never says the code ran out: the wait ends at the time the code was given.
  const quiet = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: { ...CODE, expires_in: 12 } } : { json: { error: "authorization_pending" } }));
  await assert.rejects(quiet.client.waitForToken(CLIENT, await quiet.client.requestCode(CLIENT), 1), failure(/^the code wasn't entered in time/));
  assert.deepEqual(quiet.slept, [5000, 5000, 2000]);
  // The owner pressed Ctrl-C.
  const stopped = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: CODE } : { json: { error: "authorization_pending" } }));
  const gone = new AbortController();
  const waiting = stopped.client.waitForToken(CLIENT, await stopped.client.requestCode(CLIENT), 1, gone.signal);
  gone.abort();
  await assert.rejects(waiting, failure(/^the sign-in was given up$/));
  assert.ok(stopped.seen.length <= 2);
});

test("an answer that isn't GitHub's as documented is refused, and never repeated", async (t) => {
  const code = async (json: unknown) => (await standIn(t, () => ({ json }))).client.requestCode(CLIENT);
  for (const bad of [
    { ...CODE, verification_uri: "https://github.com.example/login/device" }, { ...CODE, verification_uri: "https://example.com/SECRET" }, { ...CODE, user_code: "SECRET\u001b[2J" },
    { ...CODE, user_code: "" }, { ...CODE, device_code: "" }, { ...CODE, device_code: 7 }, { ...CODE, expires_in: "soon" }, { ...CODE, expires_in: -1 }, [], null, "SECRET",
  ]) {
    await assert.rejects(code(bad), failure(/^GitHub's answer to the sign-in's first request isn't one Keelson knows$/), JSON.stringify(bad));
  }
  // The pace asked for is kept within reason, whatever the answer says.
  assert.equal((await code({ ...CODE, interval: 0 })).interval, 1);
  assert.equal((await code({ ...CODE, interval: 100000 })).interval, 60);
  assert.equal((await code({ ...CODE, interval: undefined })).interval, 5);
  assert.equal((await code({ ...CODE, expires_in: 10 ** 9 })).expiresAt, Date.parse("2026-01-01T00:15:00Z"));
  await assert.rejects(code({ error: "device_flow_disabled" }), failure(/doesn't have the device flow turned on/));
  await assert.rejects((await standIn(t, () => ({ status: 404, text: "<html>SECRET" }))).client.requestCode(CLIENT), failure(/^GitHub answered the sign-in's first request with 404$/));

  const token = async (json: unknown) => {
    const g = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: CODE } : { json }));
    return g.client.waitForToken(CLIENT, await g.client.requestCode(CLIENT), 1);
  };
  for (const bad of [
    { ...TOKEN, access_token: "" }, { ...TOKEN, access_token: "has a space SECRET" }, { ...TOKEN, access_token: `ghu_${"é".repeat(40)}` }, { ...TOKEN, token_type: "mac" },
    { ...TOKEN, expires_in: 0 }, { ...TOKEN, expires_in: "x" }, { ...TOKEN, refresh_token: 5 }, { ...TOKEN, refresh_token_expires_in: -5 }, {}, [ACCESS],
    // A token that never expires isn't a GitHub App's with expiry on, which the design rests on.
    { access_token: ACCESS, token_type: "bearer", scope: "" }, { ...TOKEN, refresh_token: undefined },
  ]) {
    await assert.rejects(token(bad), failure(/^GitHub's answer to the sign-in isn't one Keelson knows\. The GitHub App must have "Expire user authorization tokens" turned on$/), JSON.stringify(bad));
  }
});

test("a token is renewed with its refresh token, and a refusal says to sign in again", async (t) => {
  const g = await standIn(t, () => ({ json: { ...TOKEN, access_token: `${ACCESS}2`, refresh_token: `${REFRESH}2` } }));
  assert.deepEqual(await g.client.refresh(CLIENT, REFRESH), {
    access: { value: `${ACCESS}2`, expires_at: "2026-01-01T08:00:00.000Z" },
    refresh: { value: `${REFRESH}2`, expires_at: "2026-07-04T00:00:00.000Z" },
  });
  assert.deepEqual(g.seen.map((s) => [s.method, s.url, s.form]), [["POST", "/login/oauth/access_token", { client_id: CLIENT, grant_type: "refresh_token", refresh_token: REFRESH }]]);
  const refused = await standIn(t, () => ({ json: { error: "bad_refresh_token", error_description: "SECRET" } }));
  await assert.rejects(refused.client.refresh(CLIENT, REFRESH), (e: unknown) => e instanceof Failure && e.message === "GitHub no longer takes this sign-in (bad_refresh_token)" && (e as { again?: boolean }).again === true);
  const down = await standIn(t, () => ({ status: 503, text: "SECRET" }));
  await assert.rejects(down.client.refresh(CLIENT, REFRESH), (e: unknown) => e instanceof Failure && e.message === "GitHub answered the renewal with 503" && (e as { again?: boolean }).again !== true);
});

test("who a token is, and which repository a name is, are read from the API with the token and nowhere else", async (t) => {
  const g = await standIn(t, (s) => {
    if (s.url === "/user") return { json: { login: "octocat", id: 583231, email: "SECRET" } };
    if (s.url === "/repos/example/sample") return { json: { id: 1296269, private: true, full_name: "Example/Sample" } };
    return { status: 404, json: { message: "Not Found" } };
  });
  assert.deepEqual(await g.client.user(ACCESS), { login: "octocat", id: 583231 });
  assert.deepEqual(await g.client.repository({ owner: "example", name: "sample" }, ACCESS), { id: 1296269, private: true });
  assert.deepEqual(await g.client.repository({ owner: "example", name: "sample" }), { id: 1296269, private: true });
  assert.equal(await g.client.repository({ owner: "example", name: "none" }), undefined);
  assert.deepEqual(g.seen.map((s) => [s.method, s.url, s.headers.authorization, s.headers["x-github-api-version"], s.headers.accept]), [
    ["GET", "/user", `Bearer ${ACCESS}`, "2022-11-28", "application/vnd.github+json"],
    ["GET", "/repos/example/sample", `Bearer ${ACCESS}`, "2022-11-28", "application/vnd.github+json"],
    ["GET", "/repos/example/sample", undefined, "2022-11-28", "application/vnd.github+json"],
    ["GET", "/repos/example/none", undefined, "2022-11-28", "application/vnd.github+json"],
  ]);
  for (const bad of [{ login: "octocat" }, { login: "a b", id: 1 }, { login: "octocat", id: 0 }, { login: "octocat", id: 1.5 }, { login: "x".repeat(40), id: 1 }, []]) {
    const odd = await standIn(t, () => ({ json: bad }));
    await assert.rejects(odd.client.user(ACCESS), failure(/^GitHub's answer about who signed in isn't one Keelson knows$/), JSON.stringify(bad));
  }
  const refused = await standIn(t, () => ({ status: 401, json: { message: "Bad credentials SECRET" } }));
  await assert.rejects(refused.client.user(ACCESS), failure(/^GitHub answered the question of who signed in with 401$/));
  await assert.rejects(refused.client.repository({ owner: "example", name: "sample" }, ACCESS), failure(/^GitHub answered the question of which repository example\/sample is with 401$/));
});

test("a request that gets no answer, or a server in trouble, doesn't end a sign-in the owner is in the middle of", async (t) => {
  const g = await standIn(t, (s, count) => {
    if (s.url === "/login/device/code") return { json: CODE };
    if (count === 2) return { status: 503, text: "<html>Unicorn" };
    if (count === 3) return { status: 502, json: { message: "SECRET" } };
    return { json: TOKEN };
  });
  const token = await g.client.waitForToken(CLIENT, await g.client.requestCode(CLIENT), 1296269);
  assert.equal(token.access.value, ACCESS);
  assert.equal(g.seen.length, 4);
  // If that is all there is until the code runs out, the reason given is the last one.
  const down = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: { ...CODE, expires_in: 12 } } : { status: 503, text: "" }));
  await assert.rejects(down.client.waitForToken(CLIENT, await down.client.requestCode(CLIENT), 1), failure(/^GitHub answered the sign-in with 503$/));
  // An answer that isn't the server's trouble still ends it, and isn't blamed on the app's settings.
  const odd = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: CODE } : { status: 404, json: {} }));
  await assert.rejects(odd.client.waitForToken(CLIENT, await odd.client.requestCode(CLIENT), 1), failure(/^GitHub answered the sign-in with 404$/));
  const settings = await standIn(t, (s) => (s.url === "/login/device/code" ? { json: CODE } : { json: { access_token: ACCESS, token_type: "bearer" } }));
  await assert.rejects(settings.client.waitForToken(CLIENT, await settings.client.requestCode(CLIENT), 1), failure(/"Expire user authorization tokens" turned on$/));
  // A managed user's login has an underscore.
  const managed = await standIn(t, () => ({ json: { login: "mona_acme", id: 7 } }));
  assert.deepEqual(await managed.client.user(ACCESS), { login: "mona_acme", id: 7 });
});

test("the repositories a token reaches are every one of every installation it can see", async (t) => {
  const page = (ids: number[], total: number) => ({ json: { total_count: total, repositories: ids.map((id) => ({ id, full_name: "SECRET" })) } });
  const many = Array.from({ length: 100 }, (_, i) => 1000 + i);
  const g = await standIn(t, (s) => {
    if (s.url === "/user/installations?per_page=100&page=1") return { json: { total_count: 2, installations: [{ id: 11 }, { id: 22 }] } };
    if (s.url === "/user/installations/11/repositories?per_page=100&page=1") return page(many, 101);
    if (s.url === "/user/installations/11/repositories?per_page=100&page=2") return page([7], 101);
    if (s.url === "/user/installations/22/repositories?per_page=100&page=1") return page([8, 7], 2);
    return { status: 404, json: {} };
  });
  assert.deepEqual(await g.client.reach(ACCESS), [7, 8, ...many]);
  assert.ok(g.seen.every((s) => s.headers.authorization === `Bearer ${ACCESS}`));
  const none = await standIn(t, () => ({ json: { total_count: 0, installations: [] } }));
  assert.deepEqual(await none.client.reach(ACCESS), []);
  // Anything that leaves the list in doubt is a failure, never a shorter list.
  const doubt = async (answer: (s: Seen) => Answer) => (await standIn(t, answer)).client.reach(ACCESS);
  const installations = { json: { total_count: 1, installations: [{ id: 11 }] } };
  for (const [what, answer] of [
    ["a refusal", () => ({ status: 403, json: { message: "SECRET" } })],
    ["no list", () => ({ json: { total_count: 1 } })],
    ["an installation with no ID", () => ({ json: { total_count: 1, installations: [{}] } })],
    ["fewer installations than counted", () => ({ json: { total_count: 2, installations: [{ id: 11 }] } })],
    ["a refused page", (s: Seen) => (s.url.startsWith("/user/installations?") ? installations : { status: 500, json: {} })],
    ["a repository with no ID", (s: Seen) => (s.url.startsWith("/user/installations?") ? installations : { json: { total_count: 1, repositories: [{ id: "7" }, { id: 1 }] } })],
    ["fewer repositories than counted", (s: Seen) => (s.url.startsWith("/user/installations?") ? installations : s.url.endsWith("page=1") ? page([1], 3) : page([], 3))],
    ["more than can be read", (s: Seen) => (s.url.startsWith("/user/installations?") ? installations : page(many, 10 ** 6))],
  ] as [string, (s: Seen) => Answer][]) {
    await assert.rejects(doubt(answer), failure(/^GitHub (answered the question of what the sign-in reaches with \d+|didn't say clearly what the sign-in reaches)$/), what);
  }
});

test("a request follows no redirect, and one that gets no answer says so without its token", async (t) => {
  const elsewhere = await standIn(t, () => ({ json: { login: "mallory", id: 2 } }));
  const g = await standIn(t, () => ({ status: 302, headers: { location: `${elsewhere.origin}/user` } }));
  await assert.rejects(g.client.user(ACCESS), failure(/^GitHub answered the question of who signed in with 302$/));
  assert.equal(elsewhere.seen.length, 0);
  const nowhere = gitHub({ addresses: { web: "http://127.0.0.1:1", api: "http://127.0.0.1:1" }, now: Date.now, sleep: async () => {} });
  await assert.rejects(nowhere.user(ACCESS), failure(/^GitHub couldn't be reached for the question of who signed in$/));
  await assert.rejects(nowhere.requestCode(CLIENT), failure(/^GitHub couldn't be reached for the sign-in's first request$/));
});
