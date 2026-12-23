import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brokerServer, controlServer, Keeper, parseCredentials } from "./keeper.ts";

const NONE = '{"github":null,"model":null}';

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
  const keeper = new Keeper();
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

test("the broker refuses every request, and says when it's because the keeper is locked", async (t) => {
  const keeper = new Keeper();
  const get = await serve(t, brokerServer(keeper));
  for (const init of [{}, { method: "POST", body: "x" }]) {
    assert.deepEqual(await get("/anything", init), { status: 503, body: { error: "locked", locked: ["github", "model"] } });
  }
  // What the CLI uses isn't offered to the agent's container.
  assert.equal((await get("/unlock", { method: "POST", body: NONE })).status, 503);
  assert.deepEqual(keeper.status().locked, ["github", "model"]);
  keeper.unlock(NONE);
  assert.equal((await get("/anything")).status, 501);
});

test("the control server unlocks a keeper, refuses bad credentials, and keeps the ones it had", async (t) => {
  const keeper = new Keeper();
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
