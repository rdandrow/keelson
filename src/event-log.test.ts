import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import schema from "../schemas/event.v0.schema.json" with { type: "json" };
import { parseEventLine, validateEvent } from "./event-log.ts";

const COMMON = { v: 0, seq: 3, ts: "2026-12-14T09:30:00.000Z", instance: "sample-7f3a", owner: "octocat" };

// The smallest valid event of each type.
const MINIMAL: Record<string, Record<string, unknown>> = {
  lifecycle: { ...COMMON, type: "lifecycle", action: "create", status: "ok" },
  tool_call: { ...COMMON, type: "tool_call", tool: "Bash", status: "ok" },
  gate: { ...COMMON, type: "gate", action: "shell", decision: "deny", at: "hook", reason: "no rule allows it" },
  approval: {
    ...COMMON,
    type: "approval",
    request: "r1",
    state: "requested",
    action: "github.pr.open",
    action_digest: `sha256:${"a".repeat(64)}`,
  },
  usage: { ...COMMON, type: "usage", model: "m", input_tokens: 1, output_tokens: 0, source: "broker" },
  model_choice: { ...COMMON, type: "model_choice", role: "lead", model: "m", reason: "configured" },
  outcome: { ...COMMON, type: "outcome", kind: "run_finished" },
  log_error: { ...COMMON, type: "log_error", original_type: "tool_call", reason: "redaction failed" },
};

function errorsFor(type: string, change: Record<string, unknown>, remove: string[] = []): string[] {
  const event: Record<string, unknown> = { ...MINIMAL[type], ...change };
  for (const field of remove) delete event[field];
  const r = validateEvent(event);
  return r.ok ? [] : r.errors;
}

test("the smallest event of every type in the schema is valid", () => {
  assert.deepEqual(Object.keys(MINIMAL).sort(), [...schema.properties.type.enum].sort());
  for (const [type, event] of Object.entries(MINIMAL)) {
    assert.deepEqual(validateEvent(event), { ok: true, event }, type);
  }
});

test("every example line in docs/event-log.md is valid, and every type has one", () => {
  const doc = readFileSync(new URL("../docs/event-log.md", import.meta.url), "utf8");
  const block = /```jsonl\n([\s\S]*?)```/.exec(doc)?.[1];
  assert.ok(block, "docs/event-log.md has a jsonl example");
  const seen = new Set<string>();
  const lines = block.trimEnd().split("\n");
  lines.forEach((line, i) => {
    const r = parseEventLine(line);
    assert.deepEqual(r.ok ? [] : r.errors, [], `example line ${i + 1}`);
    assert.ok(r.ok);
    assert.equal(r.event.seq, i, "the examples number their lines from 0");
    seen.add(r.event.type);
  });
  assert.deepEqual([...seen].sort(), [...schema.properties.type.enum].sort());
});

test("the doc has a section for every type in the schema", () => {
  const doc = readFileSync(new URL("../docs/event-log.md", import.meta.url), "utf8");
  for (const type of schema.properties.type.enum) {
    assert.ok(doc.includes(`### \`${type}\`\n`), `a section for ${type}`);
  }
});

// The field names in the first column of each table row in `section`. A row may name
// several fields ("`input_tokens`, `output_tokens`").
function tableFields(section: string): string[] {
  return section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((line) => [...(line.split("|")[1] ?? "").matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? ""));
}

