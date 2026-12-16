---
name: design-step
description: Do one of Keelson's design-document steps (plan steps 0.6 architecture and 0.7 credentials, and any later step whose output is a page in docs/ that settles how a mechanism works or records what an outside tool does). Use before writing or revising docs/architecture.md, docs/credentials.md, docs/runtime-claude-code.md or docs/threat-model.md, and when a plan step says "confirm against the docs" or "decide".
---

A design step produces a page that later steps build on without re-checking it. So a
wrong line costs more here than in code, where a test would catch it. This is the
procedure steps 0.3 and 0.8 took, with what went wrong on the way. Use it with
`kit-dev:work-step`, whose branch, review and PR steps still apply; this replaces its
test-first step.

## 1. List the questions before reading anything

Write down each question the plan step asks, and for each one **which later step
depends on the answer and what a "no" would change there**. A question nobody depends
on is dropped. A dependent step with no question is a gap: add the question.

Split the list in two:

- **Facts** about a tool or a provider (does a hook run in this mode, how long does a
  token live). Section 2.
- **Decisions** that are the owner's (plan §6: where identity comes from, which
  credential types are accepted). Section 4.

## 2. Answer each fact with the strongest evidence there is

In order of strength. Record which one each answer rests on, in the page, next to the
answer:

1. **Tested**: a trial against the real tool, at a named version, on a named date.
2. **Docs**: the provider's own documentation, with the page linked and the sentence
   quoted.
3. **Help**: the tool's `--help` or its source.
4. **Unverified**: say so, and name the plan step that must test it before relying
   on it.

Rules that came from doing it:

- **Test what the design rests on, even when the docs answer it.** In 0.8 the docs
  said a setting made a failing hook block the call. A trial showed one failure it
  doesn't cover (malformed output with a success exit code). A trial also found a
  command that works headless though no doc says so.
- **Reading docs can be delegated; the conclusion can't.** Give a search agent the
  questions, and ask for a URL and a verbatim quote for each answer and "not found"
  where there is none. Then re-read the quotes for the answers the design rests on. An
  agent's summary of a long page can report a sentence as missing that is there, and
  the reverse.
- **Quote the whole description, and check every "can't".** A parameter's first
  sentence said a GitHub token could be limited to one repository; its second said
  the limit "will be ignored" when it can't apply, with no error. A rate limit was
  quoted from the page for another kind of app. And "Keelson can't revoke it" missed
  an endpoint that needs no secret. Read on to the end of each description you quote,
  say which page and product it is from, and search the provider's API reference
  before writing that something can't be done.
- **Say what the trial didn't cover.** 0.8's trials ran on a laptop as the user, not
  in a container with root-owned settings. The page says so, and names the step that
  repeats them where it matters.

## 3. Running a trial against Claude Code

- Ask the owner first: a trial run spends their usage. One question covers the batch.
- Work in a new Git repository in the scratchpad, never in this repo. Use
  `--setting-sources project` so your own settings and plugins don't load, a cheap
  model, `--output-format json`, `--max-budget-usd`, and `< /dev/null`.
- **Prove the outcome with a side effect, not with the model's report.** A command
  that creates a marker file shows whether a "blocked" call ran. The model's summary
  of what happened is a claim.
- **Make the trial's trigger specific.** A hook that refused any input containing a
  marker word refused the call that *started* the sub-agent, because the word was in
  its prompt, and the trial showed nothing about sub-agents. Match on the tool as
  well.
- **A refusal by the model is not a control.** Asked to overwrite a settings file,
  the model declined, and the trial looked like a pass. Told it was a test, it did
  it. Record the tool's behavior, and treat the model's caution as absent.
- Vary one thing per run, and run the variants in parallel.
- Afterwards, `claude purge -y <scratch repo>` removes the sessions the trials left
  under `~/.claude/projects/` (preview with `--dry-run`). Only ever purge a
  directory the trial created.

## 3b. A trial that makes no model request

