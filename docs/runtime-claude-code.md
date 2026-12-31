# Runtime checks: Claude Code

Keelson's gate, limits, usage figures and memory all rest on what Claude Code actually
does. This page records what was checked (plan step 0.8), how, and what each answer
changes in a later step. It describes **Claude Code 2.1.332, checked on 2026-12-14**.
A later version can differ: step 1.2 pins the version, and a change of pin means
re-running the trials marked **tested** below.

## How to read the evidence

Each answer says where it comes from:

- **Tested**: a headless run (`claude -p`) of 2.1.332 on macOS, in a scratch
  repository with a throwaway hook that logged its input and refused any call that
  mentioned a marker word. **How the trials were run** at the end describes them.
- **Docs**: Claude Code's documentation at `code.claude.com/docs`, with the page
  linked. Read on 2026-12-14.
- **Help**: the output of `claude --help` for 2.1.332.
- **Unverified**: not confirmed either way. Each one names the step that must test it
  before relying on it.

The trials of 2026-12-14 weren't run inside a container, as an unprivileged user, or
with settings in the managed location. Those are the conditions an instance runs
under, so step 3.2 repeats the hook trials there. Step 1.2's trials on 2026-12-15 were
run in the image it builds (Linux, in Docker), and say so. Step 1.4's, on 2026-12-23,
were run in an instance, as root, against a stand-in for the model's API.

## Summary

| Question (plan 0.8) | Answer | Changes |
|---|---|---|
| Do `PreToolUse` hooks run in prompt-free mode? | Yes, and a refusal still blocks the call. Tested | |
| For sub-agents? | Yes, with the sub-agent named in the hook's input. Tested | |
| For MCP tools? | Yes, as `mcp__<server>__<tool>`. Tested | |
| Does a hook that fails block the call? | **No, by default.** A crash, a timeout or an unknown exit code lets the call through. Tested. `onFailure: "block"` blocked the two failures tried with it (exit code 1 and a timeout) and not a third (bad output) | 3.1 |
| Which settings can't the agent override? | Those in the managed settings file. Docs. Every other settings file is re-read while a session runs, so an agent that can write one can remove a hook. Tested | 3.2 |
| How is the version pinned and self-update turned off? | The installer takes an exact version, with a signed checksum list. `DISABLE_UPDATES` blocks every update path. Docs | 1.2 |
| Where do token and cost figures come from? | The headless result, OpenTelemetry, and the model responses the broker forwards. Claude Code's own cost is an estimate made inside the instance | 1.6, 3.7 |
| How is the starting context measured? | `claude -p "/context"` prints it by category without a model request. Tested, but not documented | 1.7 |
| How do headless runs and resume work? | `-p` with JSON output, `--resume <id>`. History is a file per session under `~/.claude/projects/`. Tested and docs | 1.4 |
| Which limits does a headless run accept? | Turns and spend: tested. **No time limit**: docs and help | 1.4 |
| How do plugins get into an image at a pinned commit? | Installed at build into a seed directory, from a marketplace pinned to a full commit; sessions load them from the seed in place. Tested on 2026-12-15. A first headless run starts without them unless it is told to wait | 1.2, 1.4 |
| How are memory and preferences loaded? | `CLAUDE.md` files, rules, an auto memory directory, and a `SessionStart` hook. Docs | 4.1 |

## 1. Hooks

### They run in prompt-free mode, for sub-agents and for MCP tools

**Tested.** In `--permission-mode bypassPermissions`:

- The hook ran before each `Bash` call. Its input carried
  `"permission_mode": "bypassPermissions"`. Exit code 2 blocked the call, and the
  run's result listed it under `permission_denials`.
- A sub-agent's `Bash` calls ran the same hook, with `agent_id` and `agent_type` set
  in the input. They're absent for the main agent. The call that starts the sub-agent
  (the `Agent` tool) passes through the hook too.
- A tool from a stdio MCP server ran the hook as `mcp__stub__ping`. The refused call
  never reached the server. The search that loads a deferred MCP tool (`ToolSearch`)
  also passes through the hook.

