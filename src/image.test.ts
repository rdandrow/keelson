import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { managedSettings, seedScript, setupScript } from "./image.ts";
import { validateManifest, type Manifest } from "./manifest.ts";

function manifest(extra = ""): Manifest {
  const r = validateManifest(
    `version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: https://github.com/example/sample\nruntime: claude-code\nimage:\n  base: node:24-bookworm\n${extra}`,
    "0.1.0",
  );
  assert.ok(r.ok, JSON.stringify(r));
  return r.manifest;
}

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

// Runs a script with `claude` replaced by a stand-in that logs its arguments and
// writes what the seed would hold. Returns the exit code, the log and stderr.
function runSeed(script: string, installed: string): { code: number | null; calls: string[]; stderr: string } {
  const prelude = `
log=$(mktemp); seed=$(mktemp -d); export KEELSON_TEST_LOG=$log
claude() { printf '%s\\n' "$*" >> "$log"; }
mkdir() { :; }
rm() { :; }
grep() { if [ "$#" -ge 3 ] && [ "$3" = /seed/installed_plugins.json ]; then command grep "$1" "$2" "$seed/installed_plugins.json"; else command grep "$@"; fi; }
cat > "$seed/installed_plugins.json" <<'JSON'
${installed}
JSON
`;
  const body = script.replace("#!/bin/sh\n", "");
  const r = spawnSync("sh", ["-c", `${prelude}\n(${body})\ncode=$?\ncat "$log"\nexit $code`], { encoding: "utf8" });
  return { code: r.status, calls: r.stdout.split("\n").filter(Boolean), stderr: r.stderr };
}

test("managed settings turn off updates, prompt-free mode and auto mode, and enable exactly the manifest's plugins", () => {
  const m = manifest("agent:\n  plugins:\n    marketplaces:\n      - github: example/plugins\n    enabled:\n      - one@plugins\n      - two@plugins\n");
  assert.deepEqual(JSON.parse(managedSettings(m)), {
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://keeper:4318/v1/logs",
      OTEL_LOGS_EXPORT_INTERVAL: "1000",
      OTEL_LOG_TOOL_DETAILS: "1",
      OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT: "128",
      OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT: "4000000",
      OTEL_EXPORTER_OTLP_COMPRESSION: "none",
      OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: "none",
      OTEL_BLRP_MAX_QUEUE_SIZE: "2048",
      NO_PROXY: "keeper,localhost,127.0.0.1",
      no_proxy: "keeper,localhost,127.0.0.1",
      // Model requests go to the keeper's broker, with a placeholder for a credential.
      ANTHROPIC_BASE_URL: "http://keeper:8080/model",
      ANTHROPIC_AUTH_TOKEN: "keelson-placeholder",
      DISABLE_UPDATES: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      CLAUDE_CODE_PLUGIN_SEED_DIR: "/opt/keelson/plugins",
      CLAUDE_CODE_SYNC_PLUGIN_INSTALL: "1",
    },
    permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
    enabledPlugins: { "one@plugins": true, "two@plugins": true },
  });
  assert.deepEqual(JSON.parse(managedSettings(manifest())).enabledPlugins, {});
});

test("the seed script adds each marketplace at its commit, then installs each plugin", () => {
  const script = seedScript([{ github: "example/plugins", commit: COMMIT }], ["one@plugins", "two@plugins"]);
  const installed = JSON.stringify({ plugins: { a: [{ gitCommitSha: COMMIT }], b: [{ gitCommitSha: COMMIT }] } }, null, 2);
  const r = runSeed(script, installed);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls, [
    `plugin marketplace add example/plugins#${COMMIT} --json`,
    "plugin install one@plugins --json",
    "plugin install two@plugins --json",
  ]);
  assert.match(script, /^export CLAUDE_CONFIG_DIR=\/tmp\/keelson-seed-config CLAUDE_CODE_PLUGIN_CACHE_DIR=\/seed$/m);
  assert.match(script, /^export DISABLE_UPDATES=1 /m);
});

test("the seed script stops when a plugin's recorded commit isn't a pinned one, or one is missing", () => {
  const script = seedScript([{ github: "example/plugins", commit: COMMIT }], ["one@plugins", "two@plugins"]);
  const other = COMMIT.replace(/^0/, "f");
  const elsewhere = runSeed(script, JSON.stringify({ plugins: { a: [{ gitCommitSha: COMMIT }], b: [{ gitCommitSha: other }] } }, null, 2));
  assert.equal(elsewhere.code, 1);
  assert.match(elsewhere.stderr, new RegExp(`installed at ${other}, which isn't a marketplace commit`));
  const missing = runSeed(script, JSON.stringify({ plugins: { a: [{ gitCommitSha: COMMIT }] } }, null, 2));
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /expected 2 installed plugin\(s\) with a commit recorded/);
  const none = runSeed(script, "{}");
  assert.equal(none.code, 1);
});

test("with no plugins the seed script only makes the empty seed", () => {
  const r = runSeed(seedScript([], []), "{}");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls, []);
});

test("the setup script runs the manifest's commands in order, in the checkout, and stops at a failure", () => {
  const script = setupScript(["npm ci", "npm run build"]);
  assert.equal(script, "#!/bin/sh\n# Written by keelson build from the manifest's image.setup.\nset -eu\ncd /workspace\nnpm ci\nnpm run build\n");
  const body = setupScript(["echo one", "false", "echo two"]).replace("cd /workspace\n", "");
  const r = spawnSync("sh", ["-c", body], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "one\n");
  assert.equal(setupScript([]), "#!/bin/sh\n# Written by keelson build from the manifest's image.setup.\nset -eu\ncd /workspace\n");
});

test("the generated scripts pass ShellCheck, when it is installed", (t) => {
  if (spawnSync("shellcheck", ["--version"]).status !== 0) return t.skip("ShellCheck isn't installed");
  for (const script of [seedScript([{ github: "example/plugins", commit: COMMIT }], ["one@plugins"]), seedScript([], []), setupScript(["npm ci"])]) {
    const r = spawnSync("shellcheck", ["-"], { input: script, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
  }
});