What Claude Code loads at startup (plugins, skills, MCP servers, settings) can be
read without spending anything, so it needs no question to the owner. Step 1.2's
plugin trials ran this way.

- Give each run an empty `CLAUDE_CONFIG_DIR` in the scratchpad, a placeholder
  `ANTHROPIC_API_KEY`, and `ANTHROPIC_BASE_URL` on a loopback port with nothing
  listening. Nothing leaves the machine, and your own settings, plugins and sign-in
  aren't read.
- Run `claude -p hi --output-format stream-json --verbose --no-session-persistence`
  and read the `system/init` line: it names the plugins (with their paths), skills,
  tools and MCP servers. Lines before it matter too (`plugin_install`).
- The run then retries the dead port for minutes. Stop it with a time limit (macOS
  has no `timeout`: `perl -e 'alarm 25; exec @ARGV' claude ...`).
- `claude plugin ...` commands make no model request either, but write to the config
  directory: isolate it the same way.
- A fresh config directory behaves like a new instance's first run, which can differ
  from a second run on the same directory. Try both.

## 3a. A trial of something that needs a credential

Step 0.7's trials used no real credential, and still settled how three tools reach
a broker.

- **Put a stub where the service goes.** A few lines of Node on a local port or
  socket that logs each request and either answers itself or forwards without a
  credential to something public. It shows the paths, the headers and whether the
  tool accepts the route, which is what the design rests on.
- **Assume the tool sends every credential it can find.** Pointed at the stub with no
  API key, Claude Code sent the machine's own sign-in to it. Before a run, take away
  what the tool could find (its config directory, its environment variables, its
  keychain entry if it can be told not to look), keep the stub on the loopback
  address, log credentials as a short prefix and a length, and delete the log
  afterwards. Tell the owner if one was sent anyway.
- **A Unix socket's path is limited to about 100 characters,** and the scratchpad's
  is longer. Start the server and the client from the socket's directory and name it
  by a relative path.
- **Say what a stub can't show:** anything the real service decides, such as a
  permission or a refusal.

When a tool the design rests on isn't installed (Docker, for 0.6), say at the top of
the page that nothing was run, and give every such claim to the first step that
builds the part.

## 4. Decisions

For each one, bring the owner a recommendation with its cost and the alternative, in
the form plan §6 uses (question, recommendation, decision). Ask once, with every
decision the step needs, after the facts are in: an answer often depends on one.
Record the answer and its date in §6. Never write a decision into a page as settled
before the owner has made it; write it as the recommendation.

## 5. Write the page

- Start with what the page is for and the version and date it describes.
- A summary table first: question, answer, which step it changes.
- Then the detail, with the evidence label on each claim.
- **What this changes**: one entry per dependent step. Make the same change in the
  plan's step, in the same commit, so the step can be built from the plan alone.
- **Still unverified**: a table of what and which step tests it. State whether any of
  it blocks the next phase (Phase 0's exit asks exactly that).
- Refer to plan steps by bare number (`3.2`). `scripts/doc-steps.test.ts` fails when
  a page it lists names a step the plan doesn't have. Add a new design page to its
  `PAGES` list, and keep other `N.M` numbers out of the page or write them so they
  aren't read as steps (a version has three parts, an amount has a `$`).
- No private names, and no paths from this machine (`scripts/check.sh` refuses both).

## 6. Make the other pages agree

A new fact usually changes the threat model. For each finding ask: is this a threat
with no row, a row whose defence just got weaker, or a residual risk? Then
`git grep -n` each term the page settles (a file path, a setting, a step number)
across `docs/`, `README.md`, `CLAUDE.md` and `.claude/project-profile.md`, and fix
every place that pointed at the question as open.

## 7. Review

`/code-review` at `medium` when the branch changes only documents, `high` when it
also adds a test or code (`CLAUDE.md`, **Before opening a PR**, step 4). The PR's
test plan lists each trial, what it showed, and what was left unverified.
