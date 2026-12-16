import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

// Starts the app on a free port, runs `fn` with its base URL, and stops it.
async function withApp(fn) {
  const server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function post(url, body) {
  return fetch(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
}

test("GET /health answers ok", () =>
  withApp(async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  }));

test("a posted to-do is created and then listed", () =>
  withApp(async (base) => {
    const created = await post(`${base}/todos`, { title: "buy rope" });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { id: 1, title: "buy rope", done: false });
    const listed = await fetch(`${base}/todos`);
    assert.deepEqual(await listed.json(), [{ id: 1, title: "buy rope", done: false }]);
  }));

test("a bad title or a body that isn't JSON gets a 400 with the reason", () =>
  withApp(async (base) => {
    const empty = await post(`${base}/todos`, { title: " " });
    assert.equal(empty.status, 400);
    assert.deepEqual(await empty.json(), { error: "title must not be empty" });
    const notJson = await post(`${base}/todos`, "{");
    assert.equal(notJson.status, 400);
    assert.deepEqual(await notJson.json(), { error: "request body must be JSON" });
    const noObject = await post(`${base}/todos`, "null");
    assert.equal(noObject.status, 400);
    const tooLarge = await post(`${base}/todos`, { title: "x".repeat(20_000) });
    assert.equal(tooLarge.status, 400);
    assert.deepEqual(await (await fetch(`${base}/todos`)).json(), []);
  }));

test("POST /todos/<id>/done completes a to-do, and 404s for one that isn't there", () =>
  withApp(async (base) => {
    await post(`${base}/todos`, { title: "buy rope" });
    const done = await post(`${base}/todos/1/done`, {});
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { id: 1, title: "buy rope", done: true });
    assert.equal((await post(`${base}/todos/2/done`, {})).status, 404);
    assert.equal((await post(`${base}/todos/0/done`, {})).status, 404);
  }));

test("an unknown path or method gets a 404", () =>
  withApp(async (base) => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/todos`, { method: "DELETE" })).status, 404);
  }));
