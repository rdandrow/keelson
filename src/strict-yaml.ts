// Reads a file Keelson publishes a format for (the manifest, the lock file) as YAML
// 1.2 that can be read one way only. JSON is read the same way, so a file Keelson
// writes as JSON gets the same checks: no duplicate keys, no tags, one document.
import { isScalar, LineCounter, parseDocument, visit } from "yaml";
import { escapeText, show } from "./schema.ts";

export type MappingResult = { ok: true; data: Record<string, unknown> } | { ok: false; errors: string[] };

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// `what` names the file in the one message that needs it ("the manifest"). Errors
// can repeat text from the file: the caller escapes them (escapeControls) before
// they are printed.
export function readMapping(text: string, what: string): MappingResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  // A YAML warning (an unknown tag, for one) means the parser guessed. Refuse it.
  const yamlProblems = [...doc.errors, ...doc.warnings];
  if (yamlProblems.length > 0) {
    return { ok: false, errors: yamlProblems.map((p) => `YAML: ${escapeText(p.message.split("\n")[0] ?? p.message)}`) };
  }
  // A %YAML 1.1 directive would switch the parser to rules that read the same text
  // differently (dates, sets, "yes" as true).
  if (doc.schema.name !== "core") {
    return { ok: false, errors: ["YAML: only YAML 1.2 is read. Remove the %YAML directive"] };
  }
  // A list, a mapping or an alias as a key has no JSON form, and nor has a scalar a
  // tag turned into something else (`!!binary` gives bytes) or null (it would become
  // ""). The parser would turn each into text and say so only through a Node warning.
  // A number or a boolean key is read as its text, so two keys the parser keeps apart
  // (1 and "1") would become one, the second replacing the first: refused too.
  const badKeys: string[] = [];
  const line = (node: unknown) => {
    const offset = (node as { range?: [number, number, number] } | null)?.range?.[0];
    return offset === undefined ? "" : `, at line ${lineCounter.linePos(offset).line}`;
  };
  visit(doc, {
    Map(_, map) {
      const seen = new Set<string>();
      for (const pair of map.items) {
        const value: unknown = isScalar(pair.key) ? pair.key.value : undefined;
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
          badKeys.push(`YAML: a key must be text, a number or true/false${line(pair.key)}`);
          continue;
        }
        const text = String(value);
        if (seen.has(text)) badKeys.push(`YAML: the key ${show(text)} appears twice once keys are text${line(pair.key)}`);
        seen.add(text);
      }
    },
  });
  if (badKeys.length > 0) return { ok: false, errors: badKeys };
  let data: unknown;
  try {
    // Throws on an alias with no anchor, and on aliases that expand without end.
    data = doc.toJS();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { ok: false, errors: [`YAML: ${escapeText(why.split("\n")[0] ?? why)}`] };
  }
  if (!isMapping(data)) {
    return { ok: false, errors: [`${what} must be a YAML mapping of fields`] };
  }
  return { ok: true, data };
}
