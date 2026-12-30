import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { parseEventLine } from "./event-log.ts";
import { EventWriter } from "./event-writer.ts";
import { brokerServer, controlServer, finish, Keeper, parseCredentials, REPORTS_HELD, reportServer } from "./keeper.ts";

const NONE = '{"github":null,"model":null}';
// A broker that could send nothing on if it tried.
const CONFIG = { repo: undefined, model: "http://127.0.0.1:1", github: undefined, githubApi: undefined };

// A keeper whose log is in memory, and is "full" when told so.
function newKeeper() {
  const log = { text: "", full: false };
  const end = {
    tail: async () => Buffer.from(log.text),
    append: async (bytes: Buffer) => {
      if (log.full) throw new Error("no space");
      log.text += String(bytes);
    },
  };
  const keeper = new Keeper(new EventWriter({ instance: "sample-1", owner: "octocat" }, end));
  const events = () => log.text.split("\n").filter(Boolean).map((line) => {
    const r = parseEventLine(line);
    assert.ok(r.ok, line);
    return r.event;
  });
  return { keeper, log, events };
}

async function serve(t: TestContext, server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return async (path: string, init?: RequestInit) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, init);
    return { status: r.status, body: (await r.json()) as unknown };
  };
}

test("a keeper starts locked, and an unlocked one locks again when a credential expires", () => {
  const { keeper } = newKeeper();
  assert.deepEqual(keeper.status(), { locked: ["github", "model"] });
  keeper.unlock(NONE);
  assert.deepEqual(keeper.status(), { locked: [] });
  keeper.unlock('{"github":{"value":"t","expires_at":"2026-01-01T08:00:00Z"},"model":{"value":"k"}}');
  assert.deepEqual(keeper.status(Date.parse("2026-01-01T07:59:59Z")), { locked: [] });
  assert.deepEqual(keeper.status(Date.parse("2026-01-01T08:00:00Z")), { locked: ["github"] });
});

test("credentials that aren't a whole set are refused, without repeating what was sent", () => {
  assert.doesNotThrow(() => parseCredentials(NONE));
  for (const bad of [
    "SECRET", '"SECRET"', "[]", "null", "{}", '{"github":null}', '{"model":null}', '{"github":null,"model":null,"SECRET":null}',
    '{"github":"SECRET","model":null}', '{"github":{"value":""},"model":null}', '{"github":{},"model":null}',
    '{"github":{"value":"SECRET","expires_at":"soon"},"model":null}', '{"github":{"value":"SECRET","expires_at":5},"model":null}',
  ]) {
    assert.throws(() => parseCredentials(bad), (e: Error) => /^the credentials handed over aren't usable: /.test(e.message) && !e.message.includes("SECRET"), bad);
  }
});

test("the broker refuses a request it doesn't know, and says when one it knows is refused because the keeper is locked", async (t) => {
  const { keeper } = newKeeper();
  const get = await serve(t, brokerServer(keeper, CONFIG));
  for (const init of [{}, { method: "POST", body: "x" }]) {
    assert.deepEqual(await get("/anything", init), { status: 404, body: { error: "the broker has no such request" } });
  }
  assert.deepEqual(await get("/model/v1/messages", { method: "POST", body: "{}" }), { status: 503, body: { error: "locked", locked: ["model"] } });
  // What the CLI uses isn't offered to the agent's container.
  assert.equal((await get("/unlock", { method: "POST", body: NONE })).status, 404);
  assert.deepEqual(keeper.status().locked, ["github", "model"]);
  keeper.unlock(NONE);
  assert.deepEqual(await get("/model/v1/messages", { method: "POST", body: "{}" }), { status: 503, body: { error: "this instance was given no model key" } });
});

test("the control server unlocks a keeper, refuses bad credentials, and keeps the ones it had", async (t) => {
  const { keeper } = newKeeper();
  const ask = await serve(t, controlServer(keeper));
  const post = (body: string) => ask("/unlock", { method: "POST", body });
  assert.deepEqual(await ask("/status"), { status: 200, body: { locked: ["github", "model"] } });
  assert.equal((await post("nonsense")).status, 400);
  assert.deepEqual(keeper.status().locked, ["github", "model"]);
  assert.deepEqual(await post(NONE), { status: 200, body: { locked: [] } });
  // Refused by the parser this time, with a keeper that holds some.
  assert.equal((await post("nonsense")).status, 400);
  assert.deepEqual(await ask("/status"), { status: 200, body: { locked: [] } });
  // Whole and valid, and too large: only the limit refuses it.
  assert.equal((await post(NONE + " ".repeat(70_000))).status, 400);
  assert.deepEqual(await ask("/status"), { status: 200, body: { locked: [] } });
  assert.equal((await ask("/unlock")).status, 404);
  assert.equal((await ask("/")).status, 404);
});

const report = (...events: Record<string, string>[]) => JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: events.map((e) => ({ attributes: Object.entries(e).map(([key, stringValue]) => ({ key, value: { stringValue } })) })) }] }] });
const BASH = { "event.name": "tool_result", tool_name: "Bash", success: "true", tool_parameters: '{"full_command":"echo the-model-key"}' };

