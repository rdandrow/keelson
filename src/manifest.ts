// Reads and validates a project's manifest (keelson.yaml). The fields are specified
// in docs/manifest.md and schemas/manifest.v0.schema.json. Everything here refuses
// what it can't read: an unknown schema version, an unknown field, a version range
// it can't parse.
import schema from "../schemas/manifest.v0.schema.json" with { type: "json" };
import { goesWhereItReads } from "./broker.ts";
import { compileSchema, escapeControls, show } from "./schema.ts";
import { readMapping } from "./strict-yaml.ts";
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
  github?: { app_client_id: string; repository_id?: number };
  tracker?: { kind: "github-issues" };
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; errors: string[] };

const checkSchema = compileSchema(schema, { defaults: true });

// `text` is the manifest file's contents. `keelsonVersion` is the running Keelson's
// version, which the manifest's `keelson` range must include.
export function validateManifest(text: string, keelsonVersion: string): ManifestResult {
  const r = check(text, keelsonVersion);
  // An error can repeat text from the file (a parser names a tag or an alias): every
  // caller gets it with its control characters escaped, not only the CLI.
  return r.ok ? r : { ok: false, errors: r.errors.map(escapeControls) };
}

function check(text: string, keelsonVersion: string): ManifestResult {
  const read = readMapping(text, "the manifest");
  if (!read.ok) return read;
  const data = read.data;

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
  const { endpoint } = manifest.agent.model;
  if (endpoint !== "default" && !goesWhereItReads(endpoint)) {
    return { ok: false, errors: ['agent.model.endpoint: not valid. Expected: "default", or an https:// address whose host is a name, or an IP address written in full, and whose port is at most 65535'] };
  }
  const { warn_usd, pause_usd } = manifest.limits.budget;
  if (warn_usd !== undefined && pause_usd !== undefined && warn_usd >= pause_usd) {
    return { ok: false, errors: ["limits.budget.warn_usd: must be less than limits.budget.pause_usd"] };
  }
  return { ok: true, manifest };
}
