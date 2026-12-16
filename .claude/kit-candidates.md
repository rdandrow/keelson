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
- KC-8 [open] 2026-12-14 (kit-dev:audit-pr): Section 3's lenses are shaped for an app
  with screens (buttons, views, awaits, no-ops on key presses). In a library or CLI
  that validates or parses input, four of the nine had nothing to look at, and no
  lens asks what a validator accepts that it shouldn't: tags and encodings, values at
  each limit, numbers past what a type holds. Evidence: the audit of PR #6 (a
  manifest and event log validator) found its one Medium code bug, a YAML
  `!!binary` key that decoded to `runtime` and validated as that field, from
  probing by hand, not from a lens.
- KC-9 [open] 2026-12-14 (kit-testing:review-tests): The mutation table in section 2
  lists code to break (a policy check, a hook, logic) but no rule kept in a data
  file: a JSON Schema's pattern, length or minimum, a config limit. Mutating only the
  source leaves those rules untested. Evidence: in PR #6, 25 mutations of the new
  TypeScript were all killed, while six of eight mutations of the new JSON Schemas
  survived (a domain's 253-character limit, durations and sizes refusing zero, a
  name's 63 characters, a digest's 64 hex digits).
- KC-10 [open] 2026-12-14 (kit-testing:review-tests): `untrusted-input.md` covers
  redaction and slow patterns, but not text a user supplies that comes back in an
  error or log line. A newline in it starts a line that reads like the tool's own,
  an escape sequence drives the terminal, and a direction override or zero-width
  character makes the line display differently from what it says. Escape by
  Unicode property, not a hand-made list, written out by code point:
  `/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/u`;
  cover every printed part (the path the user gave, a system error's message, a
  parser's message that repeats the input), double the backslashes in such raw text
  so it can't spell out an escape, and escape where the message is built, so every
  caller gets it safe. Test one character of each kind, against a list of your own,
  not against the escaping function. Evidence: in PR #6, a manifest key holding a
  newline printed `<file>: valid (manifest version 0)` inside `validate`'s
  errors; the first fix escaped only field names and only a list of ranges, and
  three review rounds found parser messages, the path, nine kinds of format
  character and ten default-ignorable characters still printed raw, and a path
  spelt with a backslash that printed like one holding a newline.
- KC-11 [open] 2026-12-14 (kit-dev:audit-pr): The report has no place for a problem
  the auditor sees outside the diff, so it gets dropped or mixed in with the
  findings. Add an "Outside the diff" part to section 7's form, not counted as
  findings, each with a follow-up proposed. Evidence: the audit of PR #6 noticed
  the two CI jobs pin different `setup-node` versions, which the branch didn't touch.
- KC-12 [open] 2026-12-14 (kit-dev:audit-pr): Section 4's table has no row for a
  test plan's claim that tests can fail ("each rule has a test that fails when the
  rule is removed", "45 mutations, 43 killed"). The mutations behind it are rarely
  listed, so they can't be replayed. Add a row: run your own mutations over what the
  claim covers, data files included, and report the survivors. Evidence: in PR #6
  that claim was false for six schema rules, found only by mutating them.
- KC-13 [open] 2026-12-14 (kit-dev:project-profile): A kit release that adds a
  profile section doesn't reach repos whose profile predates it, and the skill that
  reads the section runs without it. Bring each existing profile's missing sections
  to the user when the kit updates (or when a skill finds one missing). Evidence:
  kit-dev 1.11.0 added `audit-pr` and the profile's **Audit** section; the first
  audit here ran with no lenses, probes or report location until the section was
  written afterwards.
- KC-14 [open] 2026-12-14 (kit-dev:project-profile): Plugins installed per project
  update per project, so one repo can lag the others, and a session started before
  an update doesn't list skills the update added. Nothing checks it, and a request a
  missing skill covers gets done by hand. When the user names a kit skill the session
  doesn't list, or a kit skill's request ("audit this PR") has no listed skill,
  compare this project's version in `~/.claude/plugins/installed_plugins.json` with
  the newest in the plugin cache, and suggest `/plugin` then `/reload-plugins`.
  Evidence: asked to audit PR #6, the session had kit-dev 1.10.0 for this project
  (1.11.0, with `audit-pr`, was installed for other projects that day), and
  audited by hand until the user updated it.
- KC-15 [open] 2026-12-14 (kit-testing:review-tests): A test that takes its cases
  from the thing it checks (the rules in a schema, the routes in a router, the
  entries in a config) passes when one is removed: the case leaves with the rule.
  It needs a list of its own to compare with, and section 2's mutation should remove
  a rule, not only change one. Evidence: in PR #6 a test that walked the schemas for
  every length and range limit passed with 26 of 31 event limits removed; the
  manifest's 20 "kills" came only from a floor on how many limits it found. A pinned
  list of the expected limits made all 51 removals fail.
- KC-16 [open] 2026-12-14 (kit-dev:work-step): An escape for an invisible or
  line-breaking character typed into a tool call (`\u2028`, `\u202e`, `\u200b` in
  an Edit, a heredoc or a printf) can arrive in the file as the character itself,
  which reads the same in a diff. In a regex literal U+2028 ends the line and the
  file stops parsing; in a test it silently tests something else. After writing
  such an escape, scan the file's bytes for the characters, and write them from a
  script that builds the escape (`"\\" + "u" + hex`). Evidence: on PR #6's audit
  fixes this happened twice, in a source file (a SyntaxError) and in two test files
  (found only by a byte scan), and once more in this entry.
- KC-17 [open] 2026-12-14 (new: kit-dev:design-step): `work-step` has no path for an
  item whose output is a design or research page: its test-first step has nothing to
  test. Such a step needs its own procedure: list each question with the later step
  that depends on it, label every answer with its evidence (tested, docs, help,
  unverified, and the step that will test it), keep facts apart from the owner's
  decisions, and write each finding into the plan step it changes. Local skill:
  `.claude/skills/design-step/`. Evidence: plan steps 0.3 and 0.8 here; eight later
  steps changed from the answers.
- KC-18 [open] 2026-12-14 (kit-dev:work-step): "Check the docs instead of memory"
  isn't enough for a behavior a design rests on: run it. Evidence: on that branch
  the docs said one hook setting makes a failing hook block the call; a trial found
  a failure it doesn't cover (malformed output with a success exit code), and found
  a command that works headless though the docs don't list it. A delegated docs
  search also reported two sentences as missing that a second read found on the
  page.
- KC-19 [open] 2026-12-14 (kit-dev:work-step): A trial that asks a model to do
  something and reads the model's report proves little. Prove the outcome with a
  side effect (a marker file the command creates), make the trigger specific to the
  call under test, and don't count the model declining as the control working.
  Evidence: on that branch a hook that refused any input holding a marker word
  refused the call that started the sub-agent, so the first sub-agent trial tested
  nothing; and a model that declined to overwrite a settings file made a "settings
  are protected" trial look like a pass until it was told it was a test.
- KC-20 [open] 2026-12-14 (kit-dev:wrap-up): Headless `claude -p` runs made for a
  trial leave their sessions under `~/.claude/projects/`, one directory per scratch
  repository, and nothing in the stop-and-clean-up step mentions them. Add:
  `claude purge --dry-run <dir>` then `claude purge -y <dir>` for each directory the
  session created, or `--no-session-persistence` on runs that don't test resume.
  Evidence: 22 trial runs here left one such directory; the projects folder already
  held a dozen from earlier sessions' trials.
- KC-21 [open] 2026-12-14 (kit-dev:work-step): A trial of a tool that talks to a
  service needing a credential can usually run without one: a local stub on a port
  or socket that logs requests and answers, or forwards without a credential to
  something public. Add to the "check it against the tool" guidance, with the trap
  that goes with it: the tool sends whatever credential it can find to wherever it is
  pointed. Take the ambient credentials away first (config directory, environment,
  keychain), keep the stub on loopback, and mask what the log records.
  Evidence: here, pointing Claude Code at a stub with no API key set sent the
  machine's subscription sign-in to the stub. Local copy: `design-step`, section 3a.
- KC-22 [open] 2026-12-14 (kit-dev:run-locally): A Unix socket's path is limited to
  about 100 characters (104 on macOS, 108 on Linux), and a session scratchpad's path
  is longer, so a server told to listen on a socket there fails with "invalid
  argument" in the client, with nothing pointing at the length. Add: start both ends
  from the socket's directory and use a relative path.
  Evidence: the first `gh` trial here failed on every command for this reason.
- KC-23 [open] 2026-12-14 (kit-dev:design-step, see KC-17): Ask the owner for every
  decision a design step needs in one batch, after the facts are in, each with a
  recommendation, its cost and the alternative's cost. Here three decisions were
  asked once and answered in one reply, and two of the recommendations had changed
  while gathering facts (a fine-grained token can't read check results; a GitHub App
  key would be a secret on every machine).
- KC-24 [open] 2026-12-15 (kit-dev:design-step, see KC-17): What an agent CLI loads at
  startup can be tried with no model request and no cost: an empty config directory,
  a placeholder key, a base URL on a dead loopback port, and the first lines of the
  streamed output, stopped by a time limit. Try a fresh config directory and a second
  run on it, since they can differ. Local copy: `design-step`, section 3b. Evidence:
  step 1.2's plugin trials here found that a first headless run starts without a
  pre-installed plugin unless one variable is set, and a second run has it; the docs
  mention the variable on another page and not with the seed directory.
- KC-25 [open] 2026-12-15 (kit-dev:work-step): The skill has no rule for an item whose
  main tool isn't installed on the machine. Say: ask the user how the tool will be
  got (they install it, the agent installs a named alternative, or CI only), then
  build and commit the parts that can be checked without it, run the trials that
  need only tools at hand, and hold the code that would be written against the
  missing tool until it runs. Evidence: plan step 1.2 here builds container images
  and no container tool was installed; the sample project and the plugin trials went
  ahead, and the build waited.
- KC-26 [open] 2026-12-15 (kit-dev:work-step): A shell fallback written as
  `$(cmd-a || cmd-b)` keeps what `cmd-a` printed before it failed, so the value is
  two lines. `git rev-parse HEAD~5` in a shallow clone prints `HEAD~5`, then fails.
  Check a captured value's shape before using it in a trial. Evidence: a trial here
  passed such a value to a pin and read the tool's refusal as the pin not working.
- KC-27 [open] 2026-12-15 (kit-testing:review-tests): A check of a file's permissions
  or of a guardrail run as root proves little: root reads and writes what the user
  the software really runs as can't. Run such checks as the least-privileged user
  the product uses, and say in the test which user that is. Evidence: plan step 1.2
  here. A settings directory was created with no search permission; every check run
  as root in the image passed, and the first session started as an ordinary user ran
  with no managed settings at all, which the tool reports only as a warning.
- KC-28 [open] 2026-12-15 (new: kit-dev:image-change): A procedure for changing what
  goes into a container image a project builds: fixed Dockerfiles with values passed
  as arguments or copied files, never pasted text; pins by digest or checksum; state
  the owner and mode of every guardrail file and of the directory that holds it
  (`COPY --chmod=0644` gives a parent directory it creates that same mode, so nobody
  but root can look inside); test in the built image as the unprivileged user, read
  what the program loaded and not which files exist, and try each thing the image
  must refuse. Local skill: `.claude/skills/image-change/`. Evidence: plan step 1.2
  here; the directory mode was found only by the test that started a session as an
  ordinary user.
- KC-29 [open] 2026-12-15 (kit-ci:ci-github-actions): A test that needs a daemon or a
  heavy tool (a container engine, a browser) is often skipped when the tool is
  missing, and then CI can pass by skipping it. Skip only off CI: where the runner is
  known to have the tool (key on `CI` and the platform), a missing tool fails the
  test. Evidence: the image build test here skips without Docker on a laptop and on
  the macOS runner, and fails without it on the Linux runner.
- KC-30 [open] 2026-12-15 (kit-testing:review-tests): A download check (a signature, a
  checksum) can't be shown to fail with the real download, so its mutants survive
  every test that only downloads the real thing. Give it a stand-in release the test
  makes and signs itself, served by a stub in place of the download tool, and try
  each way of tampering: a changed file, a changed list, a list signed by another
  key, no signature. Evidence: here, removing the checksum comparison or the
  signature check from the download script was caught only by that stand-in; the
  full image build passed without either.
- KC-31 [open] 2026-12-15 (kit-dev:run-locally): `zsh`, the default shell on macOS,
  doesn't split an unquoted variable into words, so `docker run $OPTS image` passes
  every flag as one argument and fails with "unknown flag". Run a command that
  carries several flags in a variable through `bash`, or use an array. Evidence: two
  trials here failed this way before any of them tested anything.
- KC-32 [open] 2026-12-15 (kit-ci:ci-github-actions): The skill's pinning rules cover
  `uses:` lines and service containers, and not a base image in a Dockerfile the
  repo builds from: pin it by digest in the Dockerfile and add Dependabot's `docker`
  ecosystem for that directory, so the pin doesn't go stale. Evidence: plan step 1.2
  here added two Dockerfiles with digest pins and the Dependabot entry for them.
- KC-33 [open] 2026-12-15 (kit-dev:work-step): When a second review of a fix finds
  several more problems in the same feature, stop patching and ask whether the
  feature's design is what attracts them. Evidence: here a build option copied a
  developer's directory into an image "as it is". The first review found one
  problem with it and the fix added a warning; the second found six more (ignored
  secrets copied, another tool's ignore file applying, false warnings three ways).
  Cloning the checked-out commit inside the build removed all seven and the warning.
- KC-34 [open] 2026-12-15 (kit-testing:review-tests): Tests that run a whole check
  script inside themselves (a hook test that runs the repo's checks in a throwaway
  clone) multiply every slow test added later, and the copies run at once under the
  same names. A slow or resource-naming test added to such a repo needs the nested
  run's skip (the variable the hook test already sets) from the start. Evidence:
  here the image build test would have run seven or more times in one check, racing
  under one image name; a review found it before CI did.
- KC-35 [open] 2026-12-16 (kit-dev:audit-pr): For anything that writes a record of
  what it built (a lock file, a digest, a manifest), add two probes to the lenses:
  change the input while it runs, and use the older record after a newer run. Both
  need the real tool, and neither shows in a diff. Evidence: the audit of PR #10 here
  found a lock file naming one commit for two images of different commits, and a
  rebuild that made the earlier lock's image impossible to run, after two reviews.
- KC-36 [open] 2026-12-16 (kit-testing:review-tests): A test case that expects a
  refusal can pass because something set up by an earlier case is refused first. Put
  an accepted case right before it, so the refusal has one possible cause. Evidence:
  here a new "revoked key" case passed on the unfixed script, because the file was
  still signed by the previous case's wrong key.
