import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { localStore, localStorePath, validKey } from "./state-store.ts";
import { Failure } from "./tools.ts";

let dir = "";
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "keelson-store-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

test("an object is read back as it was written, replaced whole, and deleted", async () => {
  const store = localStore(join(dir, "keelson"));
  const bytes = Buffer.from([0, 255, 10, 128]);
  await store.put("1/p/sessions/i/a.jsonl", bytes);
  assert.deepEqual(await store.get("1/p/sessions/i/a.jsonl"), bytes);
  await store.put("1/p/sessions/i/a.jsonl", Buffer.from("x"));
  assert.equal(String(await store.get("1/p/sessions/i/a.jsonl")), "x");
  // Nothing half written is left beside it, by this command or by one that was killed
  // (no process has the second number). One still running keeps its own.
  const beside = (name: string) => writeFileSync(join(dir, "keelson/1/p/sessions/i", name), "");
  for (const name of ["a.jsonl~999999999", `a.jsonl~${process.ppid}`, "b~999999999"]) beside(name);
  await store.put("1/p/sessions/i/a.jsonl", Buffer.from("x"));
  assert.deepEqual(readdirSync(join(dir, "keelson/1/p/sessions/i")).sort(), ["a.jsonl", `a.jsonl~${process.ppid}`, "b~999999999"]);
  for (const name of [`a.jsonl~${process.ppid}`, "b~999999999"]) rmSync(join(dir, "keelson/1/p/sessions/i", name));
  assert.deepEqual(readdirSync(join(dir, "keelson/1/p/sessions/i")), ["a.jsonl"]);
  await store.delete("1/p/sessions/i/a.jsonl");
  await store.delete("1/p/sessions/i/a.jsonl");
  assert.equal(await store.get("1/p/sessions/i/a.jsonl"), undefined);
});

test("an event log grows at its end, and only that instance's directory is handed to its keeper", async () => {
  const store = localStore(join(dir, "keelson"));
  await store.append("1/p/events/i/log.jsonl", Buffer.from("a\n"));
  await store.append("1/p/events/i/log.jsonl", Buffer.from("b\n"));
  assert.equal(String(await store.get("1/p/events/i/log.jsonl")), "a\nb\n");
  assert.equal(mode(join(dir, "keelson/1/p/events/i/log.jsonl")), "600");
  // Made when it isn't there yet, with the user who can write in it.
  const mount = await store.mount("1/p/events/new/");
  assert.equal(mount.source, join(dir, "keelson/1/p/events/new"));
  assert.equal(mode(mount.source), "700");
  const { uid, gid } = statSync(mount.source);
  if (process.getuid?.() !== 0) assert.equal(mount.user, `${process.getuid?.()}:${process.getgid?.()}`);
  else assert.deepEqual([mount.user, uid, gid], ["1000:1000", 1000, 1000]);
  await assert.rejects(store.mount("1/p/events/new"), /ends in/);
  await assert.rejects(store.mount("1/../../"), Failure);
  await assert.rejects(store.append("../x", Buffer.from("")), Failure);
});

test("only the owner's account can open the store, even one made earlier with another mode", async () => {
  const root = join(dir, "keelson");
  mkdirSync(root);
  chmodSync(root, 0o755);
  await localStore(root).put("1/p/sessions/i/a", Buffer.from("x"));
  assert.deepEqual([mode(root), mode(join(root, "1/p/sessions/i")), mode(join(root, "1/p/sessions/i/a"))], ["700", "700", "600"]);
});

test("a listing holds what is under the prefix and nothing beside it", async () => {
  const store = localStore(dir);
  for (const key of ["12/p/sessions/i/b", "12/p/sessions/i/d/a", "12/p/sessions/i2/a", "123/p/sessions/i/a"]) await store.put(key, Buffer.from(""));
  writeFileSync(join(dir, "12/p/sessions/i/b~99"), "left by a killed command");
  assert.deepEqual(await store.list("12/p/sessions/i/"), ["12/p/sessions/i/b", "12/p/sessions/i/d/a"]);
  assert.equal((await store.list("12/")).length, 3);
  assert.deepEqual(await store.list("9/"), []);
  await store.delete("12/p/sessions/i/");
  assert.deepEqual(readdirSync(join(dir, "12/p/sessions")), ["i2"]);
  await assert.rejects(store.list("12"), /ends in "\/"/);
});

test("a key can't lead out of the store or hold anything but plain names", async () => {
  assert.ok(validKey("1/p/sessions/i/.hidden..name_-9"));
  const store = localStore(join(dir, "store"));
  for (const key of ["", "/a", "a/", "a//b", "../a", "a/../../b", "a/.", "a/...", "a b", "a\nb", "a\\b", "a~1", "é", "a/".repeat(500) + "a", "x".repeat(201)]) {
    assert.ok(!validKey(key), key);
    await assert.rejects(store.put(key, Buffer.from("")), Failure, key);
    await assert.rejects(store.get(key), Failure);
    // One "/" at the end is how a prefix is written.
    if (key !== "a/") await assert.rejects(store.delete(key), Failure);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test("a store that can't be written or read says where it is", async () => {
  writeFileSync(join(dir, "file"), "");
  const store = localStore(join(dir, "file"));
  await assert.rejects(store.put("1/a", Buffer.from("")), (e: unknown) => e instanceof Failure && e.message.includes(join(dir, "file")));
  await assert.rejects(store.get("1/a"), Failure);
});

test("the store is in the state directory the environment names, or the usual one", () => {
  assert.equal(localStorePath({ XDG_STATE_HOME: "/s" }), "/s/keelson");
  for (const env of [{}, { XDG_STATE_HOME: "" }, { XDG_STATE_HOME: "relative" }]) assert.equal(localStorePath(env), join(homedir(), ".local/state/keelson"));
});
