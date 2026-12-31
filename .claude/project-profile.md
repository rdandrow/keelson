# Project profile

<!--
Read by agent-skills-kit skills and agents (every kit plugin).
Facts about THIS repo only: commands, ports, paths, conventions. The workflows
and guidance live in the kit's skills. Keep the headings; write "n/a" for anything that doesn't apply
rather than deleting the section, so skills can tell "not applicable" from
"not filled in yet".
-->

## Stack

TypeScript on Node 26 (`.nvmrc`), run directly by stripping types, with no build step;
Bash for the repo scripts and the git hook. A command-line tool (`src/cli.ts`), one
package, npm: `validate`, `build`, `up`, `list`, `attach`, `run`, `down`. Two runtime
dependencies: `ajv` (JSON Schema) and `yaml`. `build` and `up` run Docker (buildx, with
the containerd image store) and read a remote with Git; the other instance commands run
Docker only.

- **Published formats:** each has a schema, a doc, a type and tests that must agree. The
  procedure for changing one, or adding one, is `.claude/skills/contract-change/`
  - The manifest, `keelson.yaml`: `schemas/manifest.v0.schema.json`, `docs/manifest.md`,
    `Manifest` in `src/manifest.ts`, `src/manifest.test.ts`
  - The lock file, `keelson.lock`: `schemas/lock.v0.schema.json`, `docs/lock.md`, `Lock` in
    `src/lock.ts`, `src/lock.test.ts`. `keelson build` writes it
  - The event log line: `schemas/event.v0.schema.json`, `docs/event-log.md`,
    `KeelsonEvent` in `src/event-log.ts`, `src/event-log.test.ts`
  - When the version changes: a change that makes a valid file invalid, or changes what a
    field means, gets a new number and a new schema file, and the old file stays. Until
    then version 0 may change in place: the manifest and the lock file until Keelson's
    first release (plan step 9.2). In the event log only the types nothing writes yet may.
    Each doc's **Versions** section has the rule

## Run

- **Start:** nothing to serve. The CLI runs and exits: `npm run -s keelson -- --help`;
  `npm run -s keelson -- validate <manifest>` checks a manifest; `npm run -s keelson --
  build <manifest> --source <checkout> --platform linux/arm64` builds an image (the
  sample: copy `examples/sample/` to a scratch directory, then `git init` and commit
  it first; `--source` builds what is committed). An instance of it:
  `node scripts/dev-keelson.ts up <manifest> --source <checkout>`, as
  `.claude/skills/instance-trial/` says. With `KEELSON_MODEL_KEY_COMMAND` or
  `ANTHROPIC_API_KEY` set in the shell, that instance's sessions use the real model and
  are billed: unset both for a trial with the stand-in
- **Ready check:** n/a (no server)
- **Port:** n/a
- **Status / stop:** `node scripts/dev-keelson.ts list`, then `... down --discard <instance>`.
  An instance stays running until then: two containers and three networks, all labelled
  `keelson.instance`
- **Services:** Docker Desktop must be running for `build`, the instance commands and the
  two `*.docker.test.ts` files. Only one session may run those files, or instances, at a
  time: they share image names, and each run removes the other's (`docker events` shows it). Builds leave images named `keelson-local/*` and `keelson-keeper`, one tag per
  digest built, so they add up (remove with `docker image rm`) and build cache (`docker buildx prune`)
- **Production build:** none: `tsc` only type-checks. Plan step 9.2 adds a release build
- **Worktree setup:** `npm ci` is enough. `scripts/scan-terms.sh` reads the main clone's
  `.forbidden-terms`, so don't copy it; the git hooks are shared by every worktree
- **Quirks:** code may use only syntax Node can erase: no `enum`, `namespace` or
  parameter properties (the type check refuses them)
- **Credentials:** the owner's model key is read when a keeper is handed it, from
  `KEELSON_MODEL_KEY_COMMAND` (a command that prints it) or `ANTHROPIC_API_KEY`, handed
  to the instance's keeper and stored nowhere. Tests use keys that work nowhere
  (`src/docker.test-helper.ts`), with stand-ins for the model and GitHub
