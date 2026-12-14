// The version ranges a manifest's `keelson` field may use (docs/manifest.md).
// Deliberately small: comparators joined by single spaces, all of which must hold.
// No `^`, `~`, `||`, wildcards or pre-release tags. Anything else is refused, so
// Keelson never guesses whether it may run a manifest.

export type RangeCheck = { ok: true } | { ok: false; reason: string };

type Version = readonly [number, number, number];

const COMPARATOR = /^(>=|<=|>|<|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;
const FULL_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// `version` is the running Keelson's, as three numbers. Missing parts of a
// comparator's version are zero: ">=0.1" means ">=0.1.0", and "0.3" means "=0.3.0".
export function checkVersionRange(range: string, version: string): RangeCheck {
  const v = FULL_VERSION.exec(version);
  if (!v) {
    return { ok: false, reason: `can't read the Keelson version "${version}" (expected three numbers, like 0.1.0)` };
  }
  const running: Version = [Number(v[1]), Number(v[2]), Number(v[3])];

  const parts = range.split(" ");
  for (const part of parts) {
    const m = COMPARATOR.exec(part);
    if (!m) {
      return {
        ok: false,
        reason: `can't read the version range "${range}" (use comparators like ">=0.1 <1", separated by single spaces)`,
      };
    }
    const op = m[1] ?? "=";
    const wanted: Version = [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)];
    const c = compare(running, wanted);
    const holds =
      op === ">=" ? c >= 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : op === "<" ? c < 0 : c === 0;
    if (!holds) {
      return { ok: false, reason: `needs Keelson ${part}, and this is Keelson ${version}` };
    }
  }
  return { ok: true };
}
