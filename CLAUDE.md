# Keelson

A harness that a project adopts once, so every feature in it is built the same way:
each feature gets a disposable, fully preloaded instance built from the project's
manifest, with its own test environment, permission gate, user memory and event
log. See
`README.md` for the pitch and `docs/plans/keelson-v1.md` for the plan, which is the
current source of work.

## Layout (planned; update as it lands)

- `docs/plans/`: multi-PR plans, each with phases, decisions and a progress log.
- `docs/manifest.md`: the per-project manifest (`keelson.yaml`). **Its fields are the
  contract** between Keelson and every project it runs.
- `docs/lock.md`: the lock file (`keelson.lock`) that `keelson build` writes: what a
  manifest resolved to, by digest and commit. A contract like the manifest.
- `docs/event-log.md`: the event log's line format, what is redacted before a line is
  written, and how long logs are kept.
- `schemas/`: the JSON Schemas those three pages describe, one file per schema version.
  A field changes in the schema and its page in the same commit; tests in `src/` fail
  when they disagree.
- `docs/threat-model.md`: what the trust layer defends against, and which plan step
  delivers each defence.
- `docs/architecture.md`: the backend and state store interfaces, where identity
  comes from, and the keeper (the container beside each instance that holds the
  broker, proxy and log writer).
- `docs/credentials.md`: how each credential is issued, limited, kept and ended, the
  named GitHub actions the broker offers, and what was tested against a local broker.
- `docs/runtime-claude-code.md`: what Claude Code was checked to do (hooks, settings,
  limits, usage, memory), each answer marked tested, docs or unverified, for one named
  version. Re-run its trials when the pinned version changes.
- `src/`: TypeScript, run directly by Node 26 (`.nvmrc`), which strips the types.
  `tsc` only type-checks (`noEmit`), so code may use only syntax that can be erased:
  no `enum`, `namespace` or parameter properties (`erasableSyntaxOnly` enforces it).
  Tests sit next to the code as `*.test.ts` and use `node:test`.
- `docker/`: the two Dockerfiles `keelson build` runs (a project's image, and the
  keeper's), the one `keelson up` runs when the base branch has moved
  (`refresh.Dockerfile`, `refresh.sh`, `restore.sh`), and the script that downloads Claude Code and checks it against its
  signed checksum list. They are fixed files: what a manifest supplies reaches a build
  as arguments and as files `src/image.ts` writes, never as Dockerfile text. Their
  base images are pinned by digest, which Dependabot bumps.
- `src/runtime.ts`: the one Claude Code version images carry. Changing it means
  re-running the trials in `docs/runtime-claude-code.md` (a test ties the two).
- `src/session.ts`: the scripts that open, run, end, measure and save Claude Code's
  sessions in an instance, and what is read from their output. `src/state-store.ts` is
  where what outlives an instance is kept. `src/saved-work.ts` saves an instance's work at
  `down` and puts it into a new one, with `docker/save-work.sh` and
  `docker/restore-work.sh`, which run in containers and never on this machine. `src/model-stub.test-helper.ts` stands in for the
  model's API beside an instance's broker: no test or trial needs a key.
- `src/broker.ts`: the credential broker the keeper runs (plan step 1.5): which requests
  from an instance go on to the model or to GitHub, with the owner's credential added, and
  what the instance is given to reach it. Everything else is refused. `docker/relay.c` is
  the agent's container's first process, which carries `gh`'s socket to it, and
  `src/model-key.ts` reads the owner's model key (`KEELSON_MODEL_KEY_COMMAND`, or
  `ANTHROPIC_API_KEY`), which Keelson never stores.
- `src/event-writer.ts`: the event log's writer, which the keeper runs. `src/redact.ts` is
  what is taken out of a line first, and `src/telemetry.ts` turns what Claude Code reports
  into events. A new kind of event goes through the `contract-change` skill.
- `src/lifecycle.ts`: what `up`, `list`, `attach`, `run` and `down` do, over the backend interface
  (`src/backend.ts`), whose Docker implementation is `src/docker-backend.ts`.
  `src/keeper.ts` runs in the keeper's container, `src/rules.ts` reads a base branch's
  manifest and lock file, and `src/refresh.ts` settles which image an instance starts
  from. Signing in is behind `src/identity.ts`.
