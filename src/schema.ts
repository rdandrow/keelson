// JSON Schema validation for Keelson's contracts (the manifest, the event log, and
// the policy file from plan step 3.1). The schemas in schemas/ are the source of
// truth; this turns Ajv's errors into one readable line per problem.
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv/dist/2020.js";

export interface SchemaCheck {
  // Validates `data`, filling in the schema's defaults in place when `defaults` was
  // asked for. Returns one message per problem; an empty list means valid.
  (data: unknown): string[];
}

export interface CompileOptions {
  // Fill in each missing field that has a `default` in the schema.
  defaults?: boolean;
}

// `strict: true` makes Ajv throw here on anything doubtful in a schema (a keyword it
// doesn't know, a keyword that doesn't apply to the declared type), where its default
// only logs some of them. A typo in a schema can't silently validate nothing.
// `strictRequired` stays off: it refuses a conditional that requires a field declared
// in its parent, which is how the event schema says "required with".
export function compileSchema(schema: object, options: CompileOptions = {}): SchemaCheck {
  const ajv = new Ajv2020({
    strict: true,
    strictRequired: false,
    allErrors: true,
    verbose: true,
    useDefaults: options.defaults === true,
  });
  const validate = ajv.compile(schema);
  return (data) => {
    // Ajv takes a Date, a Set or a Map for an object with no fields, and would loop
    // on a value that contains itself. None of them is JSON, so none gets that far.
    const problem = notJson(data, [], new Set());
    if (problem !== undefined) return [problem];
    if (validate(data)) return [];
    const messages = (validate.errors ?? []).filter((e) => e.keyword !== "if").map((e) => describe(e, data));
    // Never report "invalid" with nothing to show for it.
    return messages.length > 0 ? [...new Set(messages)] : ["doesn't match the schema"];
  };
}

// Characters that mustn't reach a terminal from a file, by Unicode category, so none
// is missed: controls (Cc: a line break, an escape sequence), format characters (Cf:
// zero-width spaces and joiners, direction marks, overrides and isolates, the byte
// order mark, tag characters), line and paragraph separators (Zl, Zp), lone
// surrogates (Cs), and whatever else Unicode says shows nothing (default-ignorable
// code points: variation selectors, Hangul fillers, the combining grapheme joiner).
// Variation selectors are escaped on purpose, though an emoji then prints as
// \u2764\ufe0f: runs of them can carry hidden data.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;
const CONTROL_ALL = new RegExp(CONTROL.source, "gu");

