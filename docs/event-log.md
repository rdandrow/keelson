# Event log: schema v0

Every instance writes one append-only event log (plan §3, seam 2). It is the record of
what the agent did and what Keelson decided, and the only source for the audit view
(step 3.10), the usage report (6.1) and any claim that a cost or quality feature worked
(`CLAUDE.md`, rule 6).

This page defines the format. The keeper writes the log (`src/event-writer.ts`, step 1.6):
a process outside the instance's container, appending to a directory the agent has no way
to. While an instance has no running keeper, the `keelson` command writes the lines about
it: that it was stopped or removed. The line format is defined
by [`schemas/event.v0.schema.json`](../schemas/event.v0.schema.json) (JSON Schema
2020-12), and `src/event-log.ts` checks lines against it.

## Format

- One log per instance, kept in the state store so it outlives the instance: in the local
  store, `~/.local/state/keelson/<owner id>/<project>/events/<instance>/log.jsonl`.
- UTF-8 text, **one JSON object per line**, each line ending in a newline. No line is
  ever changed or removed by Keelson while the instance exists.
- No object in a line has the same key twice, so a line reads the same way in every
  JSON parser. Objects and lists nest at most 64 deep.
- A whole-number field (`seq`, `redactions`, the token counts, `duration_ms`) is at
  most 9007199254740991 (2^53 - 1), the largest a JSON number holds exactly.
- **An unknown field or an unknown `type` is an error**, for the writer and for a
  reader. A line that doesn't match the schema is never written. A reader that meets
  one reports it and doesn't guess.
- A crash can cut the last line off. The next line starts below it, and what is left of
  it stays, for a reader to report.

## Common fields

Every event has these.

| Field | Required | Meaning |
|---|---|---|
| `v` | yes | The event schema version: `0` |
| `seq` | yes | The line's number within this instance's log, from 0, rising by 1. A gap means lines are missing |
| `ts` | yes | When the event was written, in UTC with milliseconds: `2026-12-14T09:30:00.000Z`. It must be a real date and time. The writer's clock, not the instance's |
| `instance` | yes | The instance's ID |
| `owner` | yes | The instance's owner, from the authenticated identity (plan D14): the owner's GitHub login, such as `octocat`. The account's numeric ID, not this field, is what access checks use (`docs/architecture.md`) |
| `type` | yes | One of the types below |
| `reason` | by type | Why, in words a person can read. Required where the tables below say so |
| `session` | no | The agent session the event belongs to, when there is one (step 1.4). The usage report groups by it |
| `redactions` | no | How many values in this line were redacted or cut (see **Redaction**). Absent when none were |

## Types

Each type adds its own fields. A field marked "yes" is required.

### `lifecycle`

Something happened to the instance itself (steps 1.3, 1.8, 2.3, 2.4, 3.7).

| Field | Required | Meaning |
|---|---|---|
| `action` | yes | `create`, `start`, `stop`, `pause`, `resume`, `save_work`, `restore_work` or `destroy` |
| `status` | yes | `ok` or `failed`. A `failed` event needs a `reason` |
| `project`, `backend`, `image`, `keelson` | no | On `create`: the manifest's `project.name`, the backend, the image digest that was run, and the Keelson version |

`save_work` comes before the `destroy` of an instance whose work was saved. `restore_work` is in
the new instance's log, with the old one's name in `reason`.

`reason` says what caused it when it wasn't the owner's command: an idle timeout, the
spending limit, a guardrail that stopped working. An `up` that fails after its instance
was made logs a `destroy` with the reason. `up` starts the agent's container only when the
`create` line is written.

### `tool_call`

The agent called a tool (step 1.6). The tool's output is never logged.

**This is the runtime's own report, made inside the instance**, so it is the agent's word,
as a `usage` event with the source `runtime` is. The agent can't change or remove a line,
but a program in the instance can send a report of a call that never happened, or start a
runtime that reports nothing. From step 3.1 the `gate` events are Keelson's own record. A
call that Claude Code finds invalid before running it (a tool that doesn't exist, an input
of the wrong shape) isn't reported.

