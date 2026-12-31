// Claude Code sessions inside an instance (plan steps 1.4 and 1.7): how one is opened,
// run with nobody watching, ended, measured and saved. The scripts here run in the
// agent's container by the image's own static shell (TOOLBOX), because a project's image
// may have any shell or none of these tools. What they print is the agent's word: it is
// read as data and never run.
import type { AnyPart, Backend, Labels } from "./backend.ts";
import { TOOLBOX, WORKSPACE } from "./image.ts";
import { escapeText } from "./schema.ts";
import { validKey, type StateStore } from "./state-store.ts";
import { Failure, firstLine } from "./tools.ts";

const CLAUDE = "/usr/local/bin/claude";

// Claude Code's own files, and the directory it keeps this checkout's conversations in:
// the path with everything but letters and digits as "-"
// (docs/runtime-claude-code.md, section 6).
const COMMON = `
b=${TOOLBOX}
config=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}
history=$config/projects
here=$history/${WORKSPACE.replaceAll(/[^A-Za-z0-9]/g, "-")}
# Every Claude Code process, however it was started: a terminal that closes leaves its
# process running, with no terminal anyone can open again.
running() {
	for p in /proc/[0-9]*; do
		if [ "$($b readlink "$p/exe" 2>/dev/null)" = ${CLAUDE} ]; then echo "\${p#/proc/}"; fi
	done
}
# A run that hasn't started Claude Code yet: it is still this shell, named by its $0.
starting() {
	for p in /proc/[0-9]*; do
		if $b tr '\\0' '\\n' < "$p/cmdline" 2>/dev/null | $b grep -qx keelson-run; then echo "\${p#/proc/}"; fi
	done
}
# Asks each to end, which lets it finish writing, and ends what is left after 5 seconds.
end_all() {
	kill -9 $(starting) 2>/dev/null
	kill $(running) 2>/dev/null
	n=0
	while [ -n "$(running)" ] && [ $n -lt 50 ]; do $b sleep 0.1; n=$((n + 1)); done
	kill -9 $(running) 2>/dev/null
	true
}
# The conversation written to last. Claude Code's own --continue passes over headless
# ones. A new ID after /clear is found too, which a record of Keelson's own would miss.
latest() { $b ls -t "$here" 2>/dev/null | $b grep -m1 -E '^[0-9a-f-]{36}\\.jsonl$' | $b sed 's/\\.jsonl$//'; }
cd ${WORKSPACE} || exit 1
`;

// The words after the script are its $0, which names it in a process list, and its
// arguments.
const script = (name: string, body: string, ...args: string[]) => [TOOLBOX, "sh", "-c", `${COMMON}${body}`, `keelson-${name}`, ...args];

export const SHELL = ["sh", "-c", "if command -v bash >/dev/null; then exec bash; else exec sh; fi"];

// Opens the latest conversation, or a new one, on the owner's terminal. One process
// writes to a conversation at a time, so an earlier one is ended first.
export const openSession = (fresh: boolean) =>
  script(
    "open",
    `
if [ -n "$(running)" ]; then
	echo "keelson: ending the session that was still open in this instance" >&2
	end_all
fi
id=
[ "$1" = new ] || id=$(latest)
exec ${CLAUDE} \${id:+--resume "$id"}
`,
    fresh ? "new" : "latest",
  );

export const endSessions = () => script("end", "end_all\n");

// What a run with nobody to ask may do until the gate exists (plan Phase 3): read, and
// change files in the checkout. Claude Code also lets it write its own memory directory,
// whatever is allowed here (docs/runtime-claude-code.md, section 6). No shell: Claude Code's built-in list of commands that
// need no approval isn't published, and it lets `docker ps` connect to whatever
// DOCKER_HOST names (docs/runtime-claude-code.md, section 6). --tools doesn't cover MCP
// tools, and a repository's own MCP servers start in a headless run without asking, so
// both are shut separately. A call outside this is refused at once, never left waiting.
const HEADLESS = [
  "--print", "--output-format", "json", "--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob,Edit,Write", "--allowedTools", `Edit(/${WORKSPACE}/**)`,
  "--disallowedTools", "mcp__*", "--strict-mcp-config",
];

export interface RunLimits {
  maxTurns: number;
  maxSeconds: number;
}

// The busybox timer's number is a C int.
const LONGEST = 2 ** 31 - 1;
const BUSY = 75;
const NO_CONVERSATION = 76;

