// Reads and validates a project's manifest (keelson.yaml). The fields are specified
// in docs/manifest.md and schemas/manifest.v0.schema.json. Everything here refuses
// what it can't read: an unknown schema version, an unknown field, a version range
// it can't parse.
import { isScalar, LineCounter, parseDocument, visit } from "yaml";
import schema from "../schemas/manifest.v0.schema.json" with { type: "json" };
import { compileSchema, escapeControls, escapeText, show } from "./schema.ts";
import { checkVersionRange } from "./version-range.ts";

// The manifest schema versions this Keelson reads.
export const MANIFEST_VERSION = 0;

// A valid manifest with every default filled in.
export interface Manifest {
  version: 0;
  keelson: string;
  project: { name: string; repo: string; base_branch: string };
  runtime: "claude-code";
  image: { base: string; setup: string[]; setup_inputs: string[]; registry?: string };
  agent: {
    plugins: { marketplaces: { github: string }[]; enabled: string[] };
    mcp: string[];
    model: { endpoint: string };
    context_budget_tokens?: number;
  };
  test_env?: { compose: string; seed?: string; ready_check?: string; preview_port?: number };
  policy?: string;
  network: { egress_allow: string[] };
  limits: {
    cpu: number;
    memory: string;
    idle_timeout: string;
    run: { max_turns: number; max_time: string };
    max_lifetime: string;
    budget: { warn_usd?: number; pause_usd?: number };
  };
  tracker?: { kind: "github-issues" };
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; errors: string[] };

const checkSchema = compileSchema(schema, { defaults: true });

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// `text` is the manifest file's contents. `keelsonVersion` is the running Keelson's
// version, which the manifest's `keelson` range must include.
export function validateManifest(text: string, keelsonVersion: string): ManifestResult {
  const r = check(text, keelsonVersion);
  // An error can repeat text from the file (a parser names a tag or an alias): every
  // caller gets it with its control characters escaped, not only the CLI.
  return r.ok ? r : { ok: false, errors: r.errors.map(escapeControls) };
}

function check(text: string, keelsonVersion: string): ManifestResult {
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
    return { ok: false, errors: ["the manifest must be a YAML mapping of fields"] };
  }

  // The schema version comes first: an unknown version's other fields can't be judged
  // against this version's schema.
  if (!Object.hasOwn(data, "version")) {
    return { ok: false, errors: ["version: required"] };
  }
  if (data["version"] !== MANIFEST_VERSION) {
    return {
      ok: false,
      errors: [
        `version: this Keelson reads manifest version ${MANIFEST_VERSION} only, and this manifest says ${show(data["version"])}`,
      ],
    };
  }

  const errors = checkSchema(data);
  if (typeof data["keelson"] === "string" && !errors.some((e) => e.startsWith("keelson:"))) {
    const range = checkVersionRange(data["keelson"], keelsonVersion);
    if (!range.ok) errors.push(`keelson: ${range.reason}`);
  }
  if (errors.length > 0) return { ok: false, errors };

  const manifest = data as unknown as Manifest;
  const { warn_usd, pause_usd } = manifest.limits.budget;
  if (warn_usd !== undefined && pause_usd !== undefined && warn_usd >= pause_usd) {
    return { ok: false, errors: ["limits.budget.warn_usd: must be less than limits.budget.pause_usd"] };
  }
  return { ok: true, manifest };
}