- **Images:** two made by `keelson build`, and one `up` makes for an instance. The procedure for changing one is
  `.claude/skills/image-change/`
  - A project's image: `docker/project.Dockerfile`, with `docker/fetch-runtime.sh` and the
    files `src/image.ts` writes. The keeper's: `docker/keeper.Dockerfile`. An instance's
    own, when the base branch has moved: `docker/refresh.Dockerfile`, tagged
    `keelson-instance:<instance>` and removed by `down`
  - Build: `npm run -s keelson -- build <manifest> --source <checkout> --platform linux/arm64`
    (repeat `--platform` for `linux/amd64`). It needs Docker with the containerd image store
  - Test: `node --test src/build.docker.test.ts` builds the sample for this machine's
    platform only, and looks inside with no network. What the agent's user must be able to
    do, or be refused, it checks as uid 1000, not root. It checks that the keeper runs as
    `node`
  - Registry: the manifest's `image.registry`, with `--push`. Without one the images stay on
    this machine, as `keelson-local/<project>` and `keelson-keeper`

## Test

- **Baseline (all gates):** `scripts/check.sh`: machine paths, the private-name scan,
  ShellCheck, actionlint, the type check and every test. About 30 seconds without
  Docker; with Docker running the image and instance tests add about two minutes with a warm
  build cache, and several the first time (it downloads Claude Code, about 400 MB).
  Locally a missing ShellCheck or actionlint is only a warning, and so is Docker not
  running (the test is skipped), so read the output
- **Unit / one test:** `npm test`; one file: `node --test src/cli.test.ts`; by name:
  `node --test --test-name-pattern="<text>" <file>`