// Runs one task, given on its input, to its end. The timer is in the instance, so a run
// ends on time when the owner's machine or terminal is gone. Claude Code has none.
export const runTask = (limits: RunLimits, resume: boolean) =>
  script(
    "run",
    `
[ -z "$(running)" ] || exit ${BUSY}
seconds=$1; mode=$2; shift 2
if [ "$mode" = latest ]; then
	id=$(latest)
	[ -n "$id" ] || exit ${NO_CONVERSATION}
	set -- "$@" --resume "$id"
fi
exec $b timeout -k 10 "$seconds" ${CLAUDE} "$@"
`,
    String(Math.min(limits.maxSeconds, LONGEST)), resume ? "latest" : "new", ...HEADLESS, "--max-turns", String(limits.maxTurns),
  );

const UNITS = { s: 1, m: 60, h: 3600 } as const;

// Reads the run limits an instance was made with. They come from the base branch's
// manifest through its labels, never from the checkout, which the agent can edit.
export function runLimits(labels: Labels): RunLimits {
  const time = /^([1-9][0-9]{0,5})([smh])$/.exec(labels.runMaxTime);
  if (!/^[1-9][0-9]{0,15}$/.test(labels.runMaxTurns) || time === null) {
    throw new Failure(`${escapeText(labels.instance)} has no usable run limits, so nothing runs in it unwatched. It may be from an older Keelson: make a new instance`);
  }
  return { maxTurns: Number(labels.runMaxTurns), maxSeconds: Number(time[1]) * UNITS[time[2] as keyof typeof UNITS] };
}

export type Outcome =
  // Claude Code reported an end: what it said last, and the tools it was refused.
  | { kind: "ended"; ok: boolean; text: string; refused: string[]; turns: boolean; session?: string }
  | { kind: "time" | "stopped" | "busy" | "no-conversation" }
  | { kind: "failed"; why: string };

// Reads how a run ended. `seconds` is how long it took.
export function readOutcome(r: { code: number; stdout: string; stderr: string }, seconds: number, limits: RunLimits): Outcome {
  if (r.code === BUSY) return { kind: "busy" };
  if (r.code === NO_CONVERSATION) return { kind: "no-conversation" };
  let result: Record<string, unknown> | undefined;
  try {
    const data: unknown = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");
    if (typeof data === "object" && data !== null) result = data as Record<string, unknown>;
  } catch {
    // Ended before it could report, or printed something else.
  }
  if (result?.["type"] === "result") {
    const denials = Array.isArray(result["permission_denials"]) ? (result["permission_denials"] as { tool_name?: unknown }[]) : [];
    return {
      kind: "ended",
      ok: r.code === 0 && result["subtype"] === "success" && result["is_error"] !== true,
      text: typeof result["result"] === "string" ? result["result"] : "",
      refused: [...new Set(denials.map((d) => String(d?.tool_name)))],
      turns: result["subtype"] === "error_max_turns",
      ...(typeof result["session_id"] === "string" && result["session_id"] !== "" ? { session: result["session_id"] } : {}),
    };
  }
  // 143 and 137: ended by a signal, from the timer, another command or the owner.
  if (r.code === 143 || r.code === 137) return { kind: seconds >= limits.maxSeconds ? "time" : "stopped" };
  return { kind: "failed", why: escapeText(firstLine(r.stderr) || firstLine(r.stdout)) || `it ended with code ${r.code} and said nothing` };
}

// The size of a session's context before its first turn, in tokens: what Claude Code
// itself counts for `/context`, to three digits, with no model request. It isn't the
// first request's input tokens, which also hold the prompt. The repository's MCP servers
// aren't started for it: nobody has been asked about them. `/context` in a headless run
// isn't documented, so it is behind this one call, and an unexpected answer is
// `undefined` (docs/runtime-claude-code.md, section 5).
export async function measureContext(id: string, backend: Backend): Promise<number | undefined> {
  const r = await backend.exec(id, "agent", script("context", `exec $b timeout -k 5 60 ${CLAUDE} --print /context --output-format json --no-session-persistence --strict-mcp-config < /dev/null\n`));
  const outcome = readOutcome(r, 0, { maxTurns: 1, maxSeconds: 60 });
  return outcome.kind === "ended" && outcome.ok ? parseContext(outcome.text) : undefined;
}

