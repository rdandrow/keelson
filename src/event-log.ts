// The event log's line format: one JSON object per line, specified in
// docs/event-log.md and schemas/event.v0.schema.json. This file only checks lines.
// The writer, and the redaction that runs before a line is written, are plan step 1.6.
import schema from "../schemas/event.v0.schema.json" with { type: "json" };
import { compileSchema, show } from "./schema.ts";

// The event schema versions this Keelson reads and writes.
export const EVENT_VERSION = 0;

interface Common {
  v: 0;
  seq: number;
  ts: string;
  instance: string;
  owner: string;
  reason?: string;
  session?: string;
  redactions?: number;
}

export type LifecycleAction =
  | "create"
  | "start"
  | "stop"
  | "pause"
  | "resume"
  | "save_work"
  | "restore_work"
  | "destroy";

export type KeelsonEvent = Common &
  (
    | {
        type: "lifecycle";
        action: LifecycleAction;
        status: "ok" | "failed";
        project?: string;
        backend?: string;
        image?: string;
        keelson?: string;
      }
    | {
        type: "tool_call";
        tool: string;
        status: "ok" | "error" | "refused";
        call?: string;
        input?: Record<string, unknown>;
        duration_ms?: number;
      }
    | {
        type: "gate";
        action: string;
        decision: "allow" | "deny" | "ask";
        at: "hook" | "broker" | "egress" | "push";
        reason: string;
        rule?: string;
        call?: string;
        request?: string;
      }
    | {
        type: "approval";
        request: string;
        state: "requested" | "approved" | "denied" | "timed_out";
        action: string;
        action_digest: string;
        by?: string;
      }
    | {
        type: "usage";
        model: string;
        input_tokens: number;
        output_tokens: number;
        source: "broker" | "runtime";
        cache_read_tokens?: number;
        cache_write_tokens?: number;
        cost_usd?: number;
        prices?: string;
      }
    | { type: "model_choice"; role: "lead" | "subagent"; model: string; reason: string; recommended?: string }
    | {
        type: "outcome";
        kind: "run_finished" | "pr_opened" | "pr_merged" | "pr_closed";
        status?: "ok" | "failed" | "stopped_at_limit";
        ref?: string;
      }
    | { type: "log_error"; original_type: string; reason: string }
  );

export type EventResult = { ok: true; event: KeelsonEvent } | { ok: false; errors: string[] };

const checkSchema = compileSchema(schema);

// The fields each type adds, by type.
const TYPE_FIELDS = new Map<string, Set<string>>(
  schema.properties.type.enum.map((type) => {
    const def = (schema.$defs as Record<string, { properties?: object }>)[type];
    return [type, new Set(Object.keys(def?.properties ?? {}))];
  }),
);
const ALL_TYPE_FIELDS = new Set([...TYPE_FIELDS.values()].flatMap((fields) => [...fields]));

const UNKNOWN = ": unknown field";

// Checks a value that is about to be written, or was just read, as one event.
export function validateEvent(value: unknown): EventResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, errors: ["an event must be a JSON object"] };
  }
  // The version comes first, as in the manifest: another version's fields can't be
  // judged against this version's schema.
  const v = Object.hasOwn(value, "v") ? (value as { v: unknown }).v : undefined;
  if (v === undefined) return { ok: false, errors: ["v: required"] };
  if (v !== EVENT_VERSION) {
    return {
      ok: false,
      errors: [`v: this Keelson reads event version ${EVENT_VERSION} only, and this event says ${show(v)}`],
    };
  }
  // Ajv tracks the fields it has recognised in a plain object, so a field named like
  // something every object inherits ("constructor") looks recognised. Refuse those
  // here. They are fine inside a tool's `input`, which is only data.
  const inherited = Object.keys(value)
    .filter((key) => key in Object.prototype)
    .map((key) => `${key}${UNKNOWN}`);

  let errors = checkSchema(value);
  // When a type's own rules fail, the schema stops recognising that type's fields and
  // reports each one as unknown too. Those are noise next to the real problem, so a
  // field the event's type does declare is never reported as unknown. With no usable
  // type, that goes for any type's fields.
  const type = (value as { type?: unknown }).type;
  const declared = (typeof type === "string" ? TYPE_FIELDS.get(type) : undefined) ?? ALL_TYPE_FIELDS;
  errors = errors.filter((e) => !(e.endsWith(UNKNOWN) && declared.has(e.slice(0, -UNKNOWN.length))));
  errors.push(...inherited);

  // The pattern checks the layout. This checks the date exists.
  const ts = (value as { ts?: unknown }).ts;
  if (typeof ts === "string" && !errors.some((e) => e.startsWith("ts:"))) {
    const time = new Date(ts);
    if (Number.isNaN(time.getTime()) || time.toISOString() !== ts) errors.push("ts: not a real date and time");
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, event: value as KeelsonEvent };
}

// Reads one line of a log file (without its newline).
export function parseEventLine(line: string): EventResult {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, errors: ["not a line of JSON"] };
  }
  // JSON.parse keeps the last of two equal keys and says nothing, so two readers
  // could disagree about a line. Every key in the text must survive parsing.
  if (keysInText(line) !== keysInValue(value)) {
    return { ok: false, errors: ["a key appears twice in one object"] };
  }
  return validateEvent(value);
}

// How many object keys a line of valid JSON spells out: strings followed by a colon.
function keysInText(json: string): number {
  let count = 0;
  for (let i = 0; i < json.length; i++) {
    if (json[i] !== '"') continue;
    for (i++; i < json.length && json[i] !== '"'; i++) {
      if (json[i] === "\\") i++;
    }
    let next = i + 1;
    while (json[next] === " " || json[next] === "\t" || json[next] === "\n" || json[next] === "\r") next++;
    if (json[next] === ":") count++;
  }
  return count;
}

// Walks with its own stack: a line can nest deeper than function calls can.
function keysInValue(value: unknown): number {
  let count = 0;
  const todo: unknown[] = [value];
  while (todo.length > 0) {
    const next = todo.pop();
    if (typeof next !== "object" || next === null) continue;
    const children: unknown[] = Array.isArray(next) ? next : Object.values(next);
    if (!Array.isArray(next)) count += children.length;
    for (const child of children) todo.push(child);
  }
  return count;
}