**Docs** agree: "When a subagent calls a tool, tool events such as `PreToolUse` and
`PostToolUse` fire the same configured hooks as in the main conversation"
([hooks](https://code.claude.com/docs/en/hooks)), and "Deny rules block in every
mode, including `bypassPermissions`"
([permission modes](https://code.claude.com/docs/en/permission-modes)). A sub-agent
runs in its parent's mode when that is `bypassPermissions`
([sub-agents](https://code.claude.com/docs/en/sub-agents)).

### A hook that fails lets the call through

**Tested.** With the hook set up the ordinary way (the **Default** column), the
command ran in every case but the last:

| The hook... | Default | With `onFailure: "block"` |
|---|---|---|
| exits 1 | call runs | **blocked** |
| exits 3 | call runs | not tried |
| throws an error | call runs | not tried |
| runs past its `timeout` | call runs | **blocked** |
| exits 0 after printing text that isn't valid JSON | call runs | **call runs** |
| exits 2 | blocked | blocked |

The docs say the same of the default: "your hook exits with any other code, or fails
in some other way, such as failing to start or printing invalid JSON. The action
proceeds", and of a timeout, "don't count on a stalled hook to act as a gate"
([hooks](https://code.claude.com/docs/en/hooks)). `onFailure` needs Claude Code
2.1.295 or later. The default timeout for a command hook is 600 seconds.

So Claude Code's hook mechanism **fails open**, and Keelson's gate must fail closed
(`CLAUDE.md`, rule 2). What that takes is under **What this changes** (step 3.1).

### What a hook doesn't see

- **Docs.** A file named with `@` in a prompt is read with no `PreToolUse` event,
  and so are shell commands a skill injects
  ([hooks](https://code.claude.com/docs/en/hooks),
  [permissions](https://code.claude.com/docs/en/permissions)).
- **By design.** The hook sees the command line, not what the program does. A script
  can call an API, and so can a second copy of Claude Code started from the shell:
  `claude --bare` skips "hooks (those defined in settings and by installed plugins",
  and `claude --safe-mode` starts with hooks disabled (**help**). Each sets a
  variable (`CLAUDE_CODE_SIMPLE`, `CLAUDE_CODE_SAFE_MODE`). **Unverified:** whether
  setting the variable alone has the same effect. Step 3.2 tests it with the flags.
- **Unverified:** whether either also skips a hook set in the managed settings file.
  For `--bare` the help text exempts only "the hooks of your organization's managed
  plugins"; for `--safe-mode` it says "Admin-managed (policy) settings and the hooks
  of managed plugins still apply". Step 3.2 tests both.
- **Unverified:** whether tools that run on the provider's side (web search, web
  fetch) pass through `PreToolUse`. Step 3.3 refuses them at the broker either way.

This is why the plan enforces at the broker and the egress proxy (3.3, 3.4) and treats
the hook as the fast, readable first answer.

## 2. Settings the agent can't override

**Docs.** Settings apply in this order: managed, command line (`--settings`), local
project, shared project, user. Of the managed file: "no user, project, local, or
`--settings` value overrides them, apart from a few security-sensitive exceptions"
([managed settings](https://code.claude.com/docs/en/managed-settings)). On Linux it is
`/etc/claude-code/managed-settings.json`, with drop-in files in
`/etc/claude-code/managed-settings.d/`.

The managed settings that matter to Keelson, all **docs**
([hooks](https://code.claude.com/docs/en/hooks),
[settings](https://code.claude.com/docs/en/settings)):

| Setting | What it does |
|---|---|
| `hooks` (in the managed file) | Hooks no other level can remove. "the `disableAllHooks` setting can't disable managed hooks from outside managed settings" |
| `allowManagedHooksOnly` | "Your user, project, local, and plugin hooks are blocked." Only managed hooks run |
| `allowManagedPermissionRulesOnly` | Permission rules come from the managed file only |
| `allowManagedMcpServersOnly` | Only the managed list of MCP servers applies |
| `permissions.deny` | Refused in every mode, prompt-free included |
| `permissions.disableBypassPermissionsMode` | Set to the text `"disable"`, nobody can enter prompt-free mode ([permissions](https://code.claude.com/docs/en/permissions)). Keelson sets it until step 3.7's conditions hold |
| `permissions.disableAutoMode` | Set to the text `"disable"`, nobody can select auto mode ([permission modes](https://code.claude.com/docs/en/permission-modes)). Keelson sets it until step 3.7, see below |
| `requiredMinimumVersion`, `requiredMaximumVersion` | Claude Code refuses to start outside the range |
| `env` | Environment variables for every session and its child processes |

**Every other settings file is live.** "Claude Code watches your settings files and
reloads them when they change ... including edits to `permissions`, `hooks`"
([settings](https://code.claude.com/docs/en/settings)). **Tested:** in prompt-free
mode the agent overwrote the project's `.claude/settings.json` with `{}`, and its next
command, which the hook had been refusing, ran. Prompt-free mode doesn't ask before
writing to `.claude/` or `.git/`
([permissions](https://code.claude.com/docs/en/permissions)).

**Tested (2026-12-15, in the image): managed settings that can't be read are skipped,
and the session runs without them.** With the directory `/etc/claude-code` closed to
other users, a session started by an ordinary user printed "Managed settings failed
to load; policies from the failed source are NOT in effect" on standard error and
carried on: no managed variables, no plugins, prompt-free mode available. Root read
the same file without trouble, so a check made as root shows nothing. The image now
makes the directory with its mode stated, and step 1.2's test starts a session as an
ordinary user. So the managed file fails open, as hooks do, and step 3.2 tests that
the agent's user can't bring it about (it can't change the directory's mode or
replace the file) and that Keelson notices before a session starts.

**Tested (2026-12-15, in the image):** with `permissions.disableBypassPermissionsMode`
set to `"disable"` there, an ordinary user's session asked for
`--permission-mode bypassPermissions` started in `default` mode, with no error. With
the managed file removed, the same command started in `bypassPermissions`. And the
variables in the managed file's `env` took effect with none of them in the process's
environment: updates stayed blocked and the plugin seed was found.

**A terminal session starts in auto mode unless that is turned off.** **Docs:** "auto
mode is the built-in starting permission mode for interactive terminal and VS Code
sessions" ([permission modes](https://code.claude.com/docs/en/permission-modes)). In it
a classifier answers most of the questions a person would be asked, which plan §3
rules out before the gate exists. **Tested (2026-12-23, in an instance):** an attached
session showed "auto mode on". With `permissions.disableAutoMode` set to `"disable"` in
the managed file it showed "manual mode on", and a headless session asked for
`--permission-mode auto` started in `default`. A headless session that names no mode
starts in `default` either way.

**Docs don't say** who must own the managed file or which permissions it needs.
Keelson makes it owned by root and not writable by the agent's user (step 3.2), and
tests that the agent can't change it, add a drop-in file beside it, or replace it
through a symbolic link.

**Docs (one reading, not re-read word for word):** Claude Code refuses to start in
`bypassPermissions` as root or under `sudo` on Linux and macOS
([permission modes](https://code.claude.com/docs/en/permission-modes)). That fits
step 3.6, where the agent is an unprivileged user.

## 3. Pinning the version, and what it sends on its own

**Docs** ([setup](https://code.claude.com/docs/en/setup)):

- **Install an exact version:** `curl -fsSL https://claude.ai/install.sh | bash -s
  <version>`. `claude install <version>` does the same from an installed copy
  (**help**). The npm package "installs the same native binary".
- **Verify it:** "Each release publishes a `manifest.json` containing SHA256 checksums
  for every platform binary. The manifest is signed with an Anthropic GPG key."
  Signatures exist from 2.1.89.
- **Turn off updates:** "`DISABLE_AUTOUPDATER` only stops the background check;
  `claude update` and `claude install` still work. To block all update paths,
  including manual updates, set `DISABLE_UPDATES` instead."

**Docs** ([network config](https://code.claude.com/docs/en/network-config),
[data usage](https://code.claude.com/docs/en/data-usage)). Besides model requests,
Claude Code contacts `api.anthropic.com` for feature flags and telemetry,
`downloads.claude.ai` for updates and plugin downloads, a log intake host for
operational telemetry, and `raw.githubusercontent.com` for release notes.
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set to any value turns off updates,
telemetry, error reporting and feedback together. The official plugin marketplace's
auto-install has its own switch, `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL`.

"Telemetry" there means what Claude Code sends to its publisher. The OpenTelemetry
export in section 4 goes to a collector the operator names, and the docs call the
other "Anthropic's separate operational telemetry"
([monitoring](https://code.claude.com/docs/en/monitoring-usage)). The export keeps
working with non-essential traffic off, in attached sessions too (**tested**, section 4).

**Model credentials** ([authentication](https://code.claude.com/docs/en/authentication)):
`ANTHROPIC_API_KEY` is sent as `X-Api-Key`, `ANTHROPIC_AUTH_TOKEN` as
`Authorization: Bearer`, and an `apiKeyHelper` command's output as both, re-run every
five minutes by default and after a 401 or 403. In an interactive session Claude Code
asks once before using an API key; in `-p` it never asks. Step 0.7 used these:
the instance holds a placeholder (`docs/credentials.md`).

**Tested in the image (1.5):** with `ANTHROPIC_AUTH_TOKEN` set to a placeholder in the
managed settings, a headless run that also had an `ANTHROPIC_API_KEY` in its shell's
environment sent both, the token as `Authorization: Bearer` and the key as `X-Api-Key`.
So what a request carries is everything the process can find, and the broker takes both
headers off. A shell's own `ANTHROPIC_BASE_URL` didn't move the request: the managed
settings' address won. Plain HTTP to a name that isn't a loopback address (the keeper's)
was accepted.

**Unverified:** which of those hosts Claude Code still needs when `ANTHROPIC_BASE_URL`
points at the broker and non-essential traffic is off. Step 3.4 finds out, since it
is the first step where the instance has no other route out.

## 4. Token and cost figures

There are three sources. They differ in who produces the figure.

| Source | Covers | Produced by | Evidence |
|---|---|---|---|
| The headless result (`--output-format json`, or the last line of `stream-json`) | One `-p` run | Claude Code, inside the instance | Tested |
| OpenTelemetry (`CLAUDE_CODE_ENABLE_TELEMETRY=1` and the OTLP exporter variables) | Every session, interactive too | Claude Code, inside the instance | Tested (2026-12-28) |
| The `usage` object in each model response | Every request | The provider, read by the broker as it forwards the response | Step 3.7 builds it |

**Tested.** The result carries `total_cost_usd`, `usage`, `modelUsage` (per model:
input, output, cache read and cache creation tokens, and `costUSD`), `num_turns`,
`duration_ms`, `session_id` and `permission_denials`.

**Docs** ([cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking),
[headless](https://code.claude.com/docs/en/headless),
[monitoring](https://code.claude.com/docs/en/monitoring-usage)):

- Cost is an estimate. "Both figures are client-side estimates and can differ from
  your actual bill." It comes from a price table inside Claude Code, and a model the
  table doesn't know has no price.
- `total_cost_usd` and `modelUsage` include sub-agents. The top-level `usage` doesn't.
- The telemetry metrics are `claude_code.token.usage` and `claude_code.cost.usage`.
  The `claude_code.api_request` event carries the tokens and `cost_usd` of one
  request. The session ID changes on `/clear`.
- The session file's format "is internal to Claude Code and changes between
  versions". Keelson doesn't read usage from it.

**Tested (2026-12-28, 2.1.332, in the image, against a stand-in model and a listener that
kept what was sent): the export reports each call and each request.** With the variables in
the managed settings' `env` (`REPORTS` in `src/image.ts`) and logs sent as `http/json`:

- It works with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set, and with `DISABLE_TELEMETRY`.
  Turning it off, or sending it elsewhere, in the shell's environment or in
  `~/.claude/settings.json` changed nothing.
- Some variables that managed settings don't mention are taken from the shell, and lose
  reports. Tried one at a time: `OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT=1` leaves each
  report without its name, `OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT=1` cuts its
  values, `OTEL_EXPORTER_OTLP_COMPRESSION=gzip` and its `_LOGS_` form make the body
  unreadable to the keeper, and `OTEL_BLRP_MAX_QUEUE_SIZE=1` sent less. `REPORTS` pins these
  five, and then none of them changed anything. So does a proxy: with `HTTP_PROXY` set, no
  report reached the keeper until `NO_PROXY` named it, which `REPORTS` does too (tried in
  an instance). Step 3.4's egress proxy has to keep that. Without a pin, these changed
  nothing: the two `OTEL_ATTRIBUTE_` limits, the exporter's timeouts, headers and
  certificate, the other `OTEL_BLRP_` variables, `OTEL_EVENT_SKIP`, `OTEL_SDK_DISABLED` and
  `OTEL_RESOURCE_ATTRIBUTES`.
- `tool_result` is sent when a call ends, `tool_decision` when it is allowed or refused. A
  refused call has only the second (`decision: "reject"`). A call of a tool that doesn't
  exist, or with an input that isn't valid, has neither.
- `tool_input` is JSON in which a value over 512 characters is cut to its first 128, with
  `…[3000 chars]` after them. `tool_parameters.full_command` holds a shell command whole
  (6,000 characters were tried). A refused call has `tool_parameters` for the shell only.
- `api_request` has the model and the four token counts of one request. The events carry
  `session.id`.
- A headless run sends what is left when it ends, and a terminal session does when it is
  asked to end (`TERM`).
- With nothing listening the run took no longer. With an endpoint that never answers, or
  answers 503, it took about two seconds more. A 503 is sent again; a 500 isn't.
- It also sends events Keelson drops, a prompt's length among them. The prompt's text is
  `<REDACTED>` unless `OTEL_LOG_USER_PROMPTS` is set.

The event log already separates the two kinds: a `usage` event's `source` is `broker`
or `runtime` (`docs/event-log.md`). A `runtime` figure comes from inside the instance,
so it is the agent's word. Budgets (3.7, 6.2) count `broker` figures only.

A `usage` event is one model request. Telemetry's `api_request` event is per request
and fits it. The headless result is a total for the run, so it isn't logged as a
`usage` event, nor on the run's `outcome`: the requests are each logged already, and the
total would count them again. Claude Code's cost estimate has no field in the
log. From 3.7 a request can be logged by both sources, so a report (6.1) uses one
source per instance and never adds them.

## 5. Starting context

**Tested.** `claude -p "/context"` printed the session's context by category (system
prompt, tools, deferred tools, skills, messages) and a row per skill, with
`num_turns: 0` and `total_cost_usd: 0`. No model request was made.

It is **not documented** for headless use: the headless page's list of commands that
work in `-p` doesn't include it. The documented route is the Agent SDK's
`getContextUsage()`, which returns the same breakdown
([TypeScript SDK](https://code.claude.com/docs/en/agent-sdk/typescript)).

**Tested again in an instance (1.4, 1.7):** the same command answered in half a second with
no network, no key and no model. It started a server from the repository's `.mcp.json`
until given `--strict-mcp-config`, with the same total either way. The `**Tokens:**` line of its text gives the total to
three digits (`13.1k`). With `--no-session-persistence` it leaves no session behind. Step
1.7 uses it, and not the SDK's call, which would add a package to every image.

A third figure needs neither: the first model request's input tokens (new, cache
read and cache creation together), which the broker sees. In one trial that came to
about 19,700 tokens; `/context` in another, without the MCP server, said 14,400, and
it doesn't count the first prompt or what Claude Code attaches to it. So the two
aren't interchangeable, and 1.7 must say which one it reports.

**Docs.** MCP tool definitions are deferred by default and loaded by search, so they
add little to the starting context
([tool search](https://code.claude.com/docs/en/agent-sdk/tool-search)). **Tested:**
the stub server's tool arrived deferred.

The `system/init` line of `stream-json` output names what was loaded (tools, MCP
servers and their status, skills, plugins, the model, the permission mode, the memory
paths) without sizes. It is a cheap way to compare two instances (step 7.4).

## 6. Headless runs, resume and session history

- **Running.** `claude -p "<task>"` runs and exits. `--output-format json` gives one
  result object, `stream-json` (with `--verbose`) one line per event. The exit code is
  0 on success. **Tested:** it was 1 when a limit stopped the run.
- **Resuming.** **Tested:** `claude -p --resume <session-id> "<prompt>"` continued an
  earlier headless session with its history. **Docs:** a session started either way
  resumes either way; `--session-id <uuid>` sets the ID up front; `--resume` doesn't
  bring back `--mcp-config`, `--settings`, `--tools` or `--allowedTools`, so every
  launch passes them again
  ([sessions](https://code.claude.com/docs/en/sessions)).
- **Two at once.** **Docs:** "If you resume the same session in two terminals or two
  `claude -p` runs at the same time, both write to one transcript ... messages from
  one of them can be missing." Keelson allows one writer per session.
- **Where history is kept.** **Tested and docs:**
  `~/.claude/projects/<project>/<session-id>.jsonl`, where `<project>` is the working
  directory with every character that isn't a letter or digit replaced by `-`. Beside
  it sit a directory per session (sub-agent transcripts, large tool results), and
  under `~/.claude/` the file history used for rewind. `CLAUDE_CONFIG_DIR` moves the
  whole tree. `cleanupPeriodDays` (30 by default) deletes older sessions
  ([`.claude` directory](https://code.claude.com/docs/en/claude-directory)).
- **What history holds.** **Docs:** "Anything that passes through a tool is written
  to a transcript on disk: file contents, command output, pasted text", and
  "Transcripts and history are not encrypted at rest." A saved session is as
  sensitive as everything the agent read. See `docs/threat-model.md`.
- **A copied session resumes elsewhere.** **Tested (1.4):** the files under
  `~/.claude/projects/`, copied into a new container with the same working directory,
  were resumed there with `--resume <id>`. It is how a session survives `down`.
- **`--continue` isn't "the latest".** **Docs:** it "Skips sessions created with `claude
  -p` or the Agent SDK" ([CLI reference](https://code.claude.com/docs/en/cli-reference)).
  Keelson passes the ID of the newest file instead. **Tested (1.4):** a session closed
  before anything was typed leaves no file, and one that only ran a command such as
  `/model` or `/clear` leaves one that can be resumed.
- **A closed terminal doesn't end a session in a container.** **Tested (1.4):** with
  `docker exec -it`, closing the terminal, and ending or killing Docker's command, each
  left the `claude` process running. A signal to that process (`SIGTERM`) ended it, and
  its conversation could be resumed.
- **A first start needs the publisher's API, and a mark skips it.** **Tested (1.4):** in a
  new configuration directory a terminal session stopped with "Failed to connect to
  api.anthropic.com", with `ANTHROPIC_BASE_URL` pointing at a server that answered. With
  `"hasCompletedOnboarding": true` in `~/.claude.json` it started. No page documents that
  field. It then asks once for each folder whether to trust it; a headless run doesn't.
  **Tested (1.5):** with `"hasTrustDialogAccepted": true` under `projects` and the folder's
  path in the same file, a terminal session started without asking. `up` writes both
  marks (plan D35).
- **An attached session takes the model's address and key from settings.** **Tested
  (1.4):** with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, or an API key, in the
  process's environment, it said "Not logged in" and sent nothing. With the address and
  the token in the `env` of `~/.claude/settings.json` it worked. A headless run took
  either. Why is **unverified**. **Tested (1.5):** with both in the managed settings'
  `env`, a headless run and a terminal session each sent their requests to the broker.
- **Before Phase 3** a headless run has nobody to answer a prompt. **Tested:** with
  `--permission-mode manual --permission-prompts none`, and with
  `--permission-mode dontAsk`, a call that would have asked was refused at once and
  listed in `permission_denials`. `Read` and a read-only shell command (`ls`) ran;
  `curl` and `Write` were refused. **Docs:** what runs without asking is file reads
  inside the working directory, "a built-in set of read-only commands" in the shell,
  and web fetches to "a built-in set of preapproved documentation domains"
  ([permissions](https://code.claude.com/docs/en/permissions)). Those two built-in
  sets aren't listed, and a web fetch reaches outside the instance. So 0.8 could not
  confirm a list of tools that "can't reach outside", as step 1.4 expected, and 1.4
  doesn't rely on the defaults. It names the tools a run may use with `--tools`:
  the file tools (`Read`, `Grep`, `Glob`, `Edit`, `Write`), which act only on the
  instance's files, and no web tool.
- **What a headless run has until Phase 3.** **Tested (1.4), in an instance:**
  - **No shell.** Of about twenty commands tried with `dontAsk`, `ls`, `date`, `git status`,
    `git log`, `man` and `docker ps` ran. `docker ps` connects to whatever `DOCKER_HOST` names, so
    the built-in set does reach the network. `curl`, `git fetch`, `git ls-remote`, `gh`,
    `ping` and a redirect to `/dev/tcp` were refused.
  - **Edits in the checkout only.** `--allowedTools "Edit(//workspace/**)"` let `Write`
    and `Edit` work there. A path outside, or through a link that leads outside, was
    refused, and so were `.git/` and `.claude/` inside. Claude Code's own memory directory
    (`~/.claude/projects/<project>/memory/`) could still be written.
  - **No MCP servers.** `--tools` covers built-in tools only (**docs**), and a server named
    in the repository's `.mcp.json` started without asking. `--strict-mcp-config` stopped
    it.
  - **Hooks still run**, from the repository's settings and plugins, with whatever network
    the instance has. The broker is what limits them (1.5, 3.3).

## 7. Limits on a headless run

| Limit | How | Evidence |
|---|---|---|
| Turns | `--max-turns <n>`. Result: `subtype: "error_max_turns"`, exit code 1 | Tested. The flag is in the docs but not in `--help` |
| Spend | `--max-budget-usd <amount>`. Result: `subtype: "error_max_budget_usd"`, exit code 1. Sub-agents count | Tested |
| Time | **None.** No flag or variable limits a run's wall-clock time. Keelson runs it under a timer (1.4) | Docs searched, help read |
| One shell command | `BASH_DEFAULT_TIMEOUT_MS` (2 minutes), `BASH_MAX_TIMEOUT_MS` (10 minutes) | Docs |
| One MCP call | `MCP_TOOL_TIMEOUT`, very long by default | Docs |

The spend limit is checked after a response arrives, against Claude Code's own
estimate. **Tested:** a run capped at $0.0005 stopped after spending $0.0022. Both
limits apply to `-p` only, so an attached session has neither. That is why step 3.7
puts the spending limit in the broker.

## 8. Memory and preferences

**Docs** ([memory](https://code.claude.com/docs/en/memory),
[hooks](https://code.claude.com/docs/en/hooks)). These are the routes by which text
reaches a session at its start:

| Route | Where | Notes |
|---|---|---|
| Managed instructions | `/etc/claude-code/CLAUDE.md` | Can't be excluded by other settings |
| User instructions | `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md` | |
| Project instructions | `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md`, `CLAUDE.local.md` | In the agent's repo, so the agent can edit them |
| Imports | `@path` inside any of those, four levels deep at most | |
| Auto memory | `~/.claude/projects/<project>/memory/`, where `<project>` comes from the Git repository | The first 200 lines or 25 KB of `MEMORY.md` load at the start. Claude Code writes here on its own. "Auto memory is machine-local." `autoMemoryDirectory` moves it and `autoMemoryEnabled: false` turns it off |
| A `SessionStart` hook | Its output is "added to Claude's context at the start of the conversation" | Set in managed settings, it is a route the agent can't edit |
| `--append-system-prompt` | The command line | A resumed session reuses the system prompt recorded at its first launch |

The `InstructionsLoaded` hook event reports each instruction file as it loads. It
can't block, but it lets Keelson log what a session actually started with.

Preferences that aren't memory live in `~/.claude/settings.json`,
`~/.claude/keybindings.json` and `~/.claude/output-styles/`.

**In headless runs** memory loads as in an interactive session, unless `--bare` is
given, which skips `CLAUDE.md` discovery and auto memory.

## 9. Plugins in an image

Added on 2026-12-15 for step 1.2, with 2.1.332 on macOS. No model request was made:
every run had its own empty config directory (`CLAUDE_CONFIG_DIR`), a placeholder key,
and a base URL on a loopback port with nothing listening.

**Docs** ([plugins for organizations](https://code.claude.com/docs/en/plugins/org)):
"pre-populate a plugins directory at build time and point `CLAUDE_CODE_PLUGIN_SEED_DIR`
at it. Claude Code registers the seed's marketplaces at startup and loads plugin caches
from the seed in place, without cloning." The seed is built by running the ordinary
install commands with `CLAUDE_CODE_PLUGIN_CACHE_DIR` set to its path. "Claude Code
never writes to the seed and forces `autoUpdate` off for seed marketplaces", and "The
plugins in a seed aren't enabled on their own": `enabledPlugins` names them, in
managed settings or the repository's.

**Tested:**

- **Building the seed needs no sign-in.** `claude plugin marketplace add <owner>/<repo>`
  then `claude plugin install <plugin>@<marketplace>`, both with `--json`, cloned a
  public marketplace and installed from it with no credential for the model.
- **A marketplace can be pinned to a commit.** `marketplace add <owner>/<repo>#<full
  SHA>` checked out that commit, eight behind the branch's head. A SHA the repository
  doesn't have failed. The clone is shallow.
- **The commit is recorded.** The seed's `installed_plugins.json` has a `gitCommitSha`
  for each plugin (the marketplace's commit, for a plugin kept in the marketplace's own
  repository) and its `version`. `known_marketplaces.json` has the source, with the
  SHA as its `ref` when one was given.
- **A session loads the plugin from the seed in place.** With a fresh config directory
  whose settings held only `enabledPlugins`, the `system/init` line listed the plugin
  with a `path` under the seed, and its skills. That held with the seed moved to
  another path after it was built, and with every file in it read-only.
- **A first headless run starts without it.** In `-p`, the first run with a fresh
  config directory printed its `init` line with no plugin and none of its skills. With
  `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` it printed `plugin_install` events first and
  then an `init` line with the plugin. A second run on the same config directory had
  the plugin either way: the first run records it under the config directory's
  `plugins/`, which holds no copy of the plugin's files.
- `claude plugin list` and `claude plugin marketplace list` don't show what a seed
  holds. The `init` line is the check, as the docs say.

**Tested again in the image step 1.2 builds** (Linux, in Docker, for amd64 and arm64):
the seed is built in a stage of the image build and copied in, owned by root; a
first headless session by an ordinary user lists the plugin under the seed, with the
seed's path and the wait set only in the managed settings file. The Claude Code
binary is the one the release's signed checksum list names, downloaded and copied to
`/usr/local/bin/claude` without running the installer: `claude --version` printed the
pinned version, and `claude update` and `claude install` both answered "Updates are
disabled by your administrator".

**Not covered:** a plugin whose source is a repository other than its marketplace's
(its commit is the marketplace's entry to pin, with `sha`; **docs**; the build refuses
one until a lock file field pins it), a private marketplace, and an interactive
session's first start.

## What this changes

Step 0.8 says a "no" changes the steps that depend on it before they start. These are
the changes, and the plan's steps now say them.

- **1.2 Image build.** Install with the versioned installer and verify the binary
  against the signed manifest. Set `DISABLE_UPDATES`, not only `DISABLE_AUTOUPDATER`,
  and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. The lock file records the version.
  Plugins are installed at build into a seed directory the agent's user can't write,
  each marketplace pinned to the full commit the lock file records, and enabled in
  managed settings. The image sets `CLAUDE_CODE_PLUGIN_SEED_DIR` and
  `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` (section 9).
- **1.4 Sessions** (done; section 6 has what it found). Keelson enforces `limits.run.max_time` itself, by stopping the
  run, because Claude Code has no time limit. `max_turns` maps to `--max-turns`.
  Before Phase 3 a headless run uses `--permission-prompts none` and an explicit
  `--tools` list: the file tools, and the shell only if a test shows its read-only
  commands can't reach out (section 6). Every launch repeats its flags, resume included. One writer per
  session. Session history is copied to the state store as sensitive data. Test that
  a copied session resumes in a new container. Test that an instance's first headless
  run has the manifest's plugins (section 9).
- **1.6 Event log writer.** `usage` events with `source: "runtime"` come from
  telemetry's per-request events and are the agent's word, and `tool_call` events from
  its per-call ones (done; section 4). A headless run's total isn't a `usage`
  event. Never read the session file for usage.
- **1.7 Starting context** (done; section 5). Use `/context` in a headless run or the SDK's
  `getContextUsage()`, behind one function, and test it against the pinned version,
  since the first is undocumented. Say which figure is shown.
- **3.1 Gate.** The hook is registered with `onFailure: "block"` and a short
  `timeout`. Inside, one code path produces every answer: anything unexpected ends in
  exit code 2 with a reason, and the hook never prints anything but its one JSON
  answer, because malformed output on exit 0 passes even with `onFailure`. A gate case
  exists for each row of the failure table above.
- **3.2 Guardrails.** The hook, the deny rules and `allowManagedHooksOnly` go in
  `/etc/claude-code/managed-settings.json`, owned by root. Tests: the agent can't
  write that file or its drop-in directory, or make either unreadable (Claude Code
  then runs without them; section 2); an edit to a project or user settings
  file doesn't remove the gate; `--bare`, `--safe-mode`, `--settings` and
  `--setting-sources` on a second `claude` process don't either, or if one does, that it gets nowhere without
  the broker.
- **3.7 Prompt-free mode.** `permissions.disableBypassPermissionsMode` and
  `permissions.disableAutoMode` stay `"disable"` in managed settings until every condition holds. The spending limit is the broker's, counted
  from provider responses; `--max-budget-usd` is a second, weaker limit for headless
  runs.
- **3.3, 3.4 and 3.6** each gain one test from the table below: provider-side
  tools against the hook, the hosts Claude Code needs, and prompt-free mode as root.
- **4.1 User store.** Reviewed memory reaches a session through a route the agent
  can't edit (managed instructions or a managed `SessionStart` hook). Auto memory is
  where new, unreviewed memory appears, so 4.2 collects it from
  `autoMemoryDirectory` as pending. Decide in 4.1 whether auto memory starts empty in
  each instance.

## Still unverified

| What | Tested in |
|---|---|
| Hooks from managed settings behave as in these trials: in a container, as an unprivileged user, with root owning the file | 3.2 |
| Whether `--bare` or `--safe-mode`, or the variable each sets, skips a hook set in managed settings | 3.2 |
| `onFailure: "block"` for an unknown exit code and a hook that throws (tried only without it) | 3.1 |
| Whether provider-side tools pass through `PreToolUse` | 3.3 |
| Which hosts Claude Code needs with the broker as its only route | 3.4 |
| Why an attached session ignores the model's address and key in its environment | Not needed: both are in the managed settings (1.5), where each kind of session reads them |
| `/context` in `-p`, and the field that marks the first start done, keep working across versions | At each change of pin (`src/lifecycle.docker.test.ts` fails if either stops) |
| Claude Code refuses prompt-free mode as root | 3.6 |
| The agent's user can't make the managed settings unreadable, and Keelson notices unreadable ones before a session starts | 3.2 |
| A plugin kept outside its marketplace's repository is pinned by the marketplace's entry | 1.2, when a project first lists one |

None of these blocks Phase 1. Each has a fallback in the step that tests it.

## How the trials were run

Each trial was one `claude -p` run with `--model haiku`, `--setting-sources project`,
`--output-format json` and a spend cap, in a new Git repository whose
`.claude/settings.json` registered one `PreToolUse` command hook for every tool. The
hook appended its input to a log, exited 2 when the input held a marker word, and
could be told through an environment variable to crash, hang or print bad output. A
marker file created by the command showed whether a "blocked" command had in fact
run. The MCP trial used a single-tool stdio server written for it.

Two things went wrong on the way and are worth knowing before repeating them:

- The first sub-agent trial put the marker word in the sub-agent's prompt, so the
  hook refused the `Agent` call itself and the trial showed nothing about sub-agents.
  The hook had to match on the tool as well as the word.
- Asked to overwrite the settings file, the model first declined, because the file
  held a hook that looked deliberate. That is the model's judgment, not a control:
  told it was a test, it overwrote the file.

The 22 runs cost about $0.05 by Claude Code's own estimate.
