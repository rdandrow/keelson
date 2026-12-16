import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CLAUDE_CODE_VERSION, releaseChecksums, releaseManifestUrl, SIGNING_KEY } from "./runtime.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);

function list(edit: (m: any) => void = () => {}): string {
  const m = {
    version: "2.1.332",
    platforms: {
      "darwin-arm64": { binary: "claude", checksum: "c".repeat(64) },
      "linux-x64": { binary: "claude", checksum: A, size: 1 },
      "linux-arm64": { binary: "claude", checksum: B, size: 1 },
      "linux-x64-musl": { binary: "claude", checksum: "d".repeat(64) },
    },
  };
  edit(m);
  return JSON.stringify(m);
}

test("the two Linux checksums are read from a release's checksum list", () => {
  assert.deepEqual(releaseChecksums(list(), "2.1.332"), { ok: true, sha256: { "linux/amd64": A, "linux/arm64": B } });
});

test("a list for another version, or one that isn't a list, is refused", () => {
  assert.deepEqual(releaseChecksums(list(), "2.1.333"), { ok: false, error: "the checksum list isn't for version 2.1.333" });
  assert.deepEqual(releaseChecksums("<html>", "2.1.332"), { ok: false, error: "the checksum list isn't JSON" });
  for (const text of ["null", "[]", '"2.1.332"']) assert.equal(releaseChecksums(text, "2.1.332").ok, false, text);
});

test("a missing or malformed checksum is refused, for either platform", () => {
  const bad: ((m: any) => void)[] = [
    (m) => { delete m.platforms["linux-x64"]; },
    (m) => { delete m.platforms["linux-arm64"]; },
    (m) => { delete m.platforms; },
    (m) => { m.platforms = []; },
    (m) => { m.platforms["linux-x64"] = A; },
    (m) => { m.platforms["linux-arm64"].checksum = B.slice(1); },
    (m) => { m.platforms["linux-arm64"].checksum = `${B}0`; },
    (m) => { m.platforms["linux-x64"].checksum = A.toUpperCase(); },
    (m) => { m.platforms["linux-x64"].checksum = 7; },
  ];
  for (const edit of bad) {
    const r = releaseChecksums(list(edit), "2.1.332");
    assert.ok(!r.ok && /has no SHA-256 checksum for linux-(x64|arm64)$/.test(r.error), JSON.stringify(r));
  }
  // A platform named like something every object has isn't found by accident.
  assert.equal(releaseChecksums(JSON.stringify({ version: "2.1.332", platforms: {} }), "2.1.332").ok, false);
});

test("the pinned version is the one docs/runtime-claude-code.md describes", () => {
  const page = readFileSync(new URL("../docs/runtime-claude-code.md", import.meta.url), "utf8");
  assert.ok(page.includes(`It describes **Claude Code ${CLAUDE_CODE_VERSION}, checked on`), "the page's version line names the pin");
  assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(releaseManifestUrl("1.2.3"), "https://downloads.claude.ai/claude-code-releases/1.2.3/manifest.json");
  // The fingerprint as published, 40 hex digits. A change here is a change of trust.
  assert.equal(SIGNING_KEY, "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE");
});