// The text from `heading` up to the next heading.
function section(doc: string, heading: string): string {
  const start = doc.indexOf(`${heading}\n`);
  assert.ok(start >= 0, `docs/event-log.md has "${heading}"`);
  const rest = doc.slice(start + heading.length + 1);
  const end = rest.search(/^#{2,3} /m);
  return end === -1 ? rest : rest.slice(0, end);
}

test("every field in the schema has a row in the doc's tables, and no row is for anything else", () => {
  const doc = readFileSync(new URL("../docs/event-log.md", import.meta.url), "utf8");
  const common = Object.keys(schema.properties);
  assert.deepEqual(tableFields(section(doc, "## Common fields")).sort(), [...common].sort());
  const defs = schema.$defs as Record<string, { properties?: object; required?: string[] }>;
  for (const type of schema.properties.type.enum) {
    const def = defs[type] ?? {};
    // A type's table also lists a common field that the type makes required (`reason`).
    const own = Object.keys(def.properties ?? {});
    const required = (def.required ?? []).filter((field) => common.includes(field));
    assert.deepEqual(tableFields(section(doc, `### \`${type}\``)).sort(), [...own, ...required].sort(), type);
  }
});

test("each common field is required", () => {
  for (const field of ["seq", "ts", "instance", "owner", "type"]) {
    assert.deepEqual(errorsFor("outcome", {}, [field]), [`${field}: required`]);
  }
});

test("an event for another schema version is refused before anything else", () => {
  assert.deepEqual(errorsFor("outcome", { v: 1, new_field: true }), [
    "v: this Keelson reads event version 0 only, and this event says 1",
  ]);
  assert.deepEqual(errorsFor("outcome", {}, ["v"]), ["v: required"]);
  assert.deepEqual(errorsFor("outcome", { v: 1n }), [
    "v: this Keelson reads event version 0 only, and this event says 1 (bigint)",
  ]);
});

test("an unknown type or an unknown field is refused", () => {
  assert.match(errorsFor("outcome", { type: "note" })[0] ?? "", /^type: must be one of \["lifecycle",/);
  assert.deepEqual(errorsFor("outcome", { note: "x" }), ["note: unknown field"]);
  // Names every object inherits are unknown too. Ajv's own bookkeeping misses them.
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__defineGetter__"]) {
    assert.deepEqual(errorsFor("outcome", { [name]: "x" }), [`${name}: unknown field`]);
  }
  const line = JSON.stringify(MINIMAL["outcome"]).replace("{", '{"__proto__":{"kind":"pr_opened"},');
  assert.deepEqual(parseEventLine(line), { ok: false, errors: ["__proto__: unknown field"] });
  // Inside a tool's input they are only data.
  assert.deepEqual(errorsFor("tool_call", { input: { constructor: "x", toString: 1 } }), []);
  // A field that belongs to another type is unknown here.
  assert.deepEqual(errorsFor("outcome", { tool: "Bash" }), ["tool: unknown field"]);
  assert.deepEqual(errorsFor("tool_call", { decision: "allow" }), ["decision: unknown field"]);
});

test("an unknown field is reported next to another problem, without the noise", () => {
  assert.deepEqual(errorsFor("outcome", { seq: -1, note: 1 }), ["seq: must be >= 0", "note: unknown field"]);
  // `status` and `call` are tool_call's own, and only look unknown because `tool` is missing.
  assert.deepEqual(errorsFor("tool_call", { call: "c1", note: 1, decision: "allow" }, ["tool"]), [
    "tool: required",
    "note: unknown field",
    "decision: unknown field",
  ]);
  // With no usable type, a field of any type is noise and anything else is reported.
  assert.deepEqual(errorsFor("tool_call", { note: 1 }, ["type"]), ["type: required", "note: unknown field"]);
});

test("a time that isn't a real one is refused", () => {
  for (const ts of ["2026-99-99T99:99:99.999Z", "2026-02-30T00:00:00.000Z", "2026-12-14T24:00:00.000Z"]) {
    assert.deepEqual(errorsFor("outcome", { ts }), ["ts: not a real date and time"], ts);
  }
  assert.deepEqual(errorsFor("outcome", { ts: "2028-02-29T23:59:59.999Z" }), []);
});

test("a line with the same key twice in one object is refused", () => {
  const good = JSON.stringify({ ...MINIMAL["tool_call"], input: { a: { a: 1 }, text: 'say "a": twice, "a": "b"' }, reason: 'x", "y": 1 \\' });
  assert.equal(parseEventLine(good).ok, true);
  // Spaces only: a raw tab would land inside a string, which JSON doesn't allow.
  assert.equal(parseEventLine(good.replaceAll(",", " , ").replaceAll('":', '" : ')).ok, true);
  assert.equal(parseEventLine(good.replace('"v":0', '"v"\t:\t0')).ok, true);
  const twice = ["a key appears twice in one object"];
  const outcome = JSON.stringify(MINIMAL["outcome"]);
  assert.deepEqual(parseEventLine(outcome.replace("}", ',"kind":"pr_opened"}')), { ok: false, errors: twice });
  assert.deepEqual(parseEventLine(outcome.replace("}", ',"kind" : "run_finished"}')), { ok: false, errors: twice });
  const nested = JSON.stringify({ ...MINIMAL["tool_call"], input: { a: 1 } }).replace('{"a":1}', '{"a":1,"a":2}');
  assert.deepEqual(parseEventLine(nested), { ok: false, errors: twice });
  const escaped = outcome.replace("}", ',"k\\u0069nd":"pr_opened"}');
  assert.deepEqual(parseEventLine(escaped), { ok: false, errors: twice });
});

test("each type's own required fields are required", () => {
  const required: Record<string, string[]> = {
    lifecycle: ["action", "status"],
    tool_call: ["tool", "status"],
    gate: ["action", "decision", "at", "reason"],
    approval: ["request", "state", "action", "action_digest"],
    usage: ["model", "input_tokens", "output_tokens", "source"],
    model_choice: ["role", "model", "reason"],
    outcome: ["kind"],
    log_error: ["original_type", "reason"],
  };
  assert.deepEqual(Object.keys(required).sort(), Object.keys(MINIMAL).sort());
  for (const [type, fields] of Object.entries(required)) {
    for (const field of fields) {
      assert.deepEqual(errorsFor(type, {}, [field]), [`${field}: required`], `${type} without ${field}`);
    }
  }
});

test("fields that depend on another field's value are required with it", () => {
  assert.deepEqual(errorsFor("lifecycle", { status: "failed" }), ["reason: required"]);
  assert.deepEqual(errorsFor("lifecycle", { status: "failed", reason: "the image pull failed" }), []);
  assert.deepEqual(errorsFor("gate", { decision: "ask" }), ["request: required"]);
  assert.deepEqual(errorsFor("gate", { decision: "ask", request: "r1" }), []);
  for (const state of ["approved", "denied"]) {
    assert.deepEqual(errorsFor("approval", { state }), ["by: required"]);
    assert.deepEqual(errorsFor("approval", { state, by: "octocat" }), []);
  }
  assert.deepEqual(errorsFor("approval", { state: "timed_out" }), []);
  assert.deepEqual(errorsFor("usage", { cost_usd: 0.01 }), ["prices: required with cost_usd"]);
  assert.deepEqual(errorsFor("usage", { cost_usd: 0.01, prices: "2026-12-01" }), []);
});

test("values of the wrong shape are refused with the field's name", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["outcome", { ts: "2026-12-14T09:30:00Z" }, /^ts: not valid\. Expected: a UTC time with milliseconds/],
    ["outcome", { ts: "2026-12-14T09:30:00.000+01:00" }, /^ts: not valid/],
    ["outcome", { seq: -1 }, /^seq: must be >= 0$/],
    ["outcome", { seq: 1.5 }, /^seq: must be integer$/],
    ["outcome", { owner: "" }, /^owner: /],
    ["outcome", { redactions: 0 }, /^redactions: must be >= 1$/],
    ["outcome", { kind: "merged" }, /^kind: must be one of/],
    ["lifecycle", { action: "reboot" }, /^action: must be one of/],
    ["tool_call", { input: "ls" }, /^input: must be object$/],
    ["tool_call", { status: "denied" }, /^status: must be one of \["ok","error","refused"\]$/],
    ["gate", { decision: "maybe" }, /^decision: must be one of \["allow","deny","ask"\]$/],
    ["gate", { at: "agent" }, /^at: must be one of/],
    ["gate", { reason: "" }, /^reason: /],
    ["approval", { action_digest: "abc" }, /^action_digest: not valid\. Expected: sha256:/],
    // One hex digit short of a SHA-256.
    ["approval", { action_digest: `sha256:${"a".repeat(63)}` }, /^action_digest: not valid\. Expected: sha256:/],
    ["usage", { input_tokens: -5 }, /^input_tokens: must be >= 0$/],
    ["usage", { source: "agent" }, /^source: must be one of \["broker","runtime"\]$/],
    ["model_choice", { role: "boss" }, /^role: must be one of/],
  ];
  for (const [type, change, expected] of cases) {
    const errors = errorsFor(type, change);
    assert.equal(errors.length, 1, `${type} ${JSON.stringify(change)} gave ${JSON.stringify(errors)}`);
    assert.match(errors[0] ?? "", expected);
  }
});

