// Reading what a session prints and saves. The scripts themselves run in an instance, in
// lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Backend, Labels } from "./backend.ts";
import { memoryStore } from "./memory-store.test-helper.ts";
import { parseContext, readOutcome, runLimits, runTask, savedContext, saveContext, saveSessions } from "./session.ts";
import { Failure } from "./tools.ts";

const LABELS: Labels = {
  instance: "sample-1", owner: "someone", ownerId: "7", project: "sample", repo: "r", commit: "c", created: "", version: "", runMaxTurns: "100", runMaxTime: "1h",
};
const LIMITS = { maxTurns: 100, maxSeconds: 3600 };
const reply = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });
const result = (more: object) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "said", permission_denials: [], ...more });

test("a run's end is read from Claude Code's report, or from how it ended without one", () => {
  const ended = { kind: "ended", ok: true, text: "said", refused: [], turns: false };
  assert.deepEqual(readOutcome(reply(0, result({})), 1, LIMITS), ended);
  assert.deepEqual(readOutcome(reply(0, `noise\n${result({})}\n`), 1, LIMITS), ended);
  assert.deepEqual(readOutcome(reply(1, result({ subtype: "error_max_turns", result: undefined })), 1, LIMITS), { ...ended, ok: false, text: "", turns: true });
  // An API error is reported as a success with is_error.
  assert.deepEqual(readOutcome(reply(0, result({ is_error: true })), 1, LIMITS), { ...ended, ok: false });
  assert.deepEqual(readOutcome(reply(1, result({})), 1, LIMITS), { ...ended, ok: false });
  assert.deepEqual(readOutcome(reply(0, result({ permission_denials: [{ tool_name: "Bash" }, { tool_name: "Write" }, { tool_name: "Bash" }] })), 1, LIMITS), { ...ended, refused: ["Bash", "Write"] });
  assert.deepEqual(readOutcome(reply(75), 1, LIMITS), { kind: "busy" });
  assert.deepEqual(readOutcome(reply(76), 1, LIMITS), { kind: "no-conversation" });
  for (const code of [143, 137]) {
    assert.deepEqual(readOutcome(reply(code), 3600, LIMITS), { kind: "time" });
    assert.deepEqual(readOutcome(reply(code), 3599, LIMITS), { kind: "stopped" });
  }
  assert.deepEqual(readOutcome(reply(1, "", "Error: \u001b[2Jno\nmore"), 1, LIMITS), { kind: "failed", why: "Error: \\u001b[2Jno" });
  for (const stdout of ["", "null", "[]", '"x"', "{}"]) assert.equal(readOutcome(reply(2, stdout), 1, LIMITS).kind, "failed", stdout);
});

test("run limits come whole from the labels, or nothing runs", () => {
  assert.deepEqual(runLimits(LABELS), LIMITS);
  assert.deepEqual(runLimits({ ...LABELS, runMaxTurns: "3", runMaxTime: "90s" }), { maxTurns: 3, maxSeconds: 90 });
  assert.equal(runLimits({ ...LABELS, runMaxTime: "5m" }).maxSeconds, 300);
  for (const bad of [{ runMaxTurns: "" }, { runMaxTurns: "0" }, { runMaxTurns: "-1" }, { runMaxTurns: "1 --x" }, { runMaxTime: "" }, { runMaxTime: "0s" }, { runMaxTime: "1d" }, { runMaxTime: "1h;x" }]) {
    assert.throws(() => runLimits({ ...LABELS, ...bad }), Failure, JSON.stringify(bad));
  }
  // The longest a manifest can ask for is more than the timer's number holds.
  assert.equal(runTask(runLimits({ ...LABELS, runMaxTime: "999999h" }), false)[5], String(2 ** 31 - 1));
});

test("the starting context is read in every unit Claude Code prints, and nothing else is guessed at", () => {
  const line = (tokens: string) => `## Context Usage\n\n**Model:** m  \n**Tokens:** ${tokens} / 1m (1%)\n`;
  for (const [text, tokens] of [["13.1k", 13100], ["950", 950], ["1.2m", 1200000], ["20k", 20000]] as const) assert.equal(parseContext(line(text)), tokens);
  for (const text of ["", "Tokens: 5", line("many"), line("1.k"), "x **Tokens:** 5 / 6"]) assert.equal(parseContext(text), undefined, text);
});

test("a recorded context that can't be read is no figure", async () => {
  const objects = new Map<string, Buffer>();
  const store = memoryStore(objects);
  assert.equal(await savedContext(LABELS, store), undefined);
  await saveContext(LABELS, 5, store);
  assert.equal(await savedContext(LABELS, store), 5);
  for (const text of ["", "{}", "null", '{"tokens":"5"}']) {
    objects.set("7/sample/sessions/sample-1/context.json", Buffer.from(text));
    assert.equal(await savedContext(LABELS, store), undefined, text);
  }
});

test("only files with plain names are saved, under this instance's own key", async () => {
  const objects = new Map<string, Buffer>();
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const stdout = [["-workspace/a.jsonl", "one"], ["../../sample-2/history/x", "out"], ["/etc/x", "out"], ["a b", "out"], ["", "out"], ["-workspace/a/sub.jsonl", ""], ["-workspace/z.jsonl", "last"]]
    .map(([name, text]) => `./${name}\n${b64(text as string)}\n`).join("");
  const backend = { exec: async () => reply(0, stdout) } as unknown as Backend;
  await saveSessions(LABELS, backend, memoryStore(objects));
  assert.deepEqual([...objects].map(([k, v]) => [k, String(v)]), [
    ["7/sample/sessions/sample-1/history/-workspace/a.jsonl", "one"],
    ["7/sample/sessions/sample-1/history/-workspace/a/sub.jsonl", ""],
    ["7/sample/sessions/sample-1/history/-workspace/z.jsonl", "last"],
  ]);
});

test("a save adds to the last one, and one that is empty, garbled or too large changes nothing", async () => {
  const P = "7/sample/sessions/sample-1/history/";
  const objects = new Map(["old", "file", "dir/x", "dir2"].map((name) => [P + name, Buffer.from("x")]));
  const store = memoryStore(objects);
  // As a file system does, unlike a Map: one name can't be a file and a directory.
  const { put } = store;
  store.put = async (key, bytes) => {
    for (const other of objects.keys()) assert.ok(!other.startsWith(`${key}/`) && !key.startsWith(`${other}/`), `${key} beside ${other}`);
    return put(key, bytes);
  };
  const save = (r: ReturnType<typeof reply>) => saveSessions(LABELS, { exec: async () => r } as unknown as Backend, store);
  await save(reply(0));
  await assert.rejects(save(reply(0, "./a\neA==\neA==\n./b\n")), /garbled/);
  await assert.rejects(save(reply(77)), /over 256 MB/);
  assert.equal(objects.size, 4);
  await save(reply(0, "./file/now-a-directory\neQ==\n./dir\neQ==\n"));
  assert.deepEqual([...objects].map(([key, bytes]) => `${key.slice(P.length)}=${bytes}`).sort(), ["dir2=x", "dir=y", "file/now-a-directory=y", "old=x"]);
});
