// The files `keelson build` writes into a project image's build context (plan step
// 1.2). docker/project.Dockerfile copies them in; nothing from a manifest is pasted
// into a Dockerfile.
import { BROKER_PORT, GH_SOCKET, KEEPER_HOST, MODEL_PATH, PLACEHOLDER } from "./broker.ts";
import { REPORT_PORT } from "./keeper.ts";
import type { Manifest } from "./manifest.ts";

// Where things are in a project's image.
export const WORKSPACE = "/workspace";
export const PLUGIN_SEED = "/opt/keelson/plugins";
export const SETUP_SCRIPT = "/opt/keelson/setup.sh";
// Static tools for putting the guardrails back after setup has run as root.
export const TOOLBOX = "/opt/keelson/busybox";
export const MANAGED_SETTINGS = "/etc/claude-code/managed-settings.json";
// The agent's container's first process: it carries gh's socket to the keeper
// (docker/relay.c), and never ends.
export const RELAY = "/opt/keelson/relay";
export const RELAY_COMMAND = [RELAY, GH_SOCKET, KEEPER_HOST, String(BROKER_PORT)] as const;

// Where Claude Code sends its model requests: the keeper's broker, which puts the owner's
// key on each (plan step 1.5, docs/credentials.md). What it sends as its own credential is
// a placeholder. It is a token and not an API key, which a terminal session would ask
// about before using. An attached session takes these from a settings file only, never
// from its environment (docs/runtime-claude-code.md, section 6).
const MODEL = {
  ANTHROPIC_BASE_URL: `http://${KEEPER_HOST}:${BROKER_PORT}${MODEL_PATH}`,
  ANTHROPIC_AUTH_TOKEN: PLACEHOLDER,
};

// Variables for every Claude Code process in the image: no update path, no traffic
// to its publisher beyond model requests, and plugins from the seed only
// (docs/runtime-claude-code.md, sections 3 and 9).
const RUNTIME_ENV = {
  DISABLE_UPDATES: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
};

// Claude Code reports each tool call and model request to the keeper, which logs them
// (plan step 1.6; docs/runtime-claude-code.md, section 4). Without the tools' details a
// call has no input. The ones after that would otherwise be taken from the shell or the base
// image, and each can make reports arrive empty, cut, unreadable or not at all.
const REPORTS = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRICS_EXPORTER: "none",
  OTEL_TRACES_EXPORTER: "none",
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://${KEEPER_HOST}:${REPORT_PORT}/v1/logs`,
  OTEL_LOGS_EXPORT_INTERVAL: "1000",
  OTEL_LOG_TOOL_DETAILS: "1",
  OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT: "128",
  OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT: "4000000",
  OTEL_EXPORTER_OTLP_COMPRESSION: "none",
  OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: "none",
  OTEL_BLRP_MAX_QUEUE_SIZE: "2048",
  // A proxy named in a shell would be sent the reports too.
  NO_PROXY: `${KEEPER_HOST},localhost,127.0.0.1`,
  no_proxy: `${KEEPER_HOST},localhost,127.0.0.1`,
};

// Claude Code's managed settings file for the image: the one settings file nothing
// else overrides. They are set here and not as the image's environment, so a shell
// that unsets a variable doesn't change what Claude Code does.
export function managedSettings(manifest: Manifest): string {
  const settings = {
    env: {
      ...RUNTIME_ENV,
      ...REPORTS,
      ...MODEL,
      CLAUDE_CODE_PLUGIN_SEED_DIR: PLUGIN_SEED,
      // Without it a new instance's first headless run starts before its plugins load.
      CLAUDE_CODE_SYNC_PLUGIN_INSTALL: "1",
    },
    // Claude Code asks before it acts until plan step 3.7's conditions hold. Auto mode,
    // which answers most of its own questions, is what a terminal session starts in
    // unless it is turned off here.
    permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
    enabledPlugins: Object.fromEntries(manifest.agent.plugins.enabled.map((plugin) => [plugin, true])),
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

// gh's settings in the image: every request goes to the relay's socket, as plain HTTP
// with GitHub's name on it (docs/credentials.md, "How the agent calls them").
export function ghConfig(): string {
  return `http_unix_socket: ${GH_SOCKET}\nprompt: disabled\n`;
}

// A shell word that is exactly `text`.
function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// The script that fills the plugin seed, run in the build's tools stage. Each
// marketplace is added at its commit and each enabled plugin installed from them.
// It then checks what Claude Code recorded: one commit for every plugin, each of
// them a pinned one. A plugin kept outside its marketplace's repository has another
// commit, which no lock file field pins yet, so it is refused.
export function seedScript(marketplaces: readonly { github: string; commit: string }[], enabled: readonly string[]): string {
  const lines = [
    "#!/bin/sh",
    "# Written by keelson build. Installs the manifest's plugins into /seed.",
    "set -eu",
    "export CLAUDE_CONFIG_DIR=/tmp/keelson-seed-config CLAUDE_CODE_PLUGIN_CACHE_DIR=/seed",
    `export ${Object.entries(RUNTIME_ENV).map(([name, value]) => `${name}=${value}`).join(" ")}`,
    "mkdir -p /seed",
  ];
  for (const m of marketplaces) lines.push(`claude plugin marketplace add ${quote(`${m.github}#${m.commit}`)} --json`);
  for (const plugin of enabled) lines.push(`claude plugin install ${quote(plugin)} --json`);
  if (enabled.length > 0) {
    lines.push(
      `pinned=${quote(marketplaces.map((m) => m.commit).join(" "))}`,
      `recorded=$(grep -o '"gitCommitSha": *"[^"]*"' /seed/installed_plugins.json | grep -o '[0-9a-f]\\{40\\}' || true)`,
      `if [ "$(printf '%s\\n' "$recorded" | grep -c .)" -ne ${enabled.length} ]; then`,
      `	echo "keelson: expected ${enabled.length} installed plugin(s) with a commit recorded" >&2`,
      "	exit 1",
      "fi",
      "for commit in $recorded; do",
      '	case " $pinned " in',
      '		*" $commit "*) ;;',
      "		*)",
      '			echo "keelson: a plugin was installed at $commit, which isn\'t a marketplace commit from the lock file. A plugin kept outside its marketplace\'s repository isn\'t supported yet" >&2',
      "			exit 1",
      "			;;",
      "	esac",
      "done",
    );
  }
  lines.push('rm -rf "$CLAUDE_CONFIG_DIR"');
  return `${lines.join("\n")}\n`;
}

// The manifest's image.setup commands as one script, run in the checkout at build
// and kept in the image. Each command is the project's own shell, written as given.
export function setupScript(setup: readonly string[]): string {
  return ["#!/bin/sh", "# Written by keelson build from the manifest's image.setup.", "set -eu", `cd ${WORKSPACE}`, ...setup, ""].join(
    "\n",
  );
}
