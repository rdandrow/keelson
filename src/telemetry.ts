// Reads what Claude Code reports about its own session (OpenTelemetry's log export, as
// JSON), and turns it into events for the log (plan step 1.6). It is made inside the
// instance, so it is the agent's word: anything there can send the same. Which reports
// there are, and what is in each, was tested for the pinned version
// (docs/runtime-claude-code.md, section 4).
import type { NewEvent } from "./event-writer.ts";

// Claude Code sends at most 512 records in one, and most of them aren't events here.
export const MOST_EVENTS = 1000;

type Fields = Map<string, unknown>;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const get = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

function fieldsOf(record: unknown): Fields {
  return new Map(
    list(get(record, "attributes")).map((attribute) => {
      const value = get(attribute, "value");
      return [String(get(attribute, "key")), get(value, "stringValue") ?? get(value, "intValue") ?? get(value, "doubleValue") ?? get(value, "boolValue")];
    }),
  );
}

// A number, which the format may write as text.
const number = (value: unknown) => (typeof value === "string" && /^[0-9]{1,16}$/.test(value) ? Number(value) : value);

function json(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const data: unknown = JSON.parse(value);
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch {
    // Claude Code cuts a long input, and can leave something that isn't JSON.
    return undefined;
  }
}

// A tool's input. Each long value in it was cut by Claude Code, but a shell command is
// also given whole, and is all there is for one that was refused.
function inputOf(fields: Fields): Record<string, unknown> | undefined {
  const input = json(fields.get("tool_input"));
  const command = get(json(fields.get("tool_parameters")), "full_command");
  return typeof command === "string" ? { ...input, command } : input;
}

function eventOf(fields: Fields): object | undefined {
  const call = { tool: fields.get("tool_name"), call: fields.get("tool_use_id"), input: inputOf(fields) };
  switch (fields.get("event.name")) {
    case "tool_result":
      return { type: "tool_call", ...call, status: String(fields.get("success")) === "true" ? "ok" : "error", duration_ms: number(fields.get("duration_ms")) };
    case "tool_decision":
      // One that was allowed is reported again when it has ended.
      return fields.get("decision") === "reject" ? { type: "tool_call", ...call, status: "refused" } : undefined;
    case "api_request":
      return {
        type: "usage", source: "runtime", model: fields.get("model"),
        input_tokens: number(fields.get("input_tokens")), output_tokens: number(fields.get("output_tokens")),
        cache_read_tokens: number(fields.get("cache_read_tokens")), cache_write_tokens: number(fields.get("cache_creation_tokens")),
      };
    default:
      return undefined;
  }
}

// The events in one export. Throws on text that isn't one. A report with a field missing
// or of the wrong kind still gives an event: the writer refuses it, and says so in the log.
export function readTelemetry(text: string): NewEvent[] {
  const events: NewEvent[] = [];
  let [nameless, over] = [0, 0];
  const logs = get(JSON.parse(text) as unknown, "resourceLogs");
  if (!Array.isArray(logs)) throw new Error("not an export of logs");
  // One at a time: a report can hold millions of records that are nothing.
  for (const resource of logs) {
    for (const scope of list(get(resource, "scopeLogs"))) {
      for (const record of list(get(scope, "logRecords"))) {
        const fields = list(get(record, "attributes")).length === 0 ? undefined : fieldsOf(record);
        // Every report Claude Code makes has a name. One without was cut down on its way.
        if (fields?.get("event.name") === undefined) {
          nameless++;
          continue;
        }
        const event = eventOf(fields);
        if (event === undefined) continue;
        if (events.length === MOST_EVENTS) {
          over++;
          continue;
        }
        const given = Object.entries({ ...event, session: fields.get("session.id") }).filter(([, value]) => value !== undefined);
        events.push(Object.fromEntries(given) as unknown as NewEvent);
      }
    }
  }
  const lost = (reason: string) => events.push({ type: "log_error", original_type: "tool_call", reason });
  if (nameless > 0) lost(`${nameless} records in a report from the instance don't say what they are`);
  if (over > 0) lost(`a report from the instance held ${over} more events than one may`);
  return events;
}
