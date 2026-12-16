// The lock file (keelson.lock): what a manifest resolved to when its image was built.
// `keelson build` writes it (plan step 1.2) and `up` runs what it names (1.3). The
// fields are specified in docs/lock.md and schemas/lock.v0.schema.json.
import schema from "../schemas/lock.v0.schema.json" with { type: "json" };
import { compileSchema, escapeControls, show } from "./schema.ts";
import { readMapping } from "./strict-yaml.ts";

// The lock file schema versions this Keelson reads and writes.
export const LOCK_VERSION = 0;

export const LOCK_FILE = "keelson.lock";

// The platforms an image is built for, named as Docker names them.
export const PLATFORMS = ["linux/amd64", "linux/arm64"] as const;
export type Platform = (typeof PLATFORMS)[number];

export function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

// An image digest ("sha256:...") for each platform that was built.
export type Digests = Partial<Record<Platform, string>>;

export interface Lock {
  version: 0;
  keelson: string;
  source: { repo: string; commit: string };
  base: { image: string; digest: string };
  runtime: { name: "claude-code"; version: string; sha256: Record<Platform, string> };
  marketplaces: { github: string; commit: string }[];
  image: Digests;
  keeper: Digests;
}

export type LockResult = { ok: true; lock: Lock } | { ok: false; errors: string[] };

const checkSchema = compileSchema(schema);

// `text` is the lock file's contents. A lock file is JSON, read with the checks the
// manifest gets: a key that appears twice is refused, not resolved by taking the last.
export function validateLock(text: string): LockResult {
  const r = check(text);
  return r.ok ? r : { ok: false, errors: r.errors.map(escapeControls) };
}

function check(text: string): LockResult {
  const read = readMapping(text, "the lock file");
  if (!read.ok) return read;
  const data = read.data;
  // The version comes first, as in the manifest: another version's fields can't be
  // judged against this one's schema.
  if (!Object.hasOwn(data, "version")) return { ok: false, errors: ["version: required"] };
  if (data["version"] !== LOCK_VERSION) {
    return {
      ok: false,
      errors: [
        `version: this Keelson reads lock file version ${LOCK_VERSION} only, and this lock file says ${show(data["version"])}`,
      ],
    };
  }
  const errors = checkSchema(data);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, lock: data as unknown as Lock };
}

// The file's text for a lock. The fields are written in one order, so the same lock
// is always the same bytes and a rebuild that changed nothing changes no line.
export function serializeLock(lock: Lock): string {
  const digests = (d: Digests): Digests =>
    Object.fromEntries(PLATFORMS.filter((p) => d[p] !== undefined).map((p) => [p, d[p]]));
  const ordered: Lock = {
    version: lock.version,
    keelson: lock.keelson,
    source: { repo: lock.source.repo, commit: lock.source.commit },
    base: { image: lock.base.image, digest: lock.base.digest },
    runtime: {
      name: lock.runtime.name,
      version: lock.runtime.version,
      sha256: { "linux/amd64": lock.runtime.sha256["linux/amd64"], "linux/arm64": lock.runtime.sha256["linux/arm64"] },
    },
    marketplaces: lock.marketplaces.map((m) => ({ github: m.github, commit: m.commit })),
    image: digests(lock.image),
    keeper: digests(lock.keeper),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