| Field | Required | Meaning |
|---|---|---|
| `tool` | yes | The tool's name as the runtime reports it |
| `status` | yes | `ok`, `error`, or `refused` when the gate or the runtime didn't let it run |
| `call` | no | The runtime's ID for this call, which `gate` events for it repeat |
| `input` | no | The tool's input, after redaction. Claude Code cuts each value over 512 characters to its first 128 before Keelson sees it, except a shell command. For a refused call only a shell command is there. Left out, and counted in `redactions`, while the keeper has no credentials to look for |
| `duration_ms` | no | How long the call took |

### `gate`

A decision about an action (steps 3.1, 3.3, 3.4, 3.8). Every decision is logged,
including each `allow`.

| Field | Required | Meaning |
|---|---|---|
| `action` | yes | The action that was judged, as the policy names it (step 3.1 defines the names) |
| `decision` | yes | `allow`, `deny` or `ask` |
| `at` | yes | Where it was decided: `hook` (the `PreToolUse` hook), `broker`, `egress` (the proxy) or `push` (the quarantine repo's checks) |
| `reason` | yes | Why, including "the policy couldn't be read" when the gate failed closed |
| `rule` | no | The policy rule that decided it |
| `call` | no | The tool call it belongs to, when it came from one |
| `request` | with `ask` | The approval request it opened |

### `approval`

A request for the owner's answer, and the answer (step 3.5).

| Field | Required | Meaning |
|---|---|---|
| `request` | yes | The request's ID, the same on the `gate` event that opened it and on its answer |
| `state` | yes | `requested`, `approved`, `denied` or `timed_out` |
| `action` | yes | The action, as on the `gate` event |
| `action_digest` | yes | `sha256:` and the hash of the exact action the approval covers, so a changed action is a different request |
| `by` | with an answer | Who approved or denied it |

### `usage`

Tokens one model request used (steps 1.6, 3.7, 6.1). Prompts and responses are never
logged.

| Field | Required | Meaning |
|---|---|---|
| `model` | yes | The model's name |
| `input_tokens`, `output_tokens` | yes | |
| `cache_read_tokens`, `cache_write_tokens` | no | |
| `cost_usd` | no | The cost by Keelson's price table. Absent until step 3.7 adds the table |
| `prices` | with `cost_usd` | The version of the price table used |
| `source` | yes | `broker` when the broker counted it on a forwarded request. `runtime` when the tokens are the runtime's own report of one request, made inside the instance (`docs/runtime-claude-code.md`). Budgets count `broker` events only. One request can appear once from each source, so a report uses one source per instance and never adds the two. The runtime's own cost estimate isn't logged: `cost_usd` is always Keelson's |

### `model_choice`

Which model a session or sub-agent runs on, and why (step 6.4, after V1). Nothing writes
one before that: a manifest has no field for the model, and each `usage` event names the
one that was used.

| Field | Required | Meaning |
|---|---|---|
| `role` | yes | `lead` or `subagent` |
| `model` | yes | The model chosen |
| `reason` | yes | Why this model |
| `recommended` | no | What the recommender suggested, when the choice differs |

### `outcome`

How a piece of work ended, so cost can be compared with results (steps 1.4, 3.8, 6.5).

| Field | Required | Meaning |
|---|---|---|
| `kind` | yes | `run_finished` (a `keelson run` ended), `pr_opened`, `pr_merged` or `pr_closed` |
| `status` | no | `ok`, `failed` or `stopped_at_limit` |
| `ref` | no | What it refers to, such as the PR's URL |

### `log_error`

An event that couldn't be written as itself (see **Redaction**). It keeps the log
complete: the line count still shows that something happened.

| Field | Required | Meaning |
|---|---|---|
| `original_type` | yes | The type of the event it replaces |
| `reason` | yes | Why it couldn't be written |

## Examples

One valid line of each type:

```jsonl
{"v":0,"seq":0,"ts":"2026-12-14T09:30:00.000Z","instance":"sample-7f3a","owner":"octocat","type":"lifecycle","action":"create","status":"ok","project":"sample","backend":"docker","image":"sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945","keelson":"0.1.0"}
{"v":0,"seq":1,"ts":"2026-12-14T09:30:04.120Z","instance":"sample-7f3a","owner":"octocat","type":"model_choice","session":"s1","role":"lead","model":"claude-opus-5-5","reason":"configured in the project's settings"}
{"v":0,"seq":2,"ts":"2026-12-14T09:31:10.002Z","instance":"sample-7f3a","owner":"octocat","type":"gate","session":"s1","action":"shell","decision":"allow","at":"hook","rule":"shell.default","call":"toolu_01","reason":"runs inside the instance"}
{"v":0,"seq":3,"ts":"2026-12-14T09:31:10.950Z","instance":"sample-7f3a","owner":"octocat","type":"tool_call","session":"s1","tool":"Bash","call":"toolu_01","status":"ok","duration_ms":912,"input":{"command":"curl -H 'Authorization: Bearer [REDACTED:token]' https://registry.npmjs.org/left-pad"},"redactions":1}
{"v":0,"seq":4,"ts":"2026-12-14T09:31:12.300Z","instance":"sample-7f3a","owner":"octocat","type":"usage","session":"s1","model":"claude-opus-5-5","input_tokens":18234,"output_tokens":412,"cache_read_tokens":16000,"cost_usd":0.0421,"prices":"2026-12-01","source":"broker"}
{"v":0,"seq":5,"ts":"2026-12-14T09:40:00.000Z","instance":"sample-7f3a","owner":"octocat","type":"gate","session":"s1","action":"github.pr.open","decision":"ask","at":"broker","request":"r1","reason":"the policy asks before opening a PR"}
{"v":0,"seq":6,"ts":"2026-12-14T09:40:00.004Z","instance":"sample-7f3a","owner":"octocat","type":"approval","request":"r1","state":"requested","action":"github.pr.open","action_digest":"sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}
{"v":0,"seq":7,"ts":"2026-12-14T09:42:31.870Z","instance":"sample-7f3a","owner":"octocat","type":"approval","request":"r1","state":"approved","action":"github.pr.open","action_digest":"sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","by":"octocat"}
{"v":0,"seq":8,"ts":"2026-12-14T09:42:35.100Z","instance":"sample-7f3a","owner":"octocat","type":"outcome","session":"s1","kind":"pr_opened","status":"ok","ref":"https://github.com/example/sample/pull/12"}
{"v":0,"seq":9,"ts":"2026-12-14T09:43:00.000Z","instance":"sample-7f3a","owner":"octocat","type":"log_error","original_type":"tool_call","reason":"redaction failed"}
{"v":0,"seq":10,"ts":"2026-12-14T10:13:00.000Z","instance":"sample-7f3a","owner":"octocat","type":"lifecycle","action":"stop","status":"ok","reason":"idle for limits.idle_timeout (30m)"}
```

The model names, action names and IDs above are only examples. Step 3.1 defines the action
names.

## Redaction

Secrets never go into an event log (`CLAUDE.md`, rule 4). The log is also not a copy of
the work: it records that something happened, not the content that passed through.
`src/redact.ts` does what this section defines, and a test plants a secret in a tool call
in a real instance.

**Never put in an event at all:**

- a tool's output
- the prompts sent to the model and its responses
- the body of a request the broker forwards, or of its answer
- a credential the broker holds, in any form

**Done to every string in an event before the line is written**, in this order,
including `reason` and every string nested in a `tool_call`'s `input`:

1. **The instance's own credentials.** Each credential the broker holds for the
   instance is replaced wherever its exact value appears, plain, base64 (inside a longer
   encoded text too) or URL-encoded, with `[REDACTED:credential]`. So is the start of one
   in front of Claude Code's own cut. The agent should never have seen one, so a match is
   a sign that something leaked. A keeper that restarted has none to look for until the
   owner's next command, and logs calls without their input until then.
2. **Known secret formats.** Provider API keys and tokens, private key blocks,
   `Authorization` and `Cookie` header values with their scheme, and the password in a URL
   or after `curl -u`, are replaced with `[REDACTED:<kind>]`: `token`, `key` (a private key
   block) or `password`. The patterns are in `src/redact.ts`. Step 3.8 chooses a scanner for
   pushed commits, and the log uses the same one from then on.
3. **Values with secret-looking names.** In an assignment (`NAME=value`, `name: value`,
   `name := value`), JSON inside a string, an option (`--name value`) or an object key in
   a tool's input, whose name contains `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`,
   `CREDENTIAL` or `KEY` (in any case), the value is replaced with `[REDACTED:named]`.
   Nothing says whether a text is a command, JSON, YAML or a program, so where a value's
   end isn't certain this takes too much: the whole word in `NAME=value`, and the rest of
   the line, or of the quotes it is in, after `name: value` and a header. Two keys of an
   input that come out the same after this are both kept, the later one with `#2` behind
   it.
4. **Length.** A string longer than 1,024 characters is cut to its first 1,024, with
   `…[+N chars]` in place of the rest. This is what keeps file contents out of the
   log when a tool's input carries them.

Each replacement or cut adds one to the line's `redactions`.

**When it can't be done, nothing unredacted is written.** If redaction fails, or the
line is still longer than 32 KiB after a `tool_call`'s `input` is dropped (counted in
`redactions`), the writer writes a `log_error` event in its place. If even that can't
be written, nothing new starts: the broker refuses every request, `attach`, `run` and
`up --resume` refuse too, and `list` says why. A session already open goes on until step
3.7 pauses the instance. What was lost is logged as `log_error` lines once writing works
again, one for each type with how many there were. After a restart in between, one line with
the `original_type` `unknown` says that some are missing (the keeper marks that in a
file beside the log, as far as a full disk lets it).

