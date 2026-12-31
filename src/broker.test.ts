import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brokerHandler, instanceEnv, parseRepo, PLACEHOLDER, readConfig, route, type BrokerConfig } from "./broker.ts";
import { EventWriter } from "./event-writer.ts";
import { brokerServer, Keeper } from "./keeper.ts";

const KEY = "sk-ant-REAL-KEY";
const TOKEN = "ghu_REALTOKEN";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

// Stands in for the model's API and for GitHub: it keeps what it was sent.
async function upstream(t: TestContext, answer: { status?: number; headers?: Record<string, string | string[]>; body?: string } = {}) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    try {
      for await (const chunk of req) body += String(chunk);
    } catch {
      // The broker gave the request up part way: nothing arrived whole.
      return;
    }
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    res.writeHead(answer.status ?? 200, { "content-type": "text/plain", ...answer.headers });
    res.end(answer.body ?? "from upstream");
  });
  const origin = await listen(t, server);
  return { origin, seen };
}

async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const BOTH = JSON.stringify({ github: { value: TOKEN }, model: { value: KEY } });

function newKeeper(credentials: string | undefined) {
  const log = { full: false };
  const keeper = new Keeper(new EventWriter({ instance: "sample-1", owner: "octocat" }, {
    tail: async () => Buffer.alloc(0),
    append: async () => {
      if (log.full) throw new Error("no space");
    },
  }));
  if (credentials !== undefined) keeper.unlock(credentials);
  return { keeper, log };
}

