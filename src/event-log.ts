// The event log's line format: one JSON object per line, specified in
// docs/event-log.md and schemas/event.v0.schema.json. This file only checks lines.
// The writer, and the redaction that runs before a line is written, are plan step 1.6.
import schema from "../schemas/event.v0.schema.json" with { type: "json" };
import { compileSchema } from "./schema.ts";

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
      errors: [`v: this Keelson reads event version ${EVENT_VERSION} only, and this event says ${JSON.stringify(v)}`],
    };
  }
  let errors = checkSchema(value);
  // When a type's own rules fail, the schema stops recognising that type's fields and
  // reports each one as unknown too. Those are noise next to the real problem. An
  // event whose only problem is an unknown field still reports it.
  const others = errors.filter((e) => !e.endsWith(": unknown field"));
  if (others.length > 0) errors = others;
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
  return validateEvent(value);
}