// `text` with each of those characters written as \uXXXX (or \u{XXXXX} past U+FFFF),
// for printing text a file supplied: a parser's message that repeats a tag's name, a
// value, a field's name, a path.
export function escapeControls(text: string): string {
  return text.replace(CONTROL_ALL, (c) => {
    const hex = (c.codePointAt(0) ?? 0).toString(16).padStart(4, "0");
    return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex}`;
  });
}

// Text from outside that isn't quoted or JSON already (a path, a system's or a
// parser's message): its backslashes are doubled first, so text that spells out an
// escape can't read the same as text holding the character. Unlike escapeControls,
// escaping twice changes it, so escape such text once, where it comes in.
export function escapeText(text: string): string {
  return escapeControls(text.replaceAll("\\", "\\\\"));
}

// A value for an error message. Unlike JSON.stringify, it can't throw, doesn't print
// NaN as null, and escapes the control characters JSON.stringify leaves in place.
export function show(value: unknown): string {
  if (typeof value === "bigint") return `${value} (bigint)`;
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  try {
    return escapeControls(JSON.stringify(value) ?? String(value));
  } catch {
    return "a value that can't be shown as JSON";
  }
}

// How many objects and lists may sit inside one another. Far more than any format
// here needs, and few enough that walking a value can't run out of stack.
export const MAX_DEPTH = 64;

type Step = { key: string } | { index: number };

// A key is quoted when printing it as it is could mislead: a control character, a
// quote or backslash (it could spell out another key's quoted form), or a dot or
// bracket (it would read as a path).
const NEEDS_QUOTES = new RegExp(`${CONTROL.source}|["\\\\.[\\]]`, "u");

function quoted(key: string): string {
  return `"${escapeControls(key.replaceAll("\\", "\\\\").replaceAll('"', '\\"'))}"`;
}

function pathOf(steps: readonly Step[]): string {
  let path = "";
  for (const s of steps) {
    if ("index" in s) {
      path += `[${s.index}]`;
      continue;
    }
    // An empty key is printed as "", or the message would name no field. A key with a
    // control character is quoted with each one escaped: printed raw, it could start a
    // line that looks like the command's own, or drive the terminal.
    const key = s.key === "" || NEEDS_QUOTES.test(s.key) ? quoted(s.key) : s.key;
    path += path === "" ? key : `.${key}`;
  }
  return path;
}

const at = (path: string, message: string) => (path === "" ? message : `${path}: ${message}`);

// The first thing in `value` that JSON can't hold, as a message, or undefined.
// `above` holds the objects that contain `value`.
function notJson(value: unknown, steps: Step[], above: Set<object>): string | undefined {
  const not = (what: string) => at(pathOf(steps), `not a plain JSON value (${what})`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : not(String(value));
  if (typeof value !== "object") return not(typeof value);
  if (above.has(value)) return at(pathOf(steps), "contains itself");
  if (steps.length >= MAX_DEPTH) return at(pathOf(steps), `nested more than ${MAX_DEPTH} levels deep`);
  const isArray = Array.isArray(value);
  if (!isArray) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return not((value as { constructor?: { name?: string } }).constructor?.name ?? "object");
    }
  }
  above.add(value);
  // Array.from visits the holes of a sparse array, which `map` would skip.
  const entries: [Step, unknown][] = isArray
    ? Array.from(value, (v, index) => [{ index }, v])
    : Object.keys(value).map((key) => [{ key }, (value as Record<string, unknown>)[key]]);
  for (const [step, child] of entries) {
    // JSON.stringify leaves out a field set to undefined, so it is an absent field.
    // In a list it would be written as null, which is a different value: refused.
    if (child === undefined && "key" in step) continue;
    steps.push(step);
    const problem = notJson(child, steps, above);
    steps.pop();
    if (problem !== undefined) return problem;
  }
  above.delete(value);
  return undefined;
}

// "/image/setup/0" becomes "image.setup[0]". A segment is an array position only
// where `data` has an array, so a key made of digits stays a key. `child` is a field
// name inside the object the path leads to.
function fieldPath(data: unknown, instancePath: string, child?: string): string {
  const steps: Step[] = [];
  let here = data;
  for (const raw of instancePath.split("/").slice(1)) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    steps.push(Array.isArray(here) ? { index: Number(key) } : { key });
    here = typeof here === "object" && here !== null ? (here as Record<string, unknown>)[key] : undefined;
  }
  if (child !== undefined) steps.push({ key: child });
  return pathOf(steps);
}

function describe(e: ErrorObject, data: unknown): string {
  const path = (child?: string) => fieldPath(data, e.instancePath, child);
  switch (e.keyword) {
    case "additionalProperties":
      return at(path(String(e.params["additionalProperty"])), "unknown field");
    case "unevaluatedProperties":
      return at(path(String(e.params["unevaluatedProperty"])), "unknown field");
    case "required":
      return at(path(String(e.params["missingProperty"])), "required");
    case "dependentRequired":
      return at(path(String(e.params["missingProperty"])), `required with ${String(e.params["property"])}`);
    case "enum":
      return at(path(), `must be one of ${show(e.params["allowedValues"])}`);
    case "const":
      return at(path(), `must be ${show(e.params["allowedValue"])}`);
    case "pattern": {
      // A patterned field says what it expects in its schema's description.
      const hint = (e.parentSchema as { description?: unknown } | undefined)?.description;
      const message = typeof hint === "string" ? `not valid. Expected: ${hint}` : (e.message ?? "not valid");
      return at(path(), message);
    }
    default:
      return at(path(), e.message ?? "not valid");
  }
}
