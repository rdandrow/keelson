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

- KC-1 [covered kit#86] 2026-12-14 (kit-dev:work-step): work-step step 1: propose several items as one PR, one commit and row each
- KC-2 [covered kit#86] 2026-12-14 (kit-dev:work-step): work-step step 5: without kit-testing, do the mutations by hand one at a time
- KC-3 [covered kit#84] 2026-12-14 (kit-testing:review-tests): mutate.sh gives each mutation's test a time limit and restores the file on a timeout or a signal: kit-testing review-tests mutation.md
- KC-4 [covered kit#86] 2026-12-14 (kit-dev:work-step): work-step step 6: no edit while a review reads the tree, even one the user asks for
- KC-5 [covered kit#86] 2026-12-14 (kit-dev:work-step): work-step step 4: a test checks a doc that states what the code enforces
- KC-6 [covered kit#83] 2026-12-14 (kit-dev:work-step): A survivor that holds only by today's value: named equivalent for now: review-tests mutation.md
- KC-7 [covered kit#88] 2026-12-14 (new: kit-dev:contract-change): Changing a published format: work-step published-format.md Local skill: .claude/skills/contract-change/.
- KC-8 [covered kit#86] 2026-12-14 (kit-dev:audit-pr): audit-pr lens 10 and lenses.md: validators and parsers
- KC-9 [covered kit#83] 2026-12-14 (kit-testing:review-tests): Rules kept in data files get mutated too: review-tests mutation table
- KC-10 [covered kit#83] 2026-12-14 (kit-testing:review-tests): User text echoed in errors and logs, escaped by Unicode property: review-tests untrusted-input.md
- KC-11 [covered kit#86] 2026-12-14 (kit-dev:audit-pr): audit-pr report: an Outside the diff part, not counted
- KC-12 [covered kit#86] 2026-12-14 (kit-dev:audit-pr): audit-pr section 4: a row for "tests can fail" claims
- KC-13 [covered kit#55] 2026-12-14 (kit-dev:project-profile): check-profile.sh lists the profile lines a release added
- KC-14 [covered kit#10] 2026-12-14 (kit-dev:project-profile): check-installs.sh says whether each repo is behind
- KC-15 [covered kit#83] 2026-12-14 (kit-testing:review-tests): Expected rules taken from the thing checked need a kept list: review-tests quick checklist
- KC-16 [covered kit#83] 2026-12-14 (kit-dev:work-step): Write invisible characters from code and byte-scan the file: review-tests untrusted-input.md
- KC-17 [covered kit#86] 2026-12-14 (new: kit-dev:design-step): work-step design-step.md, opened from step 4 Local skill: .claude/skills/design-step/.
- KC-18 [covered kit#86] 2026-12-14 (kit-dev:work-step): work-step checking-tools.md: run what a design rests on
- KC-19 [covered kit#86] 2026-12-14 (kit-dev:work-step): checking-tools.md: make a trial prove something
- KC-20 [covered kit#86] 2026-12-14 (kit-dev:wrap-up): wrap-up step 1 and checking-tools.md: claude purge, --no-session-persistence
- KC-21 [covered kit#86] 2026-12-14 (kit-dev:work-step): checking-tools.md: a trial that needs a credential
- KC-22 [covered kit#86] 2026-12-14 (kit-dev:run-locally): run-locally Shell traps: the socket path limit
- KC-23 [covered kit#86] 2026-12-14 (kit-dev:design-step, see KC-17): design-step.md: the owner's decisions in one batch
- KC-24 [covered kit#86] 2026-12-15 (kit-dev:design-step, see KC-17): checking-tools.md: what an agent CLI loads, at no cost
- KC-25 [covered kit#86] 2026-12-15 (kit-dev:work-step): checking-tools.md and work-step rules: a tool the item needs isn't installed
- KC-26 [covered kit#86] 2026-12-15 (kit-dev:work-step): run-locally Shell traps: $(a || b)
- KC-27 [covered kit#83] 2026-12-15 (kit-testing:review-tests): Permission and guardrail checks as the least-privileged user: review-tests quick checklist
- KC-28 [covered kit#88] 2026-12-15 (new: kit-dev:image-change): Changing a container image: work-step container-image.md Local skill: .claude/skills/image-change/.
- KC-29 [covered kit#87] 2026-12-15 (kit-ci:ci-github-actions): A heavy-tool test skips only off CI; a local skip isn't a pass: kit-ci ci-github-actions
- KC-30 [covered kit#83] 2026-12-15 (kit-testing:review-tests): A download check needs a stand-in release it signs itself: review-tests mutation.md
- KC-31 [covered kit#86] 2026-12-15 (kit-dev:run-locally): run-locally Shell traps: zsh word splitting
- KC-32 [covered kit#87] 2026-12-15 (kit-ci:ci-github-actions): Pin a Dockerfile's base image by digest, with Dependabot's docker ecosystem: kit-ci ci-github-actions, dependency-upgrades
- KC-33 [covered kit#86] 2026-12-15 (kit-dev:work-step): work-step step 6: ask whether the design draws them
- KC-34 [covered kit#83] 2026-12-15 (kit-testing:review-tests): Nested whole-check tests need the skip variable from the start: review-tests quick checklist
- KC-35 [covered kit#86] 2026-12-16 (kit-dev:audit-pr): audit-pr lenses.md: code that records what it built
- KC-36 [covered kit#83] 2026-12-16 (kit-testing:review-tests): Put an accepted case right before a refusal: review-tests quick checklist
- KC-37 [open] 2026-12-22 (kit-dev:run-locally): Don't pipe a test run that creates
  things (containers, databases, servers) into `head`: when `head` has its lines it
  ends, the run is killed part-way, and its cleanup never happens. Write the output to a
  file and read that. And a test file that cleans up by label or name should clear an
  earlier run's leftovers before it starts, not only after. Evidence: here a run cut off
  this way left an instance, and the next run's four "nothing is left" checks failed on
  it; a fifth test passed on it by mistake.
- KC-38 [open] 2026-12-22 (kit-dev:work-step, checking-tools.md): To test what restarts
  a crashed container, crash the process from inside. Docker treats `docker kill` and
  `docker stop` as deliberate, so a restart policy doesn't act, and a test that uses them
  shows the policy "not working". With `--init` the process isn't the first one, so
  `kill -9` from inside reaches it. Evidence: tried here on Docker 29.10: `docker kill`
  left the container exited, and a kill from inside restarted it within two seconds.
- KC-39 [open] 2026-12-22 (kit-dev:work-step, container-image.md): A build that starts
  `FROM` an image that is only on this machine finds it as `<name>:<tag>@<digest>` and
  not as `<name>@<digest>`, which goes to the registry and fails, although `docker run`
  takes both. The digest is still enforced in the first form. Evidence: tried here on
  Docker 29.10 with the containerd image store.
- KC-40 [open] 2026-12-22 (kit-dev:run-locally): Restarting a shared service (Docker,
  a database server) stops other projects' work. `docker ps` being empty doesn't show
  that nothing is running: an image build isn't listed there. Ask the user about builds
  too before a restart. Evidence: here Docker Desktop was restarted for a test, with the
  user's OK and an empty `docker ps`, and the image list then showed that another
  project had been building images the same hour.
- KC-41 [open] 2026-12-22 (kit-dev:run-locally): A scratch script named after a standard
  module (`pty.py`, `json.py`) is imported in its place, by itself first of all. Add it to
  **Shell traps**, with the use that led there: a command that needs a terminal can be
  tried from a tool call under Python's `pty.fork()`. Evidence: a trial here failed
  twice with "module 'pty' has no attribute 'fork'" before it ran anything.
- KC-42 [open] 2026-12-22 (kit-testing:review-tests): When code checks a value with one
  lookup and uses it with another, test a spelling the two read differently. Evidence:
  here a path from a config file was checked with `git cat-file -e <commit>:<path>`,
  which resolves `./package.json`, and compared with a literal pathspec, which matches
  nothing for it, so a changed file read as unchanged. The tests only had plain paths;
  documenting the field found it.
- KC-43 [open] 2026-12-22 (new: kit-dev:instance-trial): A procedure for trying a change
  in the real thing a program creates (containers, networks, cloud resources): bring one
  up from a sample, try each refusal beside an accepted case, look from inside as the
  least trusted part, then list every kind of object by label and find none left. Local
  skill: `.claude/skills/instance-trial/`. Evidence: plan step 1.3 here; the stand-in
  tests all passed before the first real run, and what Docker does on a kill, a restart
  and a local `FROM` was learned only from real ones.
- KC-44 [open] 2026-12-22 (kit-dev:work-step): A finding that says "the docs promise X and
  the code doesn't do it" has two fixes: build X, or move the promise to the step that
  has what X needs. Check which before building it. Evidence: here a review asked for
  leftover sign-ins to be deleted, as a design page said; the fix built in answer drew
  two of the next round's five findings, one of them deleting live instances' sign-ins,
  because the store that could tell them apart is a later step's.
- KC-45 [open] 2026-12-22 (kit-testing:review-tests, mutation.md): Read why a mutation
  was killed, and why it survived, when the test needs anything outside the repo. A test
  that can't reach a registry fails, which reads as killed, or skips itself, which reads
  as survived; neither says anything about the mutation. `mutate.sh` could report a run
  whose tests were all skipped as its own result. Evidence: here one Docker mutation was
  "killed" by Docker Hub's rate limit, and three "survived" because the test skipped;
  with the base image pinned to a local digest, all of them failed on their assertions.
- KC-46 [open] 2026-12-23 (kit-dev:work-step, container-image.md): In a build for several
  platforms, a stage marked `--platform=$BUILDPLATFORM` produces programs for the
  builder. Copy from it only what was fetched for `$TARGETARCH`, and test by reading the
  program's ELF header (bytes 18 and 19), not by running it. Evidence: here a static
  busybox of the builder's kind sat in images of the other kind from one PR to the next;
  every trial passed, because the machine that built the image could also run the tool in it.
- KC-47 [open] 2026-12-23 (kit-dev:work-step, checking-tools.md): `docker exec` doesn't end
  what it started when its own client goes: closing the terminal, or a signal to the
  client, leaves the process running in the container with no terminal anyone can reach. A
  tool that opens sessions this way must find and end the earlier one, and a trial of it
  should list the processes left after the terminal closes. Evidence: tried here three ways
  on Docker 29.10; each `attach` had been leaving one behind since the step before.
- KC-48 [open] 2026-12-23 (kit-dev:work-step, checking-tools.md): Check an agent CLI's
  defaults in a terminal session as well as a headless one: they differ. Under Python's
  `pty.fork()` a script can start one, type, and read the screen. Evidence: every check of
  "the permission prompts stay on" here had been headless, where that was the default; a
  terminal session of the same version started in auto mode. The model's address and key
  were also taken from the environment headless, and ignored in a terminal.
- KC-49 [open] 2026-12-23 (new: kit-testing:agent-cli-stub): A procedure for testing a
  program that runs an agent CLI, with no credential and no cost: a stand-in for the model's
  API on loopback whose answer is chosen by the prompt (make this tool call, loop, never
  answer, repeat what was remembered). It shows permissions, limits, resume and history
  end to end. Local code: `src/model-stub.test-helper.ts`, and
  `.claude/skills/instance-trial/`. Evidence: plan steps 1.4 and 1.7 here were built and
  tested before any model was reachable.
- KC-50 [open] 2026-12-23 (kit-testing:review-tests): A test that expects a refusal should
  read the refusal itself, not only that the thing didn't happen. Evidence: here a write to
  a settings file "didn't happen" because the tool wants a file read first; the permission
  rule under test had never been asked.
- KC-51 [open] 2026-12-23 (kit-dev:run-locally, Shell traps): A file name that starts with
  "-" is an option to the tool it is passed to. Agent CLIs make such names (Claude Code keeps
  a project's sessions in a directory named after its path, `-workspace`): write
  `./<name>` in a loop over found files. Evidence: `base64 -w 0 -workspace/x` failed here
  with "invalid number 'orkspace/x'".
- KC-52 [open] 2026-12-23 (kit-testing:review-tests, mutate.sh and mutation.md): A test that
  skips itself exits 0, so under `mutate.sh` its mutant reads `SURVIVED`, and its unmutated
  run and final rerun read as green. Compare the run's skip count with the unmutated run's,
  and mark a row whose test was skipped as "not run". Evidence: here 14 of 19 rows said
  `SURVIVED` because Docker Hub's rate limit, probably used up by the mutation runs, made the
  test skip; the next full run of that file then exited 0 with every test skipped.
- KC-53 [open] 2026-12-23 (kit-testing:review-tests, mutation.md): Before mutating behind a
  test that builds an image, count what each run asks a registry for. Docker Hub's answer
  carries it (`ratelimit-limit`, `ratelimit-remaining`).
  Run several mutations against one built image, or fewer per hour. Evidence: as KC-52.
- KC-54 [open] 2026-12-23 (kit-dev:run-locally, Shell traps): `echo "$name"` prints nothing
  for a file named `-n`, so a list of names and contents read in pairs shifts by one from
  there on, with exit code 0. Use `printf '%s\n'`, and give each name line a mark the
  reader checks (`./`). Evidence: a review found it here in a script that saves files from
  a container; the names are the container's to choose.
- KC-55 [open] 2026-12-23 (kit-testing:review-tests, untrusted-input.md): Code that copies a
  directory tree whose names someone else chooses into another file system has a long tail
  of defects (a leading "-", a line break, a file that becomes a directory, letter case,
  links). Store it as one object under a name the program makes, with the original names as
  data inside, instead of handling them one at a time. Evidence: here two review rounds
  after the first found nine defects in one such function, most of them in the fixes
  before; the redesign removed the tree.
- KC-56 [open] 2026-12-23 (kit-dev:work-step step 5): A test whose stub answers for a shell
  script can't show that the script runs. After changing the script, run it once for real
  before committing. Evidence: here 83 unit tests passed on a save script that failed on
  every ordinary input, because `find` exits 1 for a starting path that isn't there.
- KC-57 [open] 2026-12-26 (kit-dev:audit-pr, lens 4): Where a program reads another's
  output a piece at a time and decodes each piece, a character that arrives in two pieces
  is lost, and no test with short or ASCII output shows it. Probe with output larger than
  one pipe buffer that starts at an odd byte and holds two-byte characters. Evidence: here
  a helper merged four PRs earlier did this, and it mattered only once the agent's own
  text came through it: about 100 KB of "é" printed four replacement characters.
- KC-58 [open] 2026-12-28 (kit-testing:review-tests, untrusted-input.md): Test a redactor
  with secrets written the way shells and languages write them: JSON with escaped quotes
  inside a double-quoted argument, `$'...'`, adjacent quoted parts, an escaped space,
  `:=` and `=>`, a header that holds quotes of its own, short options run together
  (`curl -su`). A pattern that takes the first piece leaves the rest beside the mark, so the line looks
  redacted. Cross names, signs, ways of quoting and surroundings in one test that asks
  only that no part of the secret is left. Evidence: here a review found nine such forms after a suite with some forty
  samples passed, and the next found eight more, some new, in the patterns that fixed
  them. One scanner that knows which quote it is in, and takes too much when unsure,
  replaced nine patterns. The grid needs unbalanced quotes in front of the secret as well:
  a third review found four forms behind those.
- KC-59 [open] 2026-12-28 (kit-testing:review-tests, untrusted-input.md, Hostile input and
  timing): Don't pick the hostile inputs by hand. Repeat every one-, two- and three-part
  combination of the patterns' own building blocks to the largest size and report the
  slowest; the same generator, with random texts, checks that a second pass changes
  nothing. Evidence: here twenty hand-picked pieces missed `eyJ-`, which took
  the process 26 seconds a request; the sweep of about 35,000 runs in two minutes.
- KC-60 [open] 2026-12-28 (kit-dev:work-step, checking-tools.md): Before saying that a setting can't
  be overridden, list the other variables that the same mechanism reads (`grep -aoE` on
  the binary for their prefix) and try each. Evidence: here "nothing in a shell turns it
  off" was tested with the switch itself, and five other variables lost the data. One, a
  proxy, did so only when the receiver was on another host than the sender.
- KC-61 [open] 2026-12-28 (kit-testing:review-tests): A test that starts the repo's own
  command needs the user's state directory pointed elsewhere (`XDG_STATE_HOME`, `HOME`),
  or it writes among the developer's real files. Evidence: here a test of an interrupted
  command would have done so once the command began to keep a log.
- KC-62 [open] 2026-12-28 (kit-testing:review-tests, Flakiness): Tests that act on state the
  whole machine shares (every container, every instance) belong in one file that runs
  serially: runners start files in parallel, so a second file changes what the first is
  counting. Evidence: here an end-to-end test in a file of its own broke another file's.
- KC-63 [open] 2026-12-28 (kit-dev:work-step, a new "reading an untrusted repository" file):
  Running Git on a repository someone else controls runs programs its config names, at
  `git status` and `git add`. Work through a second repository with no config, which
  borrows the first one's objects, turn filters off in its `info/attributes`, and take
  nested repositories out of its index before `git add`, which otherwise runs
  `git status` in each with that one's own config. Evidence: here a planted
  `core.fsmonitor` in a nested repository ran after the outer one was covered.
- KC-64 [open] 2026-12-28 (kit-dev:work-step, step 6): In a script with `pipefail`, a check of
  the form `if producer | grep -q x` misses its match on long input: `grep` stops
  reading, the producer dies of SIGPIPE, and the pipeline fails. Test such a check with
  thousands of lines. Evidence: here it would have lost a repository's history silently.
- KC-65 [open] 2026-12-28 (kit-dev:work-step, step 2): A long local run on a laptop needs
  `caffeinate -i` (macOS), and a slow or failed run needs `pmset -g log` read before the
  code is suspected. Evidence: here a test took 29 minutes across a sleep. Docker tests skip,
  and the runner exits 0, when Docker Hub's limit is reached: compare the skip count.
- KC-66 [open] 2026-12-29 (kit-testing:review-tests, full mode): For a function that filters or
  rewrites text (a redactor, a sanitizer), compare the old and the new version on random texts
  built from its own special characters, and read only those where the new one lets more
  through. Evidence: PR #18, where this found two leaks that chosen examples missed; and of
  the mutations no test caught, it told those that leak from those that change nothing.
- KC-67 [open] 2026-12-30 (kit-dev:work-step, step 4): A test that searches a machine or a
  container for a secret gives the search its words on standard input, never as arguments:
  the search's own command line is one of the things searched, and it finds itself. And
  search for each form the secret travels in (its Base64 in a Basic header is another
  string). Evidence: the broker's test here, whose sweep reads every process's arguments.
- KC-68 [open] 2026-12-30 (kit-dev:work-step, step 4): Put a stand-in for an outside service
  where only the component under test can reach it (its own loopback address), and have
  the stand-in refuse a request that carries anything but the expected credential. Tests
  that reach the stand-in directly keep passing when the component in between does
  nothing. Evidence: this repo's model stand-in ran inside the instance, and every
  session test passed with no broker at all until it moved beside the broker.
- KC-69 [open] 2026-12-30 (kit-dev:work-step, rules): An edit made by a script (a Python or
  sed replace) asserts that its target was found, once, before it writes. A replace that
  matches nothing reports nothing, and the next test run reads the old file. Evidence: a
  replace here silently missed, and the run after it was taken for the new code's.
- KC-70 [open] 2026-12-30 (kit-dev:work-step, checking-tools.md): What a settings file sets
  for a tool doesn't say what else the tool reads. Check what it sends with a listener in
  the service's place, under a hostile environment (the same variables set otherwise in
  the shell). Evidence: Claude Code, given a token by managed settings, also sent an API
  key from the shell's environment in a second header.
- KC-71 [open] 2026-12-30 (new: kit-dev:proxy-route): A procedure for adding a request to a
  proxy that attaches a credential: exact routes and refusal by default, the upstream
  address from configuration, the path read once and odd spellings refused, every
  credential header from the client dropped, a list of near-miss requests in the test.
  It lives here as .claude/skills/broker-action/. Evidence: plan step 1.5, part 1.
- KC-72 [open] 2026-12-30 (kit-dev:work-step, step 6): A review fix that adds an argument
  to an interface isn't done until every wrapper of that interface passes it on, and its
  test goes through the wiring the released program uses, not the function alone. Evidence:
  a fix here added "what this command needs" to a store's read, tested the store and its
  caller, and the released command's wrapper dropped the argument: the fix did nothing
  where it shipped, and the next review round found it.
- KC-73 [open] 2026-12-30 (kit-testing:review-tests, flakiness; kit-dev:work-step, step 2):
  Tests that build and remove Docker images under a fixed name fail when two sessions run
  them at once, each time in other tests. Before reading such failures as the change's,
  look at `docker events` for objects of the test's names being made or removed outside
  the run, and re-run when Docker is quiet. Evidence: three runs here failed in 1, 6 and
  12 tests, none the same, while another session ran the same file.
- KC-74 [open] 2026-12-30 (kit-dev:work-step, checking-tools.md): A Git command a tool
  runs on a user's machine reads that user's settings: credential helpers, GIT_ASKPASS,
  rewritten addresses (url.<base>.insteadOf), ~/.netrc. When the answer must hold for
  another environment (a container's clone), run it with GIT_CONFIG_GLOBAL=/dev/null,
  GIT_CONFIG_NOSYSTEM=1, GIT_ASKPASS set empty and credential.helper cleared, and test
  that with a real Git and a listener. Evidence: "can Git read it without a token?" was
  answered yes by a keychain's token, and the build that followed had none.
- KC-75 [open] 2026-12-30 (kit-dev:work-step, server-boundaries.md or a new note on
  tokens): A token that is replaced when used (a rotating refresh token) is written to
  the store straight after the request that replaced it, before any other request, and a
  slow holder of the lock checks the store again before writing over it. Evidence: two
  review rounds here found the new token lost to an interrupt, and to a second command
  that stopped waiting for the first.