- `src/github-identity.ts`: the owner's sign-in to GitHub: the device flow, the check
  that a token reaches the project's repository alone, where a sign-in is kept
  (`src/secret-store.ts`), its renewal under a lock, and the sweep of sign-ins whose
  instance is gone. `src/github.ts` makes its requests, and `src/git-auth.ts` gives a
  token to Git and to a build's clone, in variables and never in an argument.
- `scripts/dev-keelson.ts`: the command with a stand-in for the GitHub sign-in, which needs no GitHub App, for trying an
  instance by hand (the `instance-trial` skill). It hands the instance the owner's real
  model key when one is set, so a session in it is billed. Nothing in `src/cli.ts` may
  turn the stand-in on.
- `src/lifecycle.docker.test.ts`: runs instances of the sample on a real Docker, under the
  same conditions as the next file. One test goes from `build` to `down` and back as a user
  would (plan step 1.9). A new test that runs instances goes in this file: every command looks at
  every instance, so two files would disturb each other. Its restart test stops everything Docker runs, so it
  runs only where `KEELSON_RESTART_DOCKER` gives the command: a step of its own in CI.
- `src/build.docker.test.ts`: builds the sample's image with a real Docker and looks
  inside it. The checks the hook's tests start in throwaway clones skip it. It is skipped where Docker isn't running, except on CI's Linux runner,
  where that fails it. It needs a network and takes a minute or two.
- `examples/sample/`: the sample project (plan step 1.1), a small to-do API with its
  own `keelson.yaml`. Later steps are built and tested against it, and
  `src/sample.test.ts` validates its manifest and runs its tests. It is written as a
  repository of its own (step 1.10 publishes it), so nothing in it imports from
  Keelson.
- `.claude/settings.json`: enables agent-skills-kit's `kit-dev`, `kit-ci` and
  `kit-testing`, makes Claude Code ask before the usual commands that push, change
  a PR or run a workflow, and allows `scripts/check.sh` and `npm test` without asking.
- `.claude/skills/`: procedures only this repo needs. `contract-change` covers a change
  to a published format, `design-step` a step whose output is a design page,
  `image-change` a change to what goes into an image or how it is built,
  `instance-trial` a trial against a real instance, `runtime-pin` a change of the
  Claude Code version, and `broker-action` a change to what the broker passes on. The plan names the next ones at
  the steps that add them.
- `.claude/kit-candidates.md`: lessons from here that could improve agent-skills-kit.
- `.claude/project-profile.md`: this repo's facts (commands, branches, CI) for the
  kit's skills. Update it in the PR that changes one of them.
- `scripts/check.sh`: run it before every commit. It checks for machine paths, scans
  for private names, runs ShellCheck, `actionlint` on the workflows, the type check
  and the tests. A missing tool is a warning locally and an error in CI. With Docker
  running, the tests include a real image build.
- `scripts/scan-terms.sh`: the private-name scan, reading the gitignored
  `.forbidden-terms`. It fails closed. Its cases are in `scripts/scan-terms.test.ts`.
- `scripts/doc-steps.test.ts`: fails when a design page names a plan step the plan
  doesn't have, or a threat has no step that addresses it.
- `scripts/hooks/pre-push`, installed by `scripts/install-hooks.sh`: scans every
  commit the target remote doesn't have yet (message, author, file names, added
  lines), then runs `check.sh` on each pushed tip. `scripts/pre-push.test.ts` tests
  the hook and `check.sh` end to end, in a throwaway clone with local remote repos.
- `.github/workflows/ci.yml`: **`Keelson checks`** (required) runs `check.sh` on
  Ubuntu, after turning on Docker's containerd image store for the image build test,
  with `actionlint` pinned by version and checksum; Dependabot doesn't bump
  that pin, so change both by hand. **`Tests (macOS)`** runs the tests where the
  scripts are mostly used, and isn't a required check.
