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
