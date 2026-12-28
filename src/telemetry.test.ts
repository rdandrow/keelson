import { test } from "node:test";
import assert from "node:assert/strict";
import { MOST_EVENTS, readTelemetry } from "./telemetry.ts";

// One export, in the shape Claude Code 2.1.332 sent (docs/runtime-claude-code.md).
const sent = (...events: Record<string, unknown>[]) =>
  JSON.stringify({
    resourceLogs: [{ resource: {}, scopeLogs: [{ logRecords: events.map((e) => ({ body: { stringValue: `claude_code.${String(e["event.name"])}` }, attributes: Object.entries({ "session.id": "s1", ...e }).map(([key, v]) => ({ key, value: typeof v === "number" ? { intValue: v } : { stringValue: v } })) })) }] }],
  });

test("a call that ended, one that was refused and a model request each give their event", () => {
  const input = '{"file_path":"/workspace/a","content":"ok"}';
  assert.deepEqual(
    readTelemetry(sent(
      { "event.name": "user_prompt", prompt: "secret plans" },
      { "event.name": "tool_decision", decision: "accept", tool_name: "Write", tool_use_id: "t1" },
      { "event.name": "tool_result", tool_name: "Write", tool_use_id: "t1", success: "true", duration_ms: "4", tool_input: input },
      { "event.name": "tool_result", tool_name: "Read", tool_use_id: "t2", success: "false", duration_ms: "7", error: "what the tool said" },
      { "event.name": "tool_decision", decision: "reject", tool_name: "Bash", tool_use_id: "t3", tool_parameters: '{"bash_command":"rm","full_command":"rm -r x"}' },
      { "event.name": "api_request", model: "m", input_tokens: 5, output_tokens: "6", cache_read_tokens: 7, cache_creation_tokens: 8, cost_usd: 1 },
    )),
    [
      { type: "tool_call", tool: "Write", call: "t1", input: { file_path: "/workspace/a", content: "ok" }, status: "ok", duration_ms: 4, session: "s1" },
      { type: "tool_call", tool: "Read", call: "t2", status: "error", duration_ms: 7, session: "s1" },
      { type: "tool_call", tool: "Bash", call: "t3", input: { command: "rm -r x" }, status: "refused", session: "s1" },
      { type: "usage", source: "runtime", model: "m", input_tokens: 5, output_tokens: 6, cache_read_tokens: 7, cache_write_tokens: 8, session: "s1" },
    ],
  );
});

test("a shell command is taken whole from where Claude Code gives it whole", () => {
  const [event] = readTelemetry(sent({ "event.name": "tool_result", tool_name: "Bash", success: "true", tool_input: '{"command":"echo y…[900 chars]","timeout":5}', tool_parameters: JSON.stringify({ full_command: "echo yyy" }) }));
  assert.deepEqual((event as { input?: unknown }).input, { command: "echo yyy", timeout: 5 });
  // An input that was cut so it no longer parses is left out, and the call is still there.
  assert.deepEqual(readTelemetry(sent({ "event.name": "tool_result", tool_name: "X", success: "true", tool_input: '{"a":"b' })), [{ type: "tool_call", tool: "X", status: "ok", session: "s1" }]);
});

test("text that isn't an export is refused, and an odd one gives nothing or an event to refuse", () => {
  for (const bad of ["", "x", "null", "[]", "{}", '{"resourceLogs":{}}']) assert.throws(() => readTelemetry(bad), bad);
  for (const odd of ['{"resourceLogs":[]}', '{"resourceLogs":[null,{"scopeLogs":[1,{"logRecords":[null,{"attributes":[null,{"key":"event.name","value":{"stringValue":"x"}}]}]}]}]}']) assert.deepEqual(readTelemetry(odd).filter((e) => e.type !== "log_error"), []);
  // One that has lost what it is about is noticed.
  const nameless = (n: number) => [{ type: "log_error", original_type: "tool_call", reason: `${n} records in a report from the instance don't say what they are` }];
  assert.deepEqual(readTelemetry(sent({ tool_name: "Bash" })), nameless(1));
  // However many there are, that is one event, and quick.
  const started = performance.now();
  assert.deepEqual(readTelemetry(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[${"0,".repeat(1_900_000)}0]}]}]}`), nameless(1_900_001));
  assert.ok(performance.now() - started < 2000);
  const many = readTelemetry(sent(...Array.from({ length: MOST_EVENTS + 5 }, () => ({ "event.name": "tool_result", tool_name: "x" }))));
  assert.equal(many.length, MOST_EVENTS + 1);
  assert.deepEqual(many.at(-1), { type: "log_error", original_type: "tool_call", reason: "a report from the instance held 5 more events than one may" });
  assert.deepEqual(readTelemetry(sent({ "event.name": "api_request", input_tokens: "many" })), [{ type: "usage", source: "runtime", input_tokens: "many", session: "s1" }]);
});