// A broker in front of one stand-in, which is the model's API and both of GitHub's hosts.
async function broker(t: TestContext, options: { credentials?: string; locked?: boolean; config?: Partial<BrokerConfig>; answer?: Parameters<typeof upstream>[1] } = {}) {
  const up = await upstream(t, options.answer);
  const { keeper, log } = newKeeper(options.locked ? undefined : (options.credentials ?? BOTH));
  const config: BrokerConfig = { repo: { owner: "example", name: "sample" }, model: up.origin, github: up.origin, githubApi: up.origin, ...options.config };
  const origin = await listen(t, createServer(brokerHandler(keeper, config)));
  // Node's own client, so a path is sent as it is written and the Host header can be set.
  const ask = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request(`${origin}${path}`, { method, headers, path }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  return { ask, origin, seen: up.seen, keeper, log };
}

const API = { host: "api.github.com" };

test("a model request goes on with the owner's key in place of whatever the instance sent", async (t) => {
  const b = await broker(t);
  const r = await b.ask("POST", "/model/v1/messages?beta=true", {
    authorization: `Bearer ${PLACEHOLDER}`, "x-api-key": "another", cookie: "a=b", "proxy-authorization": "Basic x", "anthropic-version": "2023-06-01", "anthropic-beta": "one,two", "content-type": "application/json",
  }, '{"model":"m"}');
  assert.deepEqual([r.status, r.body], [200, "from upstream"]);
  assert.equal(b.seen.length, 1);
  const [sent] = b.seen as [Seen];
  assert.deepEqual([sent.method, sent.url, sent.body], ["POST", "/v1/messages?beta=true", '{"model":"m"}']);
  assert.equal(sent.headers["x-api-key"], KEY);
  for (const gone of ["authorization", "cookie", "proxy-authorization"]) assert.equal(sent.headers[gone], undefined, gone);
  assert.deepEqual([sent.headers["anthropic-version"], sent.headers["anthropic-beta"], sent.headers["content-type"]], ["2023-06-01", "one,two", "application/json"]);
  // The stand-in's own address, not the name the instance used.
  assert.match(sent.headers.host ?? "", /^127\.0\.0\.1:/);
});

test("the model's address may have a path of its own, and token counting is the one other request", async (t) => {
  const up = await upstream(t);
  const b = await broker(t, { config: { model: `${up.origin}/gateway` } });
  assert.equal((await b.ask("POST", "/model/v1/messages/count_tokens", {}, "{}")).status, 200);
  assert.deepEqual(up.seen.map((s) => s.url), ["/gateway/v1/messages/count_tokens"]);
});

test("the model's answer comes back as it was sent, without a cookie", async (t) => {
  const b = await broker(t, { answer: { status: 429, headers: { "retry-after": "3", "set-cookie": ["a=b"], "content-type": "text/event-stream" }, body: "event: x\n\n" } });
  const r = await b.ask("POST", "/model/v1/messages", {}, "{}");
  assert.deepEqual([r.status, r.body, r.headers["retry-after"], r.headers["content-type"], r.headers["set-cookie"]], [429, "event: x\n\n", "3", "text/event-stream", undefined]);
});

test("any other request under the model's name is refused, and nothing is sent on", async (t) => {
  const b = await broker(t);
  for (const [method, path] of [
    ["GET", "/model/v1/messages"], ["HEAD", "/model/api/hello"], ["POST", "/model/v1/complete"], ["POST", "/model/v1/messages/batches"], ["POST", "/model/v1/messages/"],
    ["POST", "/model/v1/messages/../models"], ["POST", "/model/v1/%6dessages"], ["POST", "/model//v1/messages"], ["POST", "/model/v1/files"], ["POST", "/v1/messages"], ["GET", "/"],
    ["POST", "/model/v1/messages/count_tokens/x"], ["POST", "/MODEL/v1/messages"],
  ] as const) {
    const r = await b.ask(method, path, {}, method === "POST" ? "{}" : undefined);
    assert.ok(r.status === 403 || r.status === 404, `${method} ${path}: ${r.status}`);
    if (method !== "HEAD") assert.match(r.body, /^\{"error":"/);
  }
  assert.deepEqual(b.seen, []);
});

test("without a usable model key the broker says so and sends nothing", async (t) => {
  const none = await broker(t, { credentials: '{"github":null,"model":null}' });
  assert.deepEqual(await none.ask("POST", "/model/v1/messages", {}, "{}").then((r) => [r.status, r.body]), [503, '{"error":"this instance was given no model key"}\n']);
  const locked = await broker(t, { locked: true });
  assert.deepEqual(await locked.ask("POST", "/model/v1/messages", {}, "{}").then((r) => [r.status, r.body]), [503, '{"error":"locked","locked":["model"]}\n']);
  const past = await broker(t, { credentials: JSON.stringify({ github: null, model: { value: KEY, expires_at: "2020-01-01T00:00:00Z" } }) });
  assert.equal((await past.ask("POST", "/model/v1/messages", {}, "{}")).status, 503);
  assert.deepEqual([...none.seen, ...locked.seen, ...past.seen], []);
});

test("a GitHub token that expired stops GitHub's requests and not the model's", async (t) => {
  const b = await broker(t, { credentials: JSON.stringify({ github: { value: TOKEN, expires_at: "2020-01-01T00:00:00Z" }, model: { value: KEY } }) });
  assert.equal((await b.ask("POST", "/model/v1/messages", {}, "{}")).status, 200);
  assert.deepEqual(await b.ask("GET", "/repos/example/sample", API).then((r) => [r.status, r.body]), [503, '{"error":"locked","locked":["github"]}\n']);
  assert.equal((await b.ask("GET", "/github/example/sample/info/refs?service=git-upload-pack")).status, 503);
  assert.equal(b.seen.length, 1);
});

test("nothing is sent on while the event log can't be written", async (t) => {
  const b = await broker(t);
  b.log.full = true;
  await b.keeper.log.write([{ type: "lifecycle", action: "start", status: "ok" }]).catch(() => {});
  for (const [method, path, headers] of [["POST", "/model/v1/messages", {}], ["GET", "/repos/example/sample", API]] as const) {
    assert.deepEqual(await b.ask(method, path, headers).then((r) => [r.status, r.body]), [503, '{"error":"the event log can\'t be written"}\n']);
  }
  assert.deepEqual(b.seen, []);
});

test("Git fetches the project's repository through the broker, with the owner's token", async (t) => {
  const b = await broker(t);
  const refs = await b.ask("GET", "/github/Example/Sample.git/info/refs?service=git-upload-pack", { authorization: "Basic placeholder", "git-protocol": "version=2" });
  const pack = await b.ask("POST", "/github/example/sample/git-upload-pack", { "content-type": "application/x-git-upload-pack-request" }, "0000");
  assert.deepEqual([refs.status, pack.status], [200, 200]);
  assert.deepEqual(b.seen.map((s) => [s.method, s.url, s.body]), [["GET", "/example/sample/info/refs?service=git-upload-pack", ""], ["POST", "/example/sample/git-upload-pack", "0000"]]);
  for (const sent of b.seen) assert.equal(sent.headers.authorization, `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  assert.equal(b.seen[0]?.headers["git-protocol"], "version=2");
});

test("Git is refused another repository, a push, and any other path", async (t) => {
  const b = await broker(t);
  for (const [method, path] of [
    ["GET", "/github/example/other/info/refs?service=git-upload-pack"], ["GET", "/github/other/sample/info/refs?service=git-upload-pack"],
    ["GET", "/github/example/sample/info/refs?service=git-receive-pack"], ["POST", "/github/example/sample/git-receive-pack"],
    ["GET", "/github/example/sample/info/refs"], ["GET", "/github/example/sample/info/refs?service=git-upload-pack&x=1"],
    ["GET", "/github/example/sample/../other/info/refs?service=git-upload-pack"], ["GET", "/github/example/sample/%2e%2e/other/info/refs?service=git-upload-pack"],
    ["GET", "/github/example/sample%2Fx/info/refs?service=git-upload-pack"], ["GET", "/github/example//sample/info/refs?service=git-upload-pack"],
    ["GET", "/github/example/sample.git.git/info/refs?service=git-upload-pack"], ["POST", "/github/example/sample/info/refs?service=git-upload-pack"], ["POST", "/github/example/sample/git-upload-pack?x=1"],
    ["GET", "/github/example/sample/git-upload-pack"], ["GET", "/github/example/sample/HEAD"], ["GET", "/github/example/sample/objects/info/packs"],
    ["GET", "/github/example/sample"], ["GET", "/github/example/sample/archive/main.zip"],
  ] as const) {
    const r = await b.ask(method, path, {}, method === "POST" ? "0000" : undefined);
    assert.equal(r.status, 403, `${method} ${path}`);
  }
  assert.match((await b.ask("POST", "/github/example/sample/git-receive-pack", {}, "0000")).body, /pushing isn't offered yet/);
  assert.deepEqual(b.seen, []);
});

test("gh reads the project's repository through the broker, and nothing else of GitHub's", async (t) => {
  const b = await broker(t);
  const ok = await b.ask("GET", "/repos/Example/Sample/pulls?state=open&per_page=5", { ...API, authorization: `token ${PLACEHOLDER}`, accept: "application/vnd.github+json" });
  assert.equal(ok.status, 200);
  assert.equal((await b.ask("HEAD", "/repos/example/sample", { host: "API.GitHub.com:80" })).status, 200);
  assert.deepEqual(b.seen.map((s) => [s.method, s.url, s.headers.authorization]), [["GET", "/repos/example/sample/pulls?state=open&per_page=5", `Bearer ${TOKEN}`], ["HEAD", "/repos/example/sample", `Bearer ${TOKEN}`]]);
  assert.equal(b.seen[0]?.headers.accept, "application/vnd.github+json");
  b.seen.length = 0;
  for (const [method, path] of [
    ["GET", "/repos/example/other"], ["GET", "/repos/other/sample/pulls"], ["GET", "/user"], ["GET", "/"], ["GET", "/repos/example"], ["GET", "/repos/example/sample-2"],
    ["POST", "/repos/example/sample/pulls"], ["PATCH", "/repos/example/sample"], ["DELETE", "/repos/example/sample"], ["PUT", "/repos/example/sample/pulls/1/merge"],
    ["GET", "/repos/example/sample/../other"], ["GET", "/repos/example/sample/..%2f..%2fuser"], ["GET", "/repos/example/sample/%2E%2E/other"], ["GET", "/repos/example/sample//pulls"],
    ["GET", "/repos/example/sample\\..\\other"], ["GET", "/repositories/1"], ["GET", "/user/installations"], ["GET", "/search/code?q=repo:example/sample"],
  ] as const) {
    assert.equal((await b.ask(method, path, API, method === "GET" ? undefined : "{}")).status, 403, `${method} ${path}`);
  }
  const graphql = await b.ask("POST", "/graphql", API, "{}");
  assert.deepEqual([graphql.status, /gh api/.test(graphql.body)], [403, true]);
  // The same paths under another name are no route at all.
  assert.equal((await b.ask("GET", "/repos/example/sample", { host: "api.github.com.example" })).status, 404);
  assert.equal((await b.ask("GET", "/repos/example/sample")).status, 404);
  assert.deepEqual(b.seen, []);
});

test("a list's next page is asked for under the project's own name, which GitHub gives by the repository's number", async (t) => {
  const link = '<https://api.github.com/repositories/1296269/pulls?per_page=2&page=2>; rel="next", <https://api.github.com/repositories/1296269/pulls?per_page=2&page=9>; rel="last"';
  const b = await broker(t, { answer: { headers: { link } } });
  const first = await b.ask("GET", "/repos/Example/Sample/pulls?per_page=2", API);
  assert.equal(first.headers.link, link.replaceAll("/repositories/1296269/", "/repos/example/sample/"));
  // As gh follows it.
  const next = new URL(/<([^>]+)>; rel="next"/.exec(String(first.headers.link))?.[1] ?? "");
  assert.equal((await b.ask("GET", `${next.pathname}${next.search}`, { host: next.host })).status, 200);
  assert.equal(b.seen.at(-1)?.url, "/repos/example/sample/pulls?per_page=2&page=2");
  // Any other address in one is passed back as it came, and the model's answers aren't read.
  for (const other of ['<https://api.github.com/repositories/12x/pulls>; rel="next"', '<https://example.com/repositories/1/pulls>; rel="next"', '<https://api.github.com/user/repositories/1/x>; rel="next"']) {
    const o = await broker(t, { answer: { headers: { link: other } } });
    assert.equal((await o.ask("GET", "/repos/example/sample/pulls", API)).headers.link, other);
  }
  assert.equal((await b.ask("POST", "/model/v1/messages", {}, "{}")).headers.link, link);
});

test("with no GitHub token, a request for the project's repository goes on with none", async (t) => {
  const b = await broker(t, { credentials: JSON.stringify({ github: null, model: null }) });
  assert.equal((await b.ask("GET", "/github/example/sample/info/refs?service=git-upload-pack", { authorization: "Basic placeholder" })).status, 200);
  assert.equal((await b.ask("GET", "/repos/example/sample", { ...API, authorization: "token placeholder" })).status, 200);
  assert.deepEqual(b.seen.map((s) => s.headers.authorization), [undefined, undefined]);
  assert.equal((await b.ask("GET", "/repos/example/other", API)).status, 403);
});

test("a project that isn't on GitHub has no GitHub requests", async (t) => {
  const b = await broker(t, { config: { repo: undefined } });
  for (const [path, headers] of [["/repos/example/sample", API], ["/github/example/sample/info/refs?service=git-upload-pack", {}]] as const) {
    assert.deepEqual(await b.ask("GET", path, headers).then((r) => r.status), 403);
  }
  assert.deepEqual(b.seen, []);
});

test("a service that can't be reached is said to be, without the credential", async (t) => {
  const b = await broker(t, { config: { model: "http://127.0.0.1:1", githubApi: "http://127.0.0.1:1" } });
  for (const r of [await b.ask("POST", "/model/v1/messages", {}, "{}"), await b.ask("GET", "/repos/example/sample", API)]) {
    assert.equal(r.status, 502);
    assert.match(r.body, /^\{"error":"(the model|GitHub) couldn't be reached"\}\n$/);
  }
});

test("a request whose sender goes away is ended at the service too, which would go on billing for it", async (t) => {
  let arrived = () => {};
  const asked = new Promise<void>((resolve) => (arrived = resolve));
  let ended = () => {};
  const gone = new Promise<string>((resolve) => (ended = () => resolve("ended")));
  // A model that thinks and never answers.
  const origin = await listen(t, createServer((req, res) => {
    req.resume().on("end", arrived);
    res.on("close", ended);
  }));
  const b = await broker(t, { config: { model: origin } });
  const req = request(`${b.origin}/model/v1/messages`, { method: "POST" });
  req.on("error", () => {});
  req.end("{}");
  await asked;
  req.destroy();
  assert.equal(await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000, "still going").unref())]), "ended");
});

test("an answer the service cuts off is cut off for the instance, and not left open or taken for whole", async (t) => {
  const origin = await listen(t, createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("part", () => res.destroy());
  }));
  const b = await broker(t, { config: { model: origin } });
  const how = await new Promise<string>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error("the answer was left open")), 5000);
    const done = (what: string) => (clearTimeout(late), resolve(what));
    const req = request(`${b.origin}/model/v1/messages`, { method: "POST" }, (res) => {
      res.resume().on("end", () => done("whole")).on("error", () => done("cut off"));
    });
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(how, "cut off");
});

test("a service that says nothing for too long is given up", { timeout: 10_000 }, async (t) => {
  const origin = await listen(t, createServer(() => {}));
  const { keeper } = newKeeper(BOTH);
  const b = await listen(t, createServer(brokerHandler(keeper, { repo: undefined, model: origin, github: undefined, githubApi: undefined }, 100)));
  const r = await fetch(`${b}/model/v1/messages`, { method: "POST", body: "{}" });
  assert.deepEqual([r.status, await r.text()], [502, '{"error":"the model couldn\'t be reached"}\n']);
});

test("a model request may be far larger than a fetch, and has two minutes to arrive", async (t) => {
  const b = await broker(t);
  assert.equal((await b.ask("POST", "/model/v1/messages", {}, "x".repeat(33 * 1024 * 1024))).status, 200);
  assert.equal(b.seen[0]?.body.length, 33 * 1024 * 1024);
  assert.equal(brokerServer(b.keeper, readConfig({})).requestTimeout, 120_000);
});

test("a request larger than the broker passes on is refused", async (t) => {
  const b = await broker(t);
  const r = await b.ask("POST", "/github/example/sample/git-upload-pack", {}, "x".repeat(9 * 1024 * 1024));
  assert.equal(r.status, 413);
  // One that doesn't say how long it is, is stopped where it passes the limit.
  const unsaid = await b.ask("POST", "/github/example/sample/git-upload-pack", { "transfer-encoding": "chunked" }, "x".repeat(9 * 1024 * 1024));
  assert.equal(unsaid.status, 413);
  assert.deepEqual(b.seen.map((s) => s.body.length), []);
  // In many pieces, as Git sends it: the refusal still arrives, and isn't cut off by the
  // pieces that follow the one that passed the limit.
  const pieces = await new Promise<number>((resolve, reject) => {
    const req = request(`${b.origin}/github/example/sample/git-upload-pack`, { method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
      res.resume().on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    for (let i = 0; i < 9 * 1024; i++) req.write("x".repeat(1024));
    req.end();
  });
  assert.equal(pieces, 413);
  assert.deepEqual(b.seen, []);
});

test("a request that only reads carries no body on, so nothing rides behind it to GitHub", async (t) => {
  const b = await broker(t);
  const hidden = "POST /gists HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 0\r\n\r\n";
  for (const [path, headers] of [["/repos/example/sample", API], ["/github/example/sample/info/refs?service=git-upload-pack", {}]] as const) {
    for (const how of [{ "transfer-encoding": "chunked" }, { "content-length": String(hidden.length) }]) {
      const r = await b.ask("GET", path, { ...headers, ...how }, hidden);
      assert.deepEqual([r.status, r.body], [400, '{"error":"a request that only reads has no body"}\n'], `${path} ${JSON.stringify(how)}`);
    }
  }
  assert.equal(b.seen.length, 0);
  // One with no body, or a length of nothing, goes on as before.
  assert.equal((await b.ask("GET", "/repos/example/sample", { ...API, "content-length": "0" })).status, 200);
  assert.deepEqual(b.seen.map((s) => [s.method, s.body]), [["GET", ""]]);
});

test("which requests are whose is decided on the path as it was sent", () => {
  const config: BrokerConfig = { repo: { owner: "example", name: "sample" }, model: "https://model.example/base", github: "https://github.com", githubApi: "https://api.github.com" };
  const to = (method: string, url: string, host?: string) => {
    const r = route(method, host, url, config);
    return "to" in r ? `${r.credential} ${r.to}` : r.status;
  };
  assert.equal(to("POST", "/model/v1/messages?beta=true"), "model https://model.example/base/v1/messages?beta=true");
  assert.equal(to("GET", "/github/example/sample.git/info/refs?service=git-upload-pack"), "github https://github.com/example/sample/info/refs?service=git-upload-pack");
  assert.equal(to("GET", "/repos/example/sample/actions/runs", "api.github.com"), "github https://api.github.com/repos/example/sample/actions/runs");
  // Not a path: a proxy's form of request, and one with a control character.
  for (const url of ["http://api.github.com/repos/example/sample", "*", "", "/repos/example/sample/\u0000", "/repos/example/sample/%00", "/repos/example/sample/%zz"]) {
    assert.equal(to("GET", url, "api.github.com"), 403, url);
  }
});

test("the keeper reads what it brokers from its environment, and a part it can't read is left out", () => {
  assert.deepEqual(parseRepo("https://github.com/Example/sample.git"), { owner: "Example", name: "sample" });
  assert.deepEqual(parseRepo("https://GitHub.com/example/sample/"), { owner: "example", name: "sample" });
  // A managed user's account, and a name GitHub gives no one.
  assert.deepEqual(parseRepo("https://github.com/mona_acme/sample"), { owner: "mona_acme", name: "sample" });
  assert.equal(parseRepo("https://github.com/_mona/sample"), undefined);
  for (const other of ["https://gitlab.com/example/sample", "https://github.com/example", "https://github.com/example/sample/x", "http://github.com/example/sample", "https://github.com.example/a/b", "https://github.com/example/..", "https://github.com/-x/sample", ""]) {
    assert.equal(parseRepo(other), undefined, other);
  }
  const env = { KEELSON_REPO: "https://github.com/example/sample", KEELSON_MODEL: "https://api.anthropic.com", KEELSON_GITHUB: "https://github.com", KEELSON_GITHUB_API: "https://api.github.com/" };
  assert.deepEqual(readConfig(env), { repo: { owner: "example", name: "sample" }, model: "https://api.anthropic.com", github: "https://github.com", githubApi: "https://api.github.com" });
  for (const bad of ["", "default", "ftp://x", "https://user:pw@model.example", "https://model.example/?key=1", "https://model.example/#x", "not a url", "http://model.example", "http://127.0.0.1.model.example", "http://model.example/127.0.0.1",
    // What a reader of the address and the request's sender would take differently: a look-alike letter, an escape, a character that isn't printed.
    "https://api.anthropi\u0441.com", "https://api.anthropic.com%2eevil.example", "https://model.example\u0001", "https://model.example/a\\b", "https://model.example/\u00e9"]) {
    assert.equal(readConfig({ ...env, KEELSON_MODEL: bad }).model, undefined, bad);
  }
  // Nor one that has no host, a port there isn't, or a number a machine reads as another address.
  for (const bad of ["https:///model.example", "https://:443", "https://a:b:c", "https://model.example:99999", "https://2130706433", "https://127.1", "https://0x7f.0.0.1", "http://127.0.0.1:99999"]) assert.equal(readConfig({ ...env, KEELSON_MODEL: bad }).model, undefined, bad);
  for (const good of ["https://Model.example:443/v1", "https://10.0.0.5:8443"]) assert.equal(readConfig({ ...env, KEELSON_MODEL: good }).model, good);
  // A credential crosses no network in the clear: plain HTTP is for the keeper's own address.
  for (const own of ["http://127.0.0.1:9100", "http://localhost/v", "http://[::1]:9100"]) assert.equal(readConfig({ ...env, KEELSON_GITHUB: own }).github, own, own);
  assert.equal(readConfig({ ...env, KEELSON_GITHUB_API: "http://api.github.com" }).githubApi, undefined);
  assert.deepEqual(readConfig({}), { repo: undefined, model: undefined, github: undefined, githubApi: undefined });
});

test("a keeper that wasn't told where a service is refuses its requests", async (t) => {
  const b = await broker(t, { config: { model: undefined, github: undefined, githubApi: undefined } });
  assert.deepEqual(await b.ask("POST", "/model/v1/messages", {}, "{}").then((r) => [r.status, r.body]), [503, '{"error":"this keeper wasn\'t told where the model is"}\n']);
  assert.equal((await b.ask("GET", "/repos/example/sample", API)).status, 503);
  assert.equal((await b.ask("GET", "/github/example/sample/info/refs?service=git-upload-pack")).status, 503);
  // Nor does an address that can't be made into one stop the keeper: the request is refused.
  const odd = await broker(t, { config: { model: "https://model.example\u0001" } });
  assert.deepEqual(await odd.ask("POST", "/model/v1/messages", {}, "{}").then((r) => [r.status, r.body]), [503, '{"error":"the broker couldn\'t read this request\'s address"}\n']);
  assert.equal(odd.seen.length, 0);
});

test("what an instance is given to reach the broker holds a placeholder and no credential", () => {
  const env = instanceEnv("https://github.com/example/sample.git");
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.http://keeper:8080/github/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GH_CONFIG_DIR: "/opt/keelson/gh",
    GH_TOKEN: PLACEHOLDER,
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_REPO: "example/sample",
  });
  assert.equal(instanceEnv("https://gitlab.com/example/sample")["GH_REPO"], undefined);
});