**Known limits.** These are left as they are:

- The start of a URL's password stays when Claude Code's own cut of a long value falls
  inside the password, because the `@` that shows it was one is gone.
- A YAML block under a secret's name (`password: |`) stays, but for its `|`, when its lines
  end in a carriage return alone.
- A block's first line with a `#` comment and no line end behind it takes about 15 ms to
  read in a string of 16,000 characters, so a report full of them holds the keeper for about 4 seconds.
- `user[password]: value` and `user[password] = value` stay. Only `user[password]=value` is
  replaced: with a colon it is also how a link in Markdown is written.
- What follows an `@` in a URL's query stays when the colon behind the secret's name is
  written `%3A`.
- A URL's password stays when it holds a `/` that isn't encoded, which is how a path looks.
- A URL's password stays when it holds a quote with a space, a comma, a semicolon, a colon
  or a closing bracket behind it, or when the user name in front of it holds a quote.
- A URL's password stays when it is longer than 1,024 characters.
- In a URL with no port, the end of a secret in the query stays when the secret holds a colon,
  then a quote, an `@` and a space (`http://localhost?token=a:b'c@d e'`), or when a colon follows
  the `=` behind a name in `%5B` and `%5D`. With a port, it stays when a colon and a bracket follow
  the `=`, and the bracket closes on a later line.
