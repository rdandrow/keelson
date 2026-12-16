// The runtime an image carries: Claude Code, at one exact version. Keelson names the
// version, not the project, because the guardrails are checked against one version
// (docs/runtime-claude-code.md). Changing CLAUDE_CODE_VERSION means re-running that
// page's trials.
import type { Platform } from "./lock.ts";

export const CLAUDE_CODE_VERSION = "2.1.332";

// The fingerprint of the key that signs each release's checksum list, from
// https://code.claude.com/docs/en/setup ("Binary integrity and code signing"). The
// image build refuses a list signed by any other key (docker/fetch-runtime.sh).
export const SIGNING_KEY = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE";

export const RELEASES_URL = "https://downloads.claude.ai/claude-code-releases";

export function releaseManifestUrl(version: string): string {
  return `${RELEASES_URL}/${version}/manifest.json`;
}

// The release's name for each platform an image is built for.
const RELEASE_PLATFORM: Record<Platform, string> = { "linux/amd64": "linux-x64", "linux/arm64": "linux-arm64" };

export type ChecksumsResult = { ok: true; sha256: Record<Platform, string> } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reads the two checksums out of a release's checksum list (manifest.json). This
// copy came over HTTPS and its signature hasn't been checked: the image build checks
// the signature and that the signed list gives these same checksums.
export function releaseChecksums(manifestJson: string, version: string): ChecksumsResult {
  let data: unknown;
  try {
    data = JSON.parse(manifestJson);
  } catch {
    return { ok: false, error: "the checksum list isn't JSON" };
  }
  if (!isRecord(data) || data["version"] !== version) {
    return { ok: false, error: `the checksum list isn't for version ${version}` };
  }
  const platforms = data["platforms"];
  const found: Partial<Record<Platform, string>> = {};
  for (const [platform, name] of Object.entries(RELEASE_PLATFORM) as [Platform, string][]) {
    const entry = isRecord(platforms) && Object.hasOwn(platforms, name) ? platforms[name] : undefined;
    const checksum = isRecord(entry) ? entry["checksum"] : undefined;
    if (typeof checksum !== "string" || !/^[0-9a-f]{64}$/.test(checksum)) {
      return { ok: false, error: `the checksum list has no SHA-256 checksum for ${name}` };
    }
    found[platform] = checksum;
  }
  return { ok: true, sha256: found as Record<Platform, string> };
}
