// Reading what a session prints and saves. The scripts themselves run in an instance, in
// lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Backend, Labels } from "./backend.ts";
import { memoryStore } from "./memory-store.test-helper.ts";
import { parseContext, readOutcome, restoreSessions, runLimits, runTask, savedContext, saveContext, saveSessions } from "./session.ts";
import { Failure } from "./tools.ts";

const LABELS: Labels = {
  instance: "sample-1", owner: "someone", ownerId: "7", project: "sample", repo: "r", commit: "c", created: "", version: "", runMaxTurns: "100", runMaxTime: "1h", githubApp: "", githubRepository: "",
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
  assert.deepEqual(runLimits({ ...LABELS, runMaxTurns: "3", runMaxTime: "90s", githubApp: "", githubRepository: "" }), { maxTurns: 3, maxSeconds: 90 });
  assert.equal(runLimits({ ...LABELS, runMaxTime: "5m", githubApp: "", githubRepository: "" }).maxSeconds, 300);
  for (const bad of [{ runMaxTurns: "" }, { runMaxTurns: "0" }, { runMaxTurns: "-1" }, { runMaxTurns: "1 --x" }, { runMaxTime: "", githubApp: "", githubRepository: "" }, { runMaxTime: "0s", githubApp: "", githubRepository: "" }, { runMaxTime: "1d", githubApp: "", githubRepository: "" }, { runMaxTime: "1h;x", githubApp: "", githubRepository: "" }]) {
    assert.throws(() => runLimits({ ...LABELS, ...bad }), Failure, JSON.stringify(bad));
  }
  // The longest a manifest can ask for is more than the timer's number holds.
  assert.equal(runTask(runLimits({ ...LABELS, runMaxTime: "999999h", githubApp: "", githubRepository: "" }), false)[5], String(2 ** 31 - 1));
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

const [A, B] = ["0a11c1de-0000-4000-8000-000000000001", "0a11c1de-0000-4000-8000-000000000002"] as const;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const file = (name: string, text: string) => `${b64(`./${name}`)} ${b64(text)}\n`;
const HISTORY = "7/sample/sessions/sample-1/history/";

test("each conversation is saved as one object that holds only its own files", async () => {
  const objects = new Map<string, Buffer>();
  const others = [`${B}.jsonl`, `${A}.txt`, `${A}/../../x`, "/etc/x", `${A}/a b`, `${A}/a\nb`, ""].map((name) => file(name, "out")).join("");
  const stdout = `${A}\n${file(`${A}.jsonl`, "one")}${file(`${A}/tool-results/r.txt`, "")}${others}${B}\n${file(`${B}.jsonl`, "two")}`;
  await saveSessions(LABELS, { exec: async () => reply(0, stdout) } as unknown as Backend, memoryStore(objects));
  assert.deepEqual([...objects].map(([key, bytes]) => [key, JSON.parse(String(bytes))]), [
    [`${HISTORY}${A}.json`, { [`${A}.jsonl`]: b64("one"), [`${A}/tool-results/r.txt`]: "" }],
    [`${HISTORY}${B}.json`, { [`${B}.jsonl`]: b64("two") }],
  ]);
});

test("a save adds to the last one, and one that is empty, unreadable or too large changes nothing", async () => {
  const objects = new Map([[`${HISTORY}${A}.json`, Buffer.from("old")]]);
  const save = (r: ReturnType<typeof reply>) => saveSessions(LABELS, { exec: async () => r } as unknown as Backend, memoryStore(objects));
  await save(reply(0));
  const whole = `${B}\n${file(`${B}.jsonl`, "x")}`;
  for (const broken of [`${b64("./x")} !`, `${b64("./x")} eA==!`, "x", " "]) await assert.rejects(save(reply(0, `${whole}${broken}\n`)), /couldn't be read whole/, broken);
  await assert.rejects(save(reply(0, file(`${B}.jsonl`, "x"))), /couldn't be read whole/);
  await assert.rejects(save(reply(77)), /over 256 MB/);
  // Deleted between being listed and being read.
  await save(reply(0, `${B}\n${file(`${B}/part`, "x")}`));
  assert.deepEqual([...objects.keys()], [`${HISTORY}${A}.json`]);
  await save(reply(0, whole));
  assert.deepEqual([...objects.keys()], [`${HISTORY}${A}.json`, `${HISTORY}${B}.json`]);
  assert.equal(String(objects.get(`${HISTORY}${A}.json`)), "old");
});

test("a saved conversation that names another's file isn't put into an instance", async () => {
  const objects = new Map([[`${HISTORY}${A}.json`, Buffer.from(JSON.stringify({ [`${A}/../x`]: "" }))]]);
  const none = { exec: async () => assert.fail("ran") } as unknown as Backend;
  await assert.rejects(restoreSessions(LABELS, "sample-2", none, memoryStore(objects)), /isn't its own/);
});