test("what Claude Code reports is logged with the keeper's own credentials taken out, and nothing else is offered there", async (t) => {
  const { keeper, events, log } = newKeeper();
  keeper.unlock('{"github":null,"model":{"value":"the-model-key"}}');
  const ask = await serve(t, reportServer(keeper));
  assert.deepEqual(await ask("/v1/logs", { method: "POST", body: report(BASH, { "event.name": "user_prompt", prompt: "x" }) }), { status: 200, body: {} });
  assert.deepEqual(events().map((e) => [e.type, "input" in e ? e.input : undefined]), [["tool_call", { command: "echo [REDACTED:credential]" }]]);
  // A report of nothing that is logged adds nothing, and one that can't be read says so.
  assert.equal((await ask("/v1/logs", { method: "POST", body: report({ "event.name": "user_prompt" }) })).status, 200);
  assert.equal((await ask("/v1/logs", { method: "POST", body: "nonsense" })).status, 200);
  assert.equal((await ask("/v1/logs", { method: "POST", body: " ".repeat(9 * 1024 * 1024) })).status, 200);
  assert.deepEqual(events().map((e) => e.type), ["tool_call", "log_error", "log_error"]);
  // The CLI's requests aren't answered here.
  const before = log.text;
  for (const [path, init] of [["/v1/logs", {}], ["/log", { method: "POST", body: "{}" }], ["/unlock", { method: "POST", body: NONE }], ["/status", {}]] as const) assert.equal((await ask(path, init)).status, 404, path);
  assert.equal(log.text, before);
});

test("a log that can't be written is refused once, shown in the status, closes the broker, and is tried again", async (t) => {
  const { keeper, events, log } = newKeeper();
  keeper.unlock(NONE);
  const [reports, control, broker] = [await serve(t, reportServer(keeper)), await serve(t, controlServer(keeper)), await serve(t, brokerServer(keeper, CONFIG))];
  log.full = true;
  // Claude Code sends again what is answered with 503, and not what is with 500.
  assert.equal((await reports("/v1/logs", { method: "POST", body: report(BASH) })).status, 500);
  assert.equal((await control("/log", { method: "POST", body: '{"type":"lifecycle","action":"start","status":"ok"}' })).status, 400);
  assert.deepEqual(await control("/status"), { status: 200, body: { locked: [], unlogged: "no space" } });
  assert.deepEqual(await broker("/x"), { status: 503, body: { error: "the event log can't be written" } });
  log.full = false;
  assert.deepEqual(await control("/status"), { status: 200, body: { locked: [] } });
  assert.equal((await broker("/x")).status, 404);
  assert.deepEqual(events().map((e) => (e.type === "log_error" ? e.original_type : e.type)), ["tool_call", "lifecycle"]);
  assert.equal((await control("/log", { method: "POST", body: '{"type":"lifecycle","action":"start","status":"ok"}' })).status, 200);
  assert.equal((await control("/log", { method: "POST", body: "{" })).status, 400);
  assert.equal(events().at(-1)?.type, "lifecycle");
});

test("requests that are never finished make the keeper hold only so much, and later ones are still read", async (t) => {
  const { keeper, events } = newKeeper();
  const server = reportServer(keeper);
  assert.ok(server.maxConnections > 0 && server.maxConnections <= 100);
  assert.ok(server.requestTimeout > 0 && server.requestTimeout <= 30_000);
  const ask = await serve(t, server);
  const { port } = server.address() as AddressInfo;
  const part = 4 * 1024 * 1024 - 1024;
  const open = await Promise.all(Array.from({ length: 3 }, async () => {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    socket.write(`POST /v1/logs HTTP/1.1\r\nHost: x\r\nContent-Length: ${part + 1}\r\n\r\n`);
    await new Promise((resolve) => socket.write(Buffer.alloc(part, " "), resolve));
    return socket;
  }));
  // What was sent has to have been read: until then one more of this size still fits.
  const large = report(BASH) + " ".repeat(REPORTS_HELD - 3 * part);
  for (let tries = 0; events().at(-1)?.type !== "log_error"; tries++) {
    assert.ok(tries < 20, "nothing was refused");
    assert.equal((await ask("/v1/logs", { method: "POST", body: large })).status, 200);
  }
  for (const socket of open) socket.destroy();
  // What they held is free again.
  for (let tries = 0; events().at(-1)?.type !== "tool_call"; tries++) {
    assert.ok(tries < 100, "nothing is read any more");
    await ask("/v1/logs", { method: "POST", body: large });
  }
});

test("a status says the log can't be written before anything is lost", async (t) => {
  const { keeper } = newKeeper();
  keeper.unlock(NONE);
  keeper.log.check = async () => {
    keeper.log.problem = "no room";
    throw new Error("no room");
  };
  const control = await serve(t, controlServer(keeper));
  assert.deepEqual(await control("/status"), { status: 200, body: { locked: [], unlogged: "no room" } });
});

test("a keeper that is stopped writes what it was given, takes nothing new, and marks what it had no time for", async (t) => {
  const { keeper, events } = newKeeper();
  const server = reportServer(keeper);
  const ask = await serve(t, server);
  const sent = ask("/v1/logs", { method: "POST", body: report(...Array.from({ length: 300 }, () => BASH)) });
  await new Promise((resolve) => server.once("request", resolve));
  await finish(keeper, [server]);
  assert.equal(events().length, 300);
  assert.equal((await sent).status, 200);
  await assert.rejects(ask("/v1/logs", { method: "POST", body: report(BASH) }));

  for (const [slow, marked] of [[true, [true]], [false, []]] as const) {
    const marks: boolean[] = [];
    const writer = new EventWriter({ instance: "sample-1", owner: "octocat" }, {
      tail: async () => Buffer.alloc(0),
      append: () => (slow ? new Promise(() => {}) : Promise.resolve()),
      setMissing: async (missing) => void marks.push(missing),
    });
    void writer.write([{ type: "lifecycle", action: "start", status: "ok" }]);
    await finish(new Keeper(writer), [], 50);
    assert.deepEqual(marks, marked);
  }
});
