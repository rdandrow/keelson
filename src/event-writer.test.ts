import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEventLine } from "./event-log.ts";
import { EventWriter, logFile, LONGEST_LINE, type LogEnd, type NewEvent } from "./event-writer.ts";

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keelson-events-test-"));
  path = join(dir, "log.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OF = { instance: "sample-1", owner: "octocat" };
const writer = (end: LogEnd = logFile(path)) => new EventWriter(OF, end, () => new Date("2026-01-02T03:04:05.678Z"));
const events = () =>
  readFileSync(path, "utf8").trimEnd().split("\n").map((line) => {
    const r = parseEventLine(line);
    assert.ok(r.ok, `${line}: ${r.ok ? "" : r.errors.join()}`);
    return r.event;
  });
const START: NewEvent = { type: "lifecycle", action: "start", status: "ok" };
const call = (input: Record<string, unknown>): NewEvent => ({ type: "tool_call", tool: "Bash", status: "ok", input });

test("each event is one numbered line in the writer's own words, and a new writer goes on from the last", async () => {
  await writer().write([START, call({ command: "ls" })]);
  const w = writer();
  await Promise.all([w.write([START]), w.write([START]), w.write([])]);
  assert.deepEqual(events().map((e) => e.seq), [0, 1, 2, 3]);
  assert.deepEqual(events()[0], { v: 0, seq: 0, ts: "2026-01-02T03:04:05.678Z", ...OF, type: "lifecycle", action: "start", status: "ok" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // What an event says about these is not taken.
  await w.write([{ ...START, seq: 99, owner: "someone-else", instance: "x", v: 1 } as unknown as NewEvent]);
  assert.equal(events()[4]?.type, "log_error");
});

test("a secret in a tool call isn't in the log, and the line says how many were taken out", async () => {
  const w = writer();
  w.protect(["the-broker-holds-this"]);
  await w.write([call({ command: "curl -H 'x: the-broker-holds-this'", API_KEY: "zzz" }), { ...START, reason: "TOKEN=zzz" }]);
  // One it was given before still counts.
  w.protect(["a-newer-credential"]);
  await w.write([{ type: "tool_call", tool: "the-broker-holds-this", status: "ok", call: "a-newer-credential" }]);
  assert.ok(!/the-broker|a-newer|zzz/.test(readFileSync(path, "utf8")), readFileSync(path, "utf8"));
  assert.deepEqual(events().map((e) => e.redactions), [2, 1, 2]);
});

test("until the writer knows the credentials, a call is logged without its input", async () => {
  const w = writer();
  await w.write([call({ command: "ls" }), START]);
  w.protect([]);
  await w.write([call({ command: "ls" })]);
  assert.deepEqual(events().map((e) => [e.redactions, "input" in e]), [[1, false], [undefined, false], [undefined, true]]);
});

test("an event that is too long loses its input, and one that can't be written leaves a log_error", async () => {
  const w = writer();
  w.protect([]);
  const input = (n: number) => call({ list: Array.from({ length: n }, () => "x".repeat(1000)) });
  await w.write([input(31), input(40)]);
  let deep: unknown = "secret-ish";
  for (let i = 0; i < 100; i++) deep = [deep];
  await w.write([
    call({ deep }),
    { type: "tool_call", tool: "", status: "ok" },
    { type: "usage", model: "m", input_tokens: -1, output_tokens: 0, source: "runtime" },
  ]);
  const [kept, cut, ...errors] = events();
  assert.ok("input" in (kept as object) && !("input" in (cut as object)));
  assert.equal(cut?.redactions, 1);
  assert.deepEqual(errors.map((e) => (e.type === "log_error" ? [e.original_type, e.reason] : e)), [
    ["tool_call", "redaction failed"], ["tool_call", "it didn't match the event log's format"], ["usage", "it didn't match the event log's format"],
  ]);
  assert.ok(readFileSync(path, "utf8").split("\n").every((line) => Buffer.byteLength(line) < LONGEST_LINE));
  assert.deepEqual(events().map((e) => e.seq), [0, 1, 2, 3, 4]);
});

test("a line that a crash cut off is ended and left as it is, and the next follows the last whole one", async () => {
  await writer().write([START, START]);
  appendFileSync(path, '{"v":0,"seq":2,"ts":"20');
  await writer().write([START]);
  const lines = readFileSync(path, "utf8").split("\n");
  assert.equal(lines[2], '{"v":0,"seq":2,"ts":"20');
  const last = parseEventLine(lines[3] as string);
  assert.ok(last.ok && last.event.seq === 2);
  // The very first line, cut off.
  writeFileSync(path, '{"v"');
  await writer().write([START]);
  assert.match(readFileSync(path, "utf8"), /^\{"v"\n\{"v":0,"seq":0,/);
});

test("a log whose end isn't one isn't added to", async () => {
  writeFileSync(path, "something else\n");
  const w = writer();
  await assert.rejects(w.write([START]), /can't be read as one/);
  assert.equal(readFileSync(path, "utf8"), "something else\n");
  assert.match(w.problem ?? "", /can't be read as one/);
});

test("what couldn't be written is said by the next write that works", async () => {
  const file = logFile(path);
  let full = true;
  const w = writer({ tail: file.tail, append: async (bytes) => (full ? Promise.reject(new Error("no space")) : file.append(bytes)) });
  await assert.rejects(w.write([START]), /no space/);
  await assert.rejects(w.write([call({})]), /no space/);
  assert.equal(w.problem, "no space");
  full = false;
  // With nothing new to say, too.
  await w.write([]);
  assert.equal(w.problem, undefined);
  await w.write([START]);
  assert.deepEqual(events().map((e) => [e.seq, e.type, e.type === "log_error" ? e.original_type : ""]), [[0, "log_error", "lifecycle"], [1, "log_error", "tool_call"], [2, "lifecycle", ""]]);
});

test("the end of a long log is found without reading all of it", async () => {
  const w = writer();
  w.protect([]);
  const long = call({ list: Array.from({ length: 31 }, () => "x".repeat(1000)) });
  for (let i = 0; i < 6; i++) await w.write([long]);
  assert.ok((await logFile(path).tail()).length < statSync(path).size);
  await writer().write([START]);
  assert.equal(events().at(-1)?.seq, 6);
});

test("what is lost before a restart is still said to be missing after it, once", async () => {
  const file = logFile(path);
  const full: LogEnd = { ...file, append: async () => Promise.reject(new Error("no space")) };
  await writer().write([START]);
  const w = writer(full);
  await assert.rejects(w.write([START, START]), /no space/);
  const next = writer();
  await next.write([START]);
  await next.write([START]);
  assert.deepEqual(events().map((e) => (e.type === "log_error" ? [e.original_type, e.reason] : e.type)), [
    "lifecycle", ["unknown", "the log couldn't be written, and its writer was restarted before it could say what is missing"], "lifecycle", "lifecycle",
  ]);
});

test("events lost many times over are counted, and their own writer says so without the restart's line", async () => {
  const file = logFile(path);
  let full = true;
  const w = writer({ ...file, append: async (bytes) => (full ? Promise.reject(new Error("no space")) : file.append(bytes)) });
  await assert.rejects(w.write(Array.from({ length: 1500 }, () => START)));
  await assert.rejects(w.write([START]));
  full = false;
  await w.write([]);
  await writer().write([START]);
  assert.deepEqual(events().map((e) => e.reason), ["the log couldn't be written when it happened (1501 times)", undefined]);
});

test("a check finds that there is no room before anything is lost, leaves nothing behind, and clears once there is", async () => {
  const w = writer();
  await w.write([START]);
  await w.check();
  assert.deepEqual(readdirSync(dir).sort(), ["log.jsonl", "log.jsonl.missing"]);
  // A directory in its place stands for a disk that takes no more.
  mkdirSync(`${path}.room`);
  await assert.rejects(w.check());
  assert.ok(w.problem);
  rmSync(`${path}.room`, { recursive: true });
  await w.check();
  assert.equal(w.problem, undefined);
  assert.equal(events().length, 1);
});

test("a check doesn't wait for a long write, and the process gets turns during one", async () => {
  const w = writer();
  w.protect([]);
  let done = false;
  const long = w.write(Array.from({ length: 2000 }, () => call({ command: "ls" }))).then(() => (done = true));
  await w.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  await long;
  assert.equal(events().length, 2000);
});

test("a mark that can't be taken away again doesn't make written events lost", async () => {
  const file = logFile(path);
  let full = true;
  const w = writer({
    ...file,
    append: async (bytes) => (full ? Promise.reject(new Error("no space")) : file.append(bytes)),
    setMissing: async () => Promise.reject(new Error("not permitted")),
  });
  await assert.rejects(w.write([START]), /no space/);
  full = false;
  await w.write([START]);
  await w.write([START]);
  assert.equal(w.problem, undefined);
  assert.deepEqual(events().map((e) => e.type), ["log_error", "lifecycle", "lifecycle"]);
  // And one that was deleted is made again.
  rmSync(`${path}.missing`);
  await file.setMissing?.(true);
  assert.equal(await file.missing?.(), true);
});

test("a writer is settled once everything given to it is written", async () => {
  const w = writer();
  void w.write([START, START, START]);
  // Given while the first is still being written.
  setImmediate(() => void w.write([START]));
  await w.settled();
  assert.equal(events().length, 4);
});