export function parseContext(text: string): number | undefined {
  const m = /^\*\*Tokens:\*\* ([0-9]+(?:\.[0-9]+)?)([km]?) \/ /m.exec(text);
  if (m === null) return undefined;
  return Math.round(Number(m[1]) * { "": 1, k: 1e3, m: 1e6 }[m[2] as "" | "k" | "m"]);
}

// Claude Code's first start on a machine walks through a set-up that also checks it can
// reach its publisher, and stops a terminal session when it can't: an instance never
// can. This is the mark that set-up is done, with the one that the checkout is trusted.
// Neither is documented (tested; section 6).
// An image's own file is added to, not replaced.
export async function skipFirstStart(id: string, backend: Backend): Promise<void> {
  const file = "f=${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json\n";
  const read = await backend.exec(id, "agent", script("settings", `${file}[ ! -e "$f" ] || $b cat "$f"\n`));
  let settings: unknown;
  try {
    settings = JSON.parse(read.stdout.trim() || "{}");
  } catch {
    // Said below, as for anything else that isn't an object.
  }
  if (read.code !== 0 || typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Failure(`can't prepare Claude Code in ${id}: the image's own .claude.json can't be read`);
  }
  // It would also ask, at the first terminal session, whether the checkout is to be
  // trusted. The owner said so by making an instance of it (decided 2026-12-30), and
  // every tool call is still asked about.
  const projects = plainObject((settings as { projects?: unknown }).projects);
  const prepared = { ...settings, hasCompletedOnboarding: true, projects: { ...projects, [WORKSPACE]: { ...plainObject(projects[WORKSPACE]), hasTrustDialogAccepted: true } } };
  const r = await backend.exec(id, "agent", script("prepare", `${file}$b cat > "$f"\n`), `${JSON.stringify(prepared)}\n`);
  if (r.code !== 0) throw new Failure(`can't prepare Claude Code in ${id}: ${escapeText(firstLine(r.stderr))}`);
}

const plainObject = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

// Every object of an instance's sessions is under this.
export const sessionPrefix = ({ ownerId, project, instance }: Labels) => `${ownerId}/${project}/sessions/${instance}/`;
const HISTORY = "history/";
// They are read into memory, as text a third longer than they are, and a string has a
// limit of its own (about 512 MB).
const MOST_BYTES = 256 * 2 ** 20;
const TOO_LARGE = 77;
const CONTEXT = "context.json";

export async function saveContext(labels: Labels, tokens: number, store: StateStore): Promise<void> {
  await store.put(`${sessionPrefix(labels)}${CONTEXT}`, Buffer.from(`${JSON.stringify({ tokens })}\n`));
}

export async function savedContext(labels: Labels, store: StateStore): Promise<number | undefined> {
  const bytes = await store.get(`${sessionPrefix(labels)}${CONTEXT}`);
  if (bytes === undefined) return undefined;
  try {
    const { tokens } = JSON.parse(bytes.toString("utf8")) as { tokens?: unknown };
    return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
  } catch {
    return undefined;
  }
}

// Whether any conversation of an instance is saved.
export const hasSessions = async (labels: Labels, store: StateStore) => (await store.list(`${sessionPrefix(labels)}${HISTORY}`)).length > 0;