- What follows an `@` in a query's secret stays when what is in front of it was replaced for its
  own format (`?token=ghp_...@def`).
- The end of a secret in a URL's query stays when the URL is in quotes and the secret holds
  another kind of quote with a comma, a semicolon, a `|`, a `&` or a closing bracket behind it, or
  two of `;`, `|` and `&` in a row (`"http://localhost?token=abc|;def"`). Outside quotes that is
  where a word ends.

Where a URL's password or query has a secret's name in it (`localhost:8080?api_key=...`),
what is between the host and the secret is replaced too, and the name is shown as `key` or
`authorization`: it could be part of a password.

Pattern matching misses secrets in unusual or encoded forms (see the threat model's
residual risks). The first defence is that credentials stay outside the instance
(step 1.5), so there is little for the agent to leak into its own log.

## How long logs are kept

- A log outlives its instance. `down` never deletes it.
- **Keelson deletes no log on its own in V1.** The usage report (6.1) and the
  comparison of cost with outcomes (6.5) read old logs, and a redacted log holds no
  work content.
- In a local store, the owner deletes a log by deleting its file. In a shared store,
  how long logs are kept is the team's choice, set in the team config (step 7.1) and
  enforced by the store, not by each member's machine.
- A log does hold the owner's identity, file paths and command lines. A team that must
  limit how long it keeps those sets its store's retention accordingly.

## Versions

`v` is on every line, so one log can be read after Keelson changes. A change that
makes a valid line invalid, or changes what a field means, gets a new number and a new
schema file. Keelson keeps reading the versions it has written, or `keelson migrate`
converts them (step 9.3). It refuses a version it doesn't know.

Step 1.6 wrote the first real logs, so in version 0 the common fields and the types it
writes (`lifecycle`, `tool_call`, `usage`, `outcome` and `log_error`) are fixed. A type
nothing writes yet (`gate`, `approval`, `model_choice`) may change in place until the step
that first writes it, named above, settles its fields. Each change goes through the schema
file and this page together.