- **Scoped runs:** n/a (single package)
- **E2E:** no browser tests. `src/lifecycle.docker.test.ts` runs instances of the sample on
  a real Docker; its restart test needs `KEELSON_RESTART_DOCKER`, stops everything Docker
  runs, and needs the owner's OK on their machine (CI runs it as its own step).
  Two runs of this file at once on one machine, from any checkout, remove each other's
  instances: look for another `check.sh` first when one fails with "is stopped".
  `src/build.docker.test.ts` builds the sample's image with
  a real Docker and runs it (needs a network); run it alone with
  `node --test src/build.docker.test.ts`. `scripts/pre-push.test.ts` runs the hook and `check.sh` end
  to end in a throwaway clone with local remotes (most of the suite's time)
- **Types / lint / format:** `npm run typecheck` (strict, see `tsconfig.json`);
  ShellCheck and actionlint run inside `scripts/check.sh`. No TypeScript linter, no
  formatter, no baseline file
- **Generated code:** n/a
- **Mutation testing:** no tool. Break the behavior by hand to show a new test can fail
- **Quirks:** `kit-testing`'s `mutate.sh` (0.7.0) puts no time limit on a mutant, and
  macOS has no `timeout` command, so a mutant that loops forever hangs the run with the
  file still broken (a hand-written run hung this way on 2026-12-14). Watch for it and
  restore the file. Whether `node --test --test-timeout=<ms>` stops such a loop is
  unverified
- **Test locations:** next to the code, `*.test.ts` in `src/` and `scripts/`. The
  sample project's own tests are in `examples/sample/test/`; `src/sample.test.ts` runs
  them, or `npm test` from `examples/sample/`

## Plan

- **Source of work:** `docs/plans/keelson-v1.md`
- **Picking the next item:** the first unticked step, following the plan's **Build
  order** line (6.1 and 6.2 come before 7, the rest of 6 after V1). Skip steps marked
  *(after V1)*. Stop and ask when a step depends on an open decision (the plan's
  **Decisions** section), unless settling it is what the step is for (as 0.6 was for D14):
  then bring the owner a recommendation
- **Done when:** what the step says is built and checked, its checkbox is ticked, and
  its **Progress log** row is in the same PR. Each phase ends with an **Exit** check.
  A step's PR says how it will be checked before the code is written
- **Conventions skill:** n/a. The rules are in `CLAUDE.md`; constraints for every step
  are in the plan's section 3
- **Local skills:** `.claude/skills/contract-change/` (changing the manifest, the event
  log line or another published format) and `.claude/skills/design-step/` (a step whose
  output is a design page: evidence for each fact, trials against Claude Code,
  decisions for the owner), `.claude/skills/image-change/` (what goes into an image, or
  how it is built), `.claude/skills/instance-trial/` (trying a change in a real
  instance), and `.claude/skills/runtime-pin/` (changing the Claude Code
  version images carry). The plan names the ones still to write, at the steps that
  add them (3.1, 3.3)

## Branching

- **Base branch:** `main`
- **Branch names:** `feature/<slug>`, `fix/<slug>`, `chore/<slug>`, `docs/<slug>`
- **Merge method:** merge commits. The owner merges
- **Stacked PRs:** none so far; ask first
- **PR body:** Summary, then the test plan `CLAUDE.md` lists (**Before opening a PR**,
  step 6). Scan the title and body with `scripts/scan-terms.sh` before posting (step 7).
  The repo is public: never name private repos, employers or people
- **Audit fixes:** the audited PR's own branch

## Browser

- **Harness:** n/a (no web pages yet; plan step 2.2 adds preview URLs)
- **URLs / accounts:** n/a
- **Viewports / themes:** n/a
- **Stale-build guard:** n/a
- **PR screenshots:** n/a
- **Tool quirks:** n/a

## CI

- **Workflows:** `.github/workflows/ci.yml`, on PRs and pushes to `main`: `Keelson
  checks` runs `scripts/check.sh` on Ubuntu, image build test included, after a step
  that turns on Docker's containerd image store (a few minutes), then the instance test that
  restarts Docker; `Tests (macOS)` runs
  `npm test` (about a minute once it gets a runner)
- **Required checks:** `Keelson checks`, by the rule in `CLAUDE.md`. GitHub doesn't
  enforce it: `main` had no ruleset or branch protection on 2026-12-10, so check it
  before a merge. `Tests (macOS)` isn't required
- **Artifacts:** n/a
- **Lighthouse / perf budgets:** n/a
- **CI quirks:**
  - The private-name scan can't run on GitHub (`.forbidden-terms` is gitignored). It
    runs in local checks and the pre-push hook only
  - `Tests (macOS)` can wait for a runner until GitHub cancels it after 15 minutes,
    which marks the whole run failed (seen on `main`, 2026-12-09). Read each job's
    result, not the run's

## Dependencies

- **Package managers / lockfiles:** npm (`package-lock.json`)
- **Upgrade policy:** Dependabot, monthly: actions in one group, dev minor and patch
  updates in another, each major on its own, and the base image digests in `docker/`.
  Each new dependency needs a reason in its PR
- **Held packages:** none
- **Tooling traps:** Dependabot doesn't bump the `actionlint` pin in `ci.yml`: change its
  version and checksum together, by hand. Nothing bumps the Claude Code version in
  `src/runtime.ts`: a change there follows `.claude/skills/runtime-pin/`. Whether
  Dependabot finds `docker/*.Dockerfile` (the names end in `.Dockerfile`) is
  unverified until its first PR for them arrives; if a month passes without one,
  check the Dependabot log on GitHub.
  Docker Hub allows a machine with no sign-in about 100 image requests in six hours
  and each image build makes two or more, so a long run of builds (a batch of
  mutations took about 40) ends in "429 Too Many Requests"; the image build test is
  then skipped off CI and says so. `docker login` raises the limit.
  `zsh` doesn't split an unquoted variable into words, so `docker run $OPTS image`
  passes one argument: run multi-flag trials through `bash`.

## Audit

- **Gates:** nothing beyond **Test → Baseline**. `Tests (macOS)` counts as run only on
  a run for the audited commit; a cancelled one is named as not run
- **Lenses:**
  - What a validator or parser accepts that it shouldn't: go through
    `.claude/skills/contract-change/` §3 on every format the diff touches, and widen
    each probe past the cases the tests list (a tag on a YAML key, values at each
    limit). Finding behind it: PR #6, a `!!binary` key that decoded to `runtime`
    validated as that field
  - Rules kept in data files: remove each rule the diff adds to `schemas/` (a
    pattern, a length, a minimum) and run the tests. Finding behind it: PR #6, six
    of eight schema rules had no test that failed without them
  - Text a user supplies that an error or log line prints: a newline or a control
    character in it. Finding behind it: PR #6, a manifest key with a newline forged a
    `valid` line in `validate`'s output
  - A provider's docs quoted in a design page: read the whole description around each
    quote (what happens on a bad or unusable input), the page it came from (which kind
    of app or token it covers), and, for each "can't", the provider's API reference
    for another route. Finding behind it: PR #9, `repository_id` "will be ignored"
    when it can't apply, a rate limit quoted from the OAuth apps page for a GitHub
    App, and "can't revoke" with `POST /credentials/revoke` available
  - A build that runs more than once (per platform, or again later): change the input
    between two runs, and use the earlier run's output after the later one. Findings
    behind it: PR #10, one lock file naming one commit for images of two, and a
    rebuild that left the earlier lock file's image impossible to run
  - What runs as root after a guardrail is put in place: have it remove the guardrail.
    Finding behind it: PR #10, `image.setup` could delete the managed settings
  - A check that guards the owner's work or data ("refuses unsaved work"): put work
    where the check doesn't look (an ignored file, outside the directory it reads, a
    commit no branch has), and run the command. Finding behind it: PR #14, `down` with
    no `--discard` removed an instance holding a `.env` and files outside `/workspace`
  - Anything that saves an agent's repository: put in it a second worktree, a repository
    inside it (with a broken `.git` too), a split index, a renamed `main`, a large commit
    that was amended, a sparse checkout, a worktree outside `/workspace`, and a stash and an
    ignored file inside a submodule. Finding behind it: step 1.8's reviews, where each lost work or
    stopped it from coming back, and PR #17's audit, where the last four did
  - A binary copied from one build stage to another: read its ELF header in an image built
    for the other platform. Finding behind it: PR #10's toolbox came from a stage that
    runs on the builder's platform, and worked wherever it was tried, on the machine that
    built it (found in PR #15)
  - Text that reaches the command through a pipe from a program it ran: make it longer
    than one pipe buffer (64 KB), start it at an odd byte, and fill it with two-byte
    characters. Finding behind it: PR #15, a run's long answer in "é" came out with
    replacement characters, because each piece was decoded by itself
  - A container state nobody put there on purpose: `docker pause` each part, then run
    every command. Finding behind it: PR #14, a paused keeper made the first
    `up --resume` fail and the second work
  - A time limit that a test checks one input at a time: fill one whole request with
    the slowest input that passes it, and time the request. Finding behind it: PR #16,
    each string was redacted within its 100 ms, and a report of a thousand of them kept
    the keeper from answering for over 30 seconds
  - A change to `src/redact.ts`: run the old and the new version on some hundred thousand
    random texts made of names, signs, quotes, URLs and planted secrets, and read each text
    where the new one shows more. Then try the plain mistakes a person makes (an email
    address as a URL's user name). Finding behind it: PR #18, such a URL kept its whole
    password, and the known limits didn't say so
  - A route through the broker: use it with the real tool against a public repository, and
    follow what the answer points at (a list's next page, a redirect). Finding behind it:
    PR #19, `gh api --paginate` stopped after one page, because GitHub names the next by
    the repository's number and the stand-in sent no such header
  - A credential read from a command of the owner's: make that command fail, then run every
    command, `down` first. Finding behind it: PR #19, a locked password manager stopped
    `down` and `list`
- **Probes:** a scratch script in the scratchpad that imports `src/*.ts` from the
  audit's worktree by absolute path and prints what each call returns; `run()` from
  `src/cli.ts` with an `Io` that returns the text, for what the CLI prints
- **Report:** posted as a PR comment headed "Audit report", once the audit is complete
  (its fixes made, when the owner asked for them), with no go-ahead of its own. Scan it
  first (`CLAUDE.md`, **Before opening a PR**, step 7)