// Copies the instance's conversations to the owner's store, each as one object named by
// its ID: its file and those in the directory beside it, by name. The agent can make any
// file there, so no name of its choosing becomes a key, and no archive it could shape is
// unpacked. Links are left behind, and so is all else that isn't a conversation
// `openSession` could open, such as Claude Code's own memory (plan step 4.2).
//
// A conversation that is no longer in the instance stays saved: Claude Code deletes old
// ones itself, and the owner's are theirs to delete (plan D30).
export async function saveSessions(labels: Labels, backend: Backend, store: StateStore, at: { part: AnyPart; path?: string } = { part: "agent" }): Promise<void> {
  const r = await backend.exec(labels.instance, at.part, script(
    "save",
    `
here=\${2:-$here}
[ -d "$here" ] || exit 0
cd "$here" || exit 1
ids() {
	for f in *.jsonl; do
		id=\${f%.jsonl}
		case $id in *[!0-9a-f-]*) continue ;; esac
		[ \${#id} = 36 ] && [ -f "$f" ] && echo "$id"
	done
}
# Runs a command on a conversation's files. Their names are handed over whole, since one
# may hold a line break. Most have no directory, which find calls an error.
each() { id=$1; shift; $b find "./$id.jsonl" "./$id" -type f -exec "$@" {} + 2>/dev/null; true; }
size=$(for id in $(ids); do each "$id" $b stat -c %s; done | $b awk '{ n += $1 } END { printf "%.0f", n }')
[ "$size" -le "$1" ] || exit ${TOO_LARGE}
for id in $(ids); do
	echo "$id"
	# A file that can't be read whole leaves a line that isn't base64.
	each "$id" $b sh -c 'for f; do
		printf "%s" "$f" | $0 base64 -w 0; printf " "
		$0 base64 -w 0 "$f" || printf "!"
		echo
	done' $b
done
`,
    String(MOST_BYTES), ...(at.path === undefined ? [] : [at.path]),
  ));
  if (r.code === TOO_LARGE) {
    throw new Failure(`the conversations in ${labels.instance} are over ${MOST_BYTES / 2 ** 20} MB, which is more than Keelson saves. Delete some in it (keelson attach --shell ${labels.instance}, then ~/.claude/projects)`);
  }
  if (r.code !== 0) throw new Failure(`can't read the conversations in ${labels.instance}: ${escapeText(firstLine(r.stderr))}`);
  const found = new Map<string, Record<string, string>>();
  let id = "";
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    if (CONVERSATION.test(line)) {
      found.set((id = line), {});
      continue;
    }
    const [, name, data] = /^([A-Za-z0-9+/]+=*) ([A-Za-z0-9+/]*=*)$/.exec(line) ?? [];
    const files = found.get(id);
    if (name === undefined || data === undefined || files === undefined) throw new Failure(`the conversations in ${labels.instance} couldn't be read whole, so none were saved`);
    const path = Buffer.from(name, "base64").toString("utf8").slice(2);
    if (ownFile(id, path)) files[path] = data;
  }
  for (const [name, files] of found) {
    // One deleted since it was listed.
    if (files[`${name}.jsonl`] !== undefined) await store.put(`${sessionPrefix(labels)}${HISTORY}${name}.json`, Buffer.from(`${JSON.stringify(files)}\n`));
  }
}

// Where conversations are, as the "copy" part of an instance says it.
export async function sessionDirectory(id: string, backend: Backend): Promise<string> {
  const r = await backend.exec(id, "copy", script("where", 'echo "$here"\n'));
  if (r.code !== 0 || !r.stdout.startsWith("/")) throw new Failure(`can't tell where ${id} keeps its conversations: ${escapeText(firstLine(r.stderr))}`);
  return r.stdout.trimEnd();
}

const CONVERSATION = /^[0-9a-f-]{36}$/;
const ownFile = (id: string, path: string) => validKey(path) && (path === `${id}.jsonl` || path.startsWith(`${id}/`));

// Puts one instance's saved conversations into another, where `openSession` finds the
// latest. The new instance has no file of the agent's yet, so a path can't lead through
// a link.
export async function restoreSessions(from: Labels, to: string, backend: Backend, store: StateStore): Promise<void> {
  const prefix = `${sessionPrefix(from)}${HISTORY}`;
  for (const key of await store.list(prefix)) {
    const id = key.slice(prefix.length).replace(/\.json$/, "");
    const files = JSON.parse(String(await store.get(key))) as Record<string, string>;
    // Its own last time, or every one would be from now and none the latest.
    const time = String(lastTime(Buffer.from(files[`${id}.jsonl`] ?? "", "base64")));
    for (const [path, data] of Object.entries(files)) {
      if (!ownFile(id, path)) throw new Failure(`${escapeText(key)} in the state store holds a file that isn't its own: ${escapeText(path)}`);
      const command = script("restore", `f=$here/$1\n$b mkdir -p "$($b dirname "$f")" && $b base64 -d > "$f" && $b touch -d "@$2" "$f"\n`, path, time);
      const r = await backend.exec(to, "agent", command, data);
      if (r.code !== 0) throw new Failure(`can't put the conversations back in ${to}: ${escapeText(firstLine(r.stderr))}`);
    }
  }
}

// When a conversation was last written to, in seconds, by its own entries.
function lastTime(bytes: Buffer): number {
  const last = bytes.toString("utf8").match(/"timestamp":"[0-9T:.Z-]+"/g)?.at(-1);
  const time = Date.parse(last?.slice(13, -1) ?? "");
  return Number.isNaN(time) ? 0 : Math.floor(time / 1000);
}