- Keep dependencies few. Each new one needs a reason in its PR.
- Licensed Apache-2.0 (`LICENSE`, `NOTICE`).

## Rules

1. **No project facts in Keelson's core.** Repo names, ports, commands and seed steps
   belong in a project's manifest. (A project is one repository that adopts Keelson;
   the app is the software it builds. See `docs/manifest.md`.) If core needs a fact, add a manifest field first, in
   `schemas/manifest.v0.schema.json` and `docs/manifest.md`.
2. **Gates fail closed.** If the policy can't be read or a decision can't be made, the
   action is refused and the refusal is logged.
3. **Instances are disposable.** Anything a user would miss (memory, preferences,
   work in progress) is saved outside the instance before teardown. Teardown always
   runs, including after errors.
4. **Secrets never go into images, manifests, lock files, event logs or memory.**
   They're issued for each instance at creation, scoped to it, held in a broker
   outside it, and expire with it.
5. **Every action that leaves the instance is gated**: pushing, opening PRs, filing
   issues, posting messages, and anything that bills.
6. **Measure before optimizing.** Don't add a cost or quality feature unless the
   event log can show whether it worked.
7. **Never name private repos, employers or people** in commits, PRs or files.
   This repo is meant to be public.
8. **Every change to how Keelson behaves goes through the `kit-dev:work-step` skill,**
   however small (a one-line rule, a changed default): load it before the first edit. Use
   the skill in `.claude/skills/` for that kind of change as well, if there is one.

## Before opening a PR

Adapted from agent-skills-kit's `CLAUDE.md` (**Before opening a PR**). That file has
the full reasoning behind each step.

**Before writing: map it.** For each rule, command, file name, step number or status
the change touches, `git grep -n` it across the repo and list every place that states
it. The first commit changes all of them. Step 5 then finds little.

**Once per clone:** run `npm ci` and `scripts/install-hooks.sh`, and create
`.forbidden-terms` (one private name per line). Never bypass the hook with
`git push --no-verify`; fix the commit instead. What the hook does when the remote's
tracking refs can't tell it what's new:

- **A push to a URL no remote is configured with, or a first push to a named remote
  just added,** is scanned from the root: nothing is known to be there, and the hook
  fails closed. If it already has the history, add it as a remote and
  `git fetch <remote>` first. A URL matches a remote only when spelled exactly as
  `git remote get-url` prints it.
- **After `git remote set-url`,** run `git fetch --prune <remote>` before pushing.
  The tracking refs belong to the remote's name, so the hook would otherwise take
  the old URL's commits for the new one's.
- **A commit only another remote has is scanned as new.** To count a remote's commits
  as published (a fork's upstream), name it:
  `git config --add keelson.publishedRemotes <remote>`.

1. `scripts/check.sh` passes locally. CI can't run the private-name scan, so local
   runs and the pre-push hook are the only places it runs. New behavior gets tests,
   and each new test is shown to fail when the behavior is broken.
2. **Check it against the tool.** Every command, flag, API or library behavior the
   branch relies on is confirmed against the tool's `--help`, official docs or
   source. Mark anything you couldn't confirm as "unverified" in the code or docs.
3. **Trial a behavior change** against a real instance (the `instance-trial` skill), and
   record what it actually did.
4. `/code-review` on `origin/main...HEAD`, after a `git fetch` (a stale local `main`
   makes the review read another PR's changes): `high` for code, scripts, CI or policy changes;
   `medium` for docs only. Never `max` or `ultra` unless the user asks. Verify each
   finding before fixing it.
5. **Search the repo for the same topic** and make the other files agree.
6. **The PR's test plan** records the check run, what was checked against the tool,
   the trial run, the review level, each finding and how it was resolved, and the
   consistency search.
7. **Scan the PR title and body before posting them.** They never pass through
   `git push`, so the hook can't see them. Write the body to a file and run
   `scripts/scan-terms.sh <body-file>`, and pipe the title to `scripts/scan-terms.sh -`.
   The same goes for issue and release text.
8. CI (`Keelson checks`) is green on the latest commit before merge.

Push, open PRs and create GitHub repos only with the user's approval.
