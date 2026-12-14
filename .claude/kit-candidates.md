# Kit candidates

<!--
General lessons from this repo that could improve the shared kit skills. The
work-step and wrap-up skills add them; the kit's harvest step reads them, brings each one into the
kit without project names, and reports the new status of each line it decided.
They live here, not in the project profile, so the skills that read the profile
don't read this list too.

Format, one lesson per entry:
  - KC-<n> [<status>] YYYY-MM-DD (<target>): <lesson>. Evidence: <commit/PR/what happened>
An entry that runs longer goes on over lines indented under it (a second paragraph
too, after a blank line, indented the same); an unindented line is read as a
malformed entry of its own. Two lessons are two entries, even from one incident:
an entry has one status, and the kit may take one lesson and decline the other.

<target> is the kit skill the lesson would change (kit-dev:run-locally). For a
procedure or guidance no kit skill holds, it is "new: <plugin>:<name>", the skill it
could become, and the lesson names the local skill it lives in here, if there is one
(.claude/skills/<name>/).

<n> counts up in this file: the next ID is one more than the highest here. Two
branches can pick the same number at once; the harvest renumbers the later line.
Status is one of:
  open               waiting for a harvest
  covered kit#<PR>   the kit took it in that PR
  deferred           the kit is waiting on a condition the harvest named (a
                     decision, a prototype, usage data). The harvest's report
                     says which, and the kit keeps the date it looks again
  declined           the kit won't take it; it stays a note for this repo
A covered line shrinks to
  - KC-<n> [covered kit#<PR>] YYYY-MM-DD (<target>): <one-line summary>
with no Evidence part: the kit now holds the lesson. If it named a local skill, the
summary keeps that path ("Local skill: .claude/skills/<name>/."), and the local
skill is deleted once this repo has the kit's. Deferred and declined lines keep
their evidence (a later harvest weighs it again, and a declined line stays this
repo's note). Never delete a line, so its ID isn't reused. Lines in the older
format (no ID) are still read; they get IDs when a harvest's report is applied.
-->

- KC-1 [open] 2026-12-14 (kit-dev:work-step): The skill assumes one plan item per PR and
  says nothing for a batch the user asks for. It needs a short rule: what makes items
  fit one PR (they share machinery and one review level), one commit per item, and one
  progress row each. Evidence: plan steps 0.2 and 0.4 were batched on
  `feature/manifest-and-event-log-schemas` (commits `9baa900`, `6d89123`) by working
  it out on the spot.
- KC-2 [open] 2026-12-14 (kit-dev:work-step): Step 5 sends several mutations to
  `kit-testing:review-tests`' `mutate.sh`, with nothing to fall back on when that
  plugin isn't enabled. Move the script to `kit-dev`, or say what to do without it.
  Evidence: with only `kit-dev` and `kit-ci` enabled, 34 mutations on that branch were
  run with a script written in the scratchpad.
- KC-3 [open] 2026-12-14 (kit-testing:review-tests): A mutation run needs a time limit
  on each mutant, and `mutate.sh` (0.7.0) has none: it runs each test command with a
  plain `bash -c`. A mutant can loop forever, and the run then hangs with the broken file still
  in place. Evidence: removing an escape check from a string scanner made its loop run
  off the end of the input; the test run hung past the two-minute tool limit and had to
  be stopped and the file restored by hand. (macOS has no `timeout` command, so the
  limit has to come from the script.)
- KC-4 [open] 2026-12-14 (kit-dev:work-step): "Never mutate while a review reads the
  tree" should cover every edit while a `/code-review` fork runs in the background, or
  the review should run in a worktree. The fork reads the working tree for minutes,
  and the session is free to keep editing. Evidence: on that branch the user asked
  for plan edits while the review was still running.
- KC-5 [open] 2026-12-14 (kit-dev:work-step): Where a doc states what code enforces (an
  example file, a table of defaults, a list of types), have a test read the doc and
  check it, instead of relying on the per-PR grep. Evidence: on that branch, tests
  validate the doc's example manifest and example log lines, and compare the doc's
  field table with the schema; one of them failed as soon as a default was changed in
  the schema only.
- KC-6 [open] 2026-12-14 (kit-dev:work-step): Step 5 doesn't say what to do with a
  mutant that survives only because of a value that happens to hold today. Say: name
  it in the PR as equivalent for now, with the condition that ends it. Evidence:
  replacing the package's version with the literal `"0.1.0"` in the CLI survived
  because the package version is 0.1.0.
- KC-7 [open] 2026-12-14 (new: kit-dev:contract-change): A procedure for changing a
  file format a project publishes (a config file, a log line, a policy): schema, doc,
  example, types and version rule in one commit, tests that tie the doc to the schema,
  and a list of inputs a schema validator alone lets through. Local skill:
  `.claude/skills/contract-change/`. Evidence: a `high` review of the first version on
  that branch found ten such inputs after 44 tests passed, among them a YAML 1.1
  directive that turned a field into a `Date`, a field named `constructor` that
  Ajv's `unevaluatedProperties` took for a known one, and a parser call that threw
  after parsing had reported no errors.