test("a field set to undefined counts as absent", () => {
  assert.deepEqual(errorsFor("tool_call", { reason: undefined, session: undefined }), []);
  assert.deepEqual(errorsFor("tool_call", { tool: undefined }), ["tool: required"]);
  assert.deepEqual(errorsFor("tool_call", { input: { a: [1, , 2] } }), ["input.a[1]: not a plain JSON value (undefined)"]);
});

test("a line nested too deeply is refused, not crashed on", () => {
  const deep = (n: number) => JSON.stringify(MINIMAL["tool_call"]).replace("}", `,"input":{"a":${"[".repeat(n)}${"]".repeat(n)}}}`);
  assert.equal(parseEventLine(deep(20)).ok, true);
  for (const n of [100, 5_000, 200_000]) {
    const r = parseEventLine(deep(n));
    assert.equal(r.ok, false, `depth ${n}`);
    assert.match(r.ok ? "" : (r.errors[0] ?? ""), /^input\.a(\[0\])+: nested more than 64 levels deep$/);
  }
});

test("a line that isn't one JSON object is refused", () => {
  assert.deepEqual(parseEventLine("{not json"), { ok: false, errors: ["not a line of JSON"] });
  assert.deepEqual(parseEventLine(""), { ok: false, errors: ["not a line of JSON"] });
  for (const line of ["[]", "null", '"text"', "3"]) {
    assert.deepEqual(parseEventLine(line), { ok: false, errors: ["an event must be a JSON object"] });
  }
  const line = JSON.stringify(MINIMAL["usage"]);
  assert.deepEqual(parseEventLine(line), { ok: true, event: MINIMAL["usage"] });
});
