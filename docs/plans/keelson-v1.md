# Plan: Keelson v1

Status: **Phase 1 under way (1.1 to 1.4 and 1.6 to 1.9 done).** D18's terms
question goes to Anthropic, and only the first public release (9.2) waits for the answer. Created 2026-12-05. Revised 2026-12-08 after an
audit of the plan, and 2026-12-10 after a gap review (see **Revision notes** at the
end). Tick a step's checkbox and add its **Progress log** row in the PR that completes
it. Build it with `kit-dev:work-step` (once the kit is enabled here in step 0.5), one
step per PR unless a step says otherwise, following `CLAUDE.md`'s **Before opening a
PR**.

## 1. Why

Pointing a general-purpose agent at a laptop checkout gives results that vary from
person to person and session to session. Each session has a different setup, nobody
can see what the agent did, and there's no safe way to let the agent work without
prompting. Across a whole project, those differences add up, and no two features
are built quite the same way. Keelson fixes the base instead of the prompt. A
project adopts it once, and from then on each feature gets an identical, preloaded,
isolated instance built from the project's manifest, with its own test environment,
a permission gate, and a log of everything the agent did. The whole project is built
to one standard, one feature at a time.

## 2. Goals

1. **A developer can finish a feature with it.** From `up` to a merged PR, on a
   laptop or in the cloud, without losing work or memory when the instance goes away.
2. **Several developers can share one repo and build the same way**: a pinned team
   baseline, so every member's instances are identical, on Docker and on AWS.
3. **Show advanced agent workflows built, maintained and used.** Each phase ships
   something that works and can be demoed.
4. **Show an approach to AI built on infrastructure you can trust, not vibe coding**:
   guardrails, evals, a threat model, measured results, and decisions recorded with
   their reasons.
5. **Others can adopt it.** It runs on local Docker with no cloud account. Project facts
   live in a manifest, and the quickstart works on a public sample app.

### What V1 is

V1 is done when this scenario passes on the Docker backend and on the AWS backend,
and the run is recorded (step 9.5):

1. Two developers each install a released `keelson` and run `up` against the same
   project at the same commit. Both get the same image (the digest `keelson.lock`
   names for their machine's architecture), policy and settings.
2. Each builds a small feature in their instance without permission prompts, using
   the test environment and its preview URL.
3. Each pushes a branch and opens a PR through the gate. An action that needs
   approval reaches the owner, and the owner answers it.
4. A script inside the instance that tries an outward action the policy forbids is
   refused, and the refusal is in the event log.
5. Each runs `down`. Nothing is left behind, and uncommitted work was saved first.
6. Each runs `up` again. Their reviewed memory is loaded; the other developer's is
   not.
7. A usage report shows what each developer's instances cost.

**In V1:** Phases 0–3, Phase 4 except 4.6, steps 6.1 and 6.2, and Phases 7, 8 and 9.
**After V1:** step 4.6, Phase 5, steps 6.3–6.5, Phase 10 (hardening), and the stretch
goals. Steps after V1 are marked *(after V1)*.

**Build order:** 0, 1, 2, 3, 4, 6.1–6.2, 7, 8, 9.

## 3. Constraints (apply to every step)

- The rules in `CLAUDE.md`: no project facts in core, gates fail closed, disposable
  instances, no secrets at rest, outward actions gated, measure first.
- **Six seams, decided now so later goals don't force a rewrite.** Each is a field, a
  choice or one small interface, not a framework:
  1. Every instance has an **owner**, taken from an authenticated identity, not the
     operating system's username (D14).
  2. Every instance writes one **append-only event log**.
  3. The manifest names the **runtime** (`claude-code` is the only one for now).
  4. **Model endpoints are configuration**, so a gateway can be put in front of them
     later.
  5. Everything that creates or touches an instance goes through one **backend
     interface**: create, start, stop, destroy, exec, expose a port, list. Docker is
     the first implementation and AWS the second.
  6. Everything that must outlive an instance (event logs, memory, saved work, session
     history) goes through one **state store interface**. A local directory is the
     first implementation and a shared remote store the second.
- **One image on every backend** (D11). The project's image is built once, pushed to a
  registry and run by digest. A cloud host is a thin machine that runs that same
  image. No backend builds the project a second way.
- **The agent's repo is untrusted.** The agent controls its hooks, config and contents,
  and Git runs programs that a repo's config names. Keelson never runs Git on that repo
  on the host. Git there runs inside the instance, as the agent's user, or on a copy in
  a throwaway container (1.8), and whatever comes out is treated as data.
- **The agent can't change the rules for its next instance.** The manifest, lock file,
  policy and test environment file are read from the base branch, or from a path the
  owner passes on the host. They are never read from the agent's work branch.
- **Credentials stay outside the instance** (D13). A broker next to the instance adds
  them to approved requests. The agent never holds a long-lived secret.
- **No laptop assumptions in core.** No host mounts into the agent's container (the
  local state store mounts one instance's directories into its keeper only; 0.6), no credentials
  read from the developer's keychain into the instance, no fixed `localhost` ports.
- **Claude Code's own permission prompts stay on until Phase 3.** Prompt-free mode
  doesn't exist before the gate does.
- **Claude Code is the only runtime** until stretch goal S2.
- **Each step's PR states how the step is checked** before the code is written. Each
  phase ends with an **Exit** check that can be demoed.

## 4. Phases

### Phase 0: Foundation

- [x] **0.1 Repo basics.** Apache-2.0 `LICENSE` and `NOTICE`, the TypeScript and Node
  toolchain (Node pinned in `.nvmrc`, strict `tsconfig`), a check command, CI with
  pinned actions and a read-only token, `.gitignore`, and a scan for private names,
  as in the kit's `scan-terms.sh`. Schema validation moved to 0.2 and 3.1, where the
  schemas are written.
- [x] **0.2 Manifest spec v0.** Finish `docs/manifest.md`: every field, its
  defaults, and which step reads it. Add a JSON Schema and `keelson validate`. The
  manifest names the Keelson version it needs, and Keelson refuses a manifest it's
  too old or too new for.
- [x] **0.3 Threat model v0.** Fill in `docs/threat-model.md` and map each threat to
  the step that addresses it.

  **Local skill for 0.3, 0.6, 0.7 and 0.8: `design-step`**
  (`.claude/skills/design-step/`), written from what 0.3 and 0.8 took. Steps 0.6 and
  0.7 use it.
- [x] **0.4 Event log schema v0.** One JSON object per line. Common fields are `ts`,
  `instance`, `owner`, `type` and `reason`. Types include `tool_call`, `gate`,
  `approval`, `usage`, `model_choice`, `lifecycle` and `outcome`. Version the schema
  from the start. Define what is redacted before a line is written, and how long
  logs are kept.
- [x] **0.5 Use the kit here.** Enable agent-skills-kit's `kit-dev` and `kit-ci` and
  create this repo's `.claude/project-profile.md`.
- [x] **0.6 Architecture: backend, state store and identity.** Write
  `docs/architecture.md`: the backend interface and the state store interface
  (seams 5 and 6), where the owner's identity comes from (D14), what `list` treats
  as the source of truth, and what "identical" means for two instances (7.4). Also
  define the **host process**: the long-running process that owns everything that
  outlives one CLI command (the broker, the egress proxy, the event log writer, the
  idle timer, approval timeouts and memory checkpoints). Cover how it starts, whether
  there is one per host or per instance, and how it finds its instances again after a
  crash, a Docker restart or a laptop waking from sleep. Say what notices that it has
  died: something outside it and out of the agent's reach, such as a supervisor in the
  instance that stops the agent when a heartbeat is missed (tested in 3.7).
  Done in `docs/architecture.md`. The host process is one **keeper** container per
  instance (D20), and later steps call it that.
- [x] **0.7 Credential design.** Decide, for each credential an instance needs, how
  it's issued, scoped, kept outside the instance and revoked (D13). At least: GitHub
  access to one repo, model access, which is an API key (D18), and pulling and pushing
  images in a private registry (D19) from a laptop, CI and a cloud host. The broker
  offers an endpoint for each service it holds a credential for (D17), so this step also
  lists:
  - **The GitHub actions the agent needs**, such as opening a PR and reading issues and
    CI results. Each is a named action the broker offers, not general API access.
  - **How the agent calls them.** Test whether the `gh` CLI works through a broker
    endpoint (its `http_unix_socket` setting is one route to try), and do the same for
    the GitHub MCP server. Where they don't, the agent gets a small Keelson command or
    MCP tool.

  Done in `docs/credentials.md`. `gh` works through a broker on a Unix socket for REST
  calls; its PR and issue commands use GraphQL, which the broker refuses in V1, so the
  agent gets two small Keelson commands. The GitHub MCP server isn't offered in V1.

  Check each mechanism against the provider's current docs and record the result in
  `docs/credentials.md`, with anything not confirmed marked "unverified".
- [x] **0.8 Runtime checks against Claude Code.** Confirm against its docs or source,
  and record in `docs/runtime-claude-code.md`:
  - whether `PreToolUse` hooks run in prompt-free mode, for sub-agents and for MCP
    tools
  - which settings the agent can't override from inside the instance
  - how to pin the version and turn off self-update
  - where token and cost figures come from (telemetry or the session transcript)
  - how to measure the starting context
  - how headless runs and session resume work, and where session history is stored
  - which limits a headless run accepts (turns, spend, time)
  - how memory and preferences are loaded into a session

  Steps 1.2, 1.4, 1.6, 1.7, 3.1, 3.2, 3.7 and 4.1 depend on these answers. A "no"
  changes those steps before they start. The answers changed all eight
  (`docs/runtime-claude-code.md`, **What this changes**), and each now says how.
  Steps 3.3, 3.4, 3.6 and 7.2 each gained a test for something 0.8 left unverified.

**Exit:** the manifest validates, and the three design documents exist with no open
question that blocks Phase 1.

### Phase 1: A preloaded instance on Docker

- [x] **1.1 Public sample project.** A small public app with a manifest. Every later
  step is built and tested against it, and the quickstart uses it.
  Done in `examples/sample/`: a to-do API with no dependencies, its tests and its
  manifest. It lives in this repository, so the tests run without a network, and a
  test that needs it as a repository makes a throwaway one from the directory. Step
  1.10 publishes it as the repository its manifest names, with the owner's approval.
- [x] **1.2 Image build and lock file.** `keelson build` makes the image from the
  manifest: the app checkout, dependencies, Claude Code, and the manifest's plugins,
  settings, hooks and MCP configs. It writes `keelson.lock` with everything that was
  resolved: base image digest, Claude Code version (self-update off), each plugin's
  commit, the Keelson version, and the built image's digest per architecture. Images
  are built for amd64 and arm64 and can be pushed to the manifest's `image.registry`,
  which must be private, because the images contain Claude Code (D19).
  Claude Code is installed at an exact version and checked against its publisher's
  signed checksum list. Every update path is off (`DISABLE_UPDATES`, which also stops
  a manual update; `DISABLE_AUTOUPDATER` doesn't), and so is its non-essential
  traffic. Prompt-free mode is disabled in the image's managed settings
  (`permissions.disableBypassPermissionsMode`) until 3.7, and so is auto mode
  (`permissions.disableAutoMode`, added in 1.4, which found a terminal session starts
  in it).
  `up` runs a digest from the lock file, never a tag. It uses the base branch's lock
  file. When the owner passes a manifest path on the host, it uses the lock file next to
  that manifest, which is how an image built locally is run before its lock is merged.
  Plugins go into a seed directory at build (`docs/runtime-claude-code.md`, section 9):
  each marketplace is added at a full commit, which the lock file records, the plugins
  are enabled in managed settings, and the agent's user can't write the seed. The
  first build resolves each marketplace's branch to a commit; a later build uses the
  lock file's commit until the owner asks for newer ones. A test in the built image
  reads a session's `init` line and finds each plugin under the seed.
  From 0.6 and 0.7: the keeper's image is built here too, and its digest goes in
  `keelson.lock`. Pushing and pulling use the host's own registry sign-in. Keelson
  takes no registry credential.
  Done: `keelson build`, `docs/lock.md` and `docker/`. The lock file also records the
  commit of the app's code in the image and the Claude Code binary's checksums.
  Claude Code's version is a constant in Keelson (`src/runtime.ts`), not a manifest
  field (D22). The build clones `project.repo` with no credential, or with `--source`
  the commit checked out in a checkout on the machine (D21). The keeper's image is
  named as D23 says, and the build needs Docker's containerd image store (D24). The
  keeper's image holds a process that only waits; 1.3 to 3.4 give it work. Not built here, because the manifest has no field for them yet:
  project settings, hooks and MCP configs beyond the plugins (a manifest that lists
  `agent.mcp` is refused until 3.3's catalog).
- [x] **1.3 CLI lifecycle.** `keelson up <manifest>`, `list`, `attach`, `down`, all
  through the backend interface.
  - Every instance has an owner, and `list` shows owner, age and status, read from
    the backend, so it's right even after a crash.
  - `up` fetches the base branch, creates a work branch, and re-runs setup when a
    file the manifest lists in `image.setup_inputs` changed since the image was
    built. From 1.2: the lock file's `source.commit` is the commit the image was
    built at, and the setup commands are in the image as `/opt/keelson/setup.sh`.
    `up` refuses a lock file with no digest for the machine's platform, and says to
    build for it. The setup commands need root, and root can change the guardrails
    the build put in after them: settle here who re-runs them and how the guardrails
    are kept. Either way the image holds one commit with `origin` set to
    `project.repo`: detached when cloned from it, on its branch when built with
    `--source`. `up` works from either.
  - `up` makes the instance as a group (0.6): two private networks, the keeper, then the
    agent's container. A test kills the keeper and shows it comes back `locked`, with
    the broker refusing, until the owner's next command hands its credentials back.
    Tests also restart Docker (the instance is then `stopped` and resumes with
    `up --resume`) and, on a laptop, sleep and wake it, since 0.6 had only Docker's
    docs for both. `start` and `stop` take a part, so `up` can hand the keeper its
    credentials before the agent's container starts.
  - `list` shows `running`, `locked`, `unguarded` or `stopped`, and any command that
    finds an agent's container without a running keeper stops it.
  - The manifest and the other files that set an instance's rules are read as §3 says.
    A test edits each one on the work branch and shows the next `up` ignores the edit.
  - A failed `up` removes whatever it created.
  - The manifest's `limits.cpu` and `limits.memory` are applied.
  From 0.6 and 0.7: `up` signs the owner in through one function. Until 1.5 adds the
  real one, this step and 1.4 use the tests' fake, which returns a fixed owner and no
  GitHub token; a released build has no setting for it. A test abandons a sign-in
  and shows `up` removes what it made. Commands on an instance need that instance's
  stored sign-in; commands on local data alone use the owner recorded at the last
  sign-in.

  Done: `src/lifecycle.ts` over `src/backend.ts` and `src/docker-backend.ts`, the
  keeper's lock and its refusing broker (`src/keeper.ts`), and `docs/architecture.md`
  brought up to date with what was tested. `up` takes a repository's URL, and reads the
  rules from its base branch, or a manifest's path; there is no default (D26). When the
  base branch has moved, `up` builds a thin image on the locked one, and setup runs in
  that build (D25). `down` refuses to delete unsaved work without `--discard` (D27). The
  released command refuses `up` until 1.5; `scripts/dev-keelson.ts` runs it with the
  stand-in sign-in. `attach` opens Claude Code, or a shell with `--shell`. A crash of
  the keeper and a restart of Docker were tested. Sleep and wake was tested by hand, on
  Docker Desktop, on 2026-12-23: after 6 minutes 40 seconds asleep both containers were
  running, unrestarted and unlocked (`docs/architecture.md`, **After a crash, a restart
  or a sleep**). A long sleep on battery wasn't tried, and is 3.7's to try. Recording who
  last signed in moves to 1.8, whose `list --saved` is the first command to read it.

  **Local skill added: `instance-trial`** (`.claude/skills/instance-trial/`). How to trial
  a behavior change against a real instance (`CLAUDE.md`, **Before opening a PR**, step
  3). Later steps add to it as they add things to check (1.8 saved work, 2.3
  leftovers, 8.6 the sweep).
- [x] **1.4 Sessions.** Define and build the three ways to use an instance:
  `attach` (an interactive terminal on the agent's session), `keelson run
  <instance> "<task>"` (headless, returns when the task ends), and a shell. Session
  history is kept in the state store, so a session resumes after a detach or a stop.
  Until Phase 3 a headless run has nobody to answer a permission prompt, so it may
  use only tools that can't reach outside the instance, and any other call is
  refused, not left waiting. 0.8 found no published list to confirm, so this step
  names the tools: the file tools, and the shell only if a test here shows its
  built-in read-only commands can't reach the network. A headless run stops at the
  manifest's `limits.run.max_turns` or `limits.run.max_time`, and its session can be
  resumed. From 0.8:
  - Claude Code limits turns but not time, so Keelson stops a run at `max_time`
    itself.
  - A run that can't ask is started so that a call needing approval is refused at
    once. Claude Code's built-in list of calls that need no approval isn't published
    and includes some web fetches.
  - Every launch passes its flags again, because a resumed session doesn't keep them.
    One process writes to a session at a time.
  - A first headless run in a new instance starts without the manifest's plugins unless
    `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` is set (1.2 sets it in the image). A test runs
    one and finds them.
  - Session history holds everything the agent read, unredacted. It is stored for the
    owner only. A test copies a session into a new instance and resumes it.
  - From 1.3: `attach` already opens Claude Code or a shell, each time a new process
    that ends with the terminal. What is left is a session that outlives a detach.
  - From 1.3's audit (PR #14): a paused container isn't handled as a state of its own.
    With the keeper paused (`docker pause`), the first `up --resume` fails with Docker's
    "cannot start a paused container" and only the second works, because the first
    stopped the keeper. With the agent's container paused, `list` says `running`,
    `attach` passes on Docker's "is paused" error, and `down` says it can't check for
    unsaved work. Nothing is lost and nothing runs unguarded. Before this step relies
    on `attach` and `--resume`: `resume` stops a paused keeper before starting it,
    `list` shows a paused agent as such with what to do, and a test pauses each part.

  Done: `src/session.ts`, `keelson run`, and the first state store
  (`src/state-store.ts`, a directory on the owner's machine). `attach` reopens the
  latest conversation and `run` starts a new one (D29). A closed terminal leaves Claude
  Code running in the instance with no way back to it, so the next `attach` ends that
  process and carries the conversation on (D28). A run has the file tools only, and edits
  only the checkout: the shell's built-in read-only commands include `docker ps`, which
  connects to whatever `DOCKER_HOST` names. It stops at the manifest's limits, by a timer
  inside the instance, so it ends on time with the owner's machine gone. The limits are
  read at `up` and kept in the instance's labels. Conversations are saved after each
  `attach` and `run` and at `down`, and `down --discard` deletes them (D30). Putting them
  into a new instance works and is tested, and has no command until 1.8. Until 1.5 an
  instance has no model, so all of this was tested against a stand-in for its API
  (`src/model-stub.test-helper.ts`), attached sessions included.
- [ ] **1.5 Credential broker.** Build the mechanism from 0.7. Credentials are handed
  to a broker outside the instance at `up`, limited to the instance there, and gone
  from the broker at `down`. (0.7 found that GitHub issues one per instance but Keelson doesn't
  revoke it at `down`, and the model provider issues none per instance; `docs/credentials.md`, **Residual risks**.)
  A test reads everything the agent can read inside the instance and finds no
  secret.
  It lands in two parts (decided 2026-12-30). **Part 1 (#19, done):** the broker in the
  keeper, limited to the project's repository; the instance's placeholders, and the relay
  for `gh`; the model key (D34); the manifest's `agent.model.endpoint` narrowed to an
  address; `up` answers Claude Code's question about trusting the checkout (D35); and the
  tests of all of that, with stand-ins for the model and GitHub. **Part 2:** the GitHub
  sign-in and everything that needs its token: the device flow and the checks of a
  token's reach, the owner's credential store and the lock around a renewal, the app's
  client ID, `project.repo` narrowed, the token for a private repository's build and
  fetch, stored sign-ins that say where their instance is, and who may remove a group
  with no owner. It needs a GitHub App to try against, which the owner registers.
  From 0.7 and 0.6 (`docs/credentials.md`):
  - The broker runs in the keeper. Each `up` signs the owner in to GitHub by device
    code, limited to the project's repository: one sign-in can't serve two instances,
    because a refresh kills the token before it. GitHub ignores the repository limit
    without an error when it can't apply it, so `up` checks the new token reaches the
    project's repository and no other, and stops if it can't tell. `up` learns the owner from the token
    (D14) and sends the keeper its credentials over `exec`'s input: never an
    environment variable, a label or a file. The refresh token is kept per instance
    in the owner's credential store on their machine, chosen here for each operating
    system, replaced under a lock at each renewal, and deleted at `down`.
  - The model key is read from a command or a variable the owner names. Keelson
    doesn't store it.
  - The instance holds placeholders only. Tests: a request from the instance carries
    the placeholder and nothing else (with no key set, Claude Code sent a machine's
    own sign-in to the base URL in 0.7's trial, so the image must contain none);
    plain HTTP to the keeper's name works for Claude Code and Git, or a relay on the
    instance's loopback address is used; `gh` reaches the broker through a socket at
    a short path, relayed to the keeper by a process in the agent's container
    (the supervisor's job from 3.6; until then the container's first process); a request for any repository but the project's is refused by the broker, and by
    GitHub when the broker is bypassed in the test; two sign-ins by one owner both
    stay valid, and a test records whether an eleventh ends an earlier one; a test
    records whether a refreshed token keeps its one-repository limit, and the CLI
    refuses a renewed token that doesn't.
  - `project.repo` is narrowed to an `https://github.com/<owner>/<repo>` URL, through
    the `contract-change` skill.
  - From 1.2: `keelson build` clones the project's repository with no credential, so
    a private one can only be built from a checkout (`--source`). This step gives the
    build the owner's token for the clone, as a build secret that stays out of the
    image.
  - Each team registers its own GitHub App (D31). This step says where the app's client
    ID is given: it is a project fact, so by rule 1 a manifest field.
  - Built with API keys only, and without waiting for the answer to D18's terms question.
  - From 1.3: a stored sign-in says which backend and Docker engine its instance is on.
    Then any command deletes those whose instance is gone from that one, and a store
    that fails while it does stops no other command. Without the first part, a command
    run against another engine would delete the sign-ins of running instances.
  - From 1.3's audit (PR #14): `down` can't remove a group with no `keelson.owner_id`
    label (an object something else labelled `keelson.instance`, or one whose other
    labels were lost). `list` shows it with no owner, and `authorize` in
    `src/lifecycle.ts` compares the account signed in with an empty ID, so it refuses
    even with `--discard`. The stand-in sign-in hides this: it holds a sign-in for every
    name. When the real one lands, decide who may remove an ownerless group (anyone who
    signs in, with `--discard`, is the simple answer), and test it.
  - From 1.3: fetching the base branch at `up` needs the token too, in two places: the
    rules (`src/rules.ts`) and the code (`docker/refresh.Dockerfile`, as a build secret).
    Interactive Claude Code in an instance stopped at its start with "Failed to connect
    to api.anthropic.com": test that it starts with `ANTHROPIC_BASE_URL` on the broker,
    and doesn't need that host for a check of its own. From 1.4: that stop is Claude
    Code's first-start set-up, and `up` now marks it done, so a session starts with no
    route out. An attached session said "Not logged in" with `ANTHROPIC_BASE_URL` and a
    key or token in its process's environment, and worked with the same two in the `env` of
    a settings file: put them in managed settings, and test `attach` as well as `run`.
    `up` also answers Claude Code's "do you trust this folder?", which every new
    instance's first `attach` asked (D35).
- [x] **1.6 Event log writer.** Tool calls, usage and lifecycle events are appended
  to the state store by a process the agent can't write to, so the agent can't edit
  or delete its own log. The redaction rules from 0.4 run before each line is
  written, and a test plants a secret in a tool call and shows it isn't logged.
  A usage figure that comes from Claude Code's telemetry is logged per request with
  `source: "runtime"`: it is the agent's word, made inside the instance. A test shows
  the telemetry export still works with non-essential traffic off (1.2). A headless
  run's total isn't a `usage` event. Usage is never read from Claude Code's session
  files, whose format isn't stable.
  The writer runs in the keeper (0.6). For the local store, this instance's own
  directories and the owner's reviewed memory (read-only) are mounted into the
  keeper, and nothing into the agent's container. Tests show the mount works on
  Docker Desktop, and that a keeper can't read another instance's directories.

  Done: `src/event-writer.ts`, `src/redact.ts` and `src/telemetry.ts`, run by the keeper.
  Claude Code's OpenTelemetry export, set in managed settings, reports each tool call and
  model request to the keeper; it works with non-essential traffic off, and the managed
  settings pin each variable found to change what arrives. Those lines are the runtime's word, `tool_call` as well as
  `usage`. The CLI logs what it does, and how each run ended. The keeper gets the
  instance's `events` directory and no other: each later step mounts what its part needs,
  and `sessions` is never mounted, since the keeper has no use for it. `up` starts nothing
  before its first line is written, and nothing new runs in an instance whose log can't
  be. No `model_choice` is logged, because a manifest names no model. A refused call has
  its input only when it is a shell command; 3.1's hook sees the rest.
- [x] **1.7 Measure starting context.** Record the context size at the start of the
  first turn (skills, plugins, MCP servers, rules) and show it in `up` and `list`.
  `/context` in a headless run gives the breakdown without a model request, but
  isn't documented for that use; the Agent SDK's `getContextUsage()` is. Put the
  choice behind one function, test it against the pinned version, and say which
  figure is shown (it differs from the first request's input tokens).

  Done, with 1.4: `measureContext` in `src/session.ts` runs `/context` in a headless
  session at `up`, which takes under a second and needs no model. The SDK's call would add
  a dependency to every image for the same count. The figure is Claude Code's own estimate
  to three digits. `up` prints it, `list` shows it from the state store, and `up` warns when
  it is over `agent.context_budget_tokens`. An instance comes up without it if Claude Code's
  answer can't be read.
- [x] **1.8 Saved work.** Before `down`, a stop or an idle timeout, uncommitted
  changes and unpushed commits are saved to the state store. `keelson up --resume
  <instance>` restores them into a new instance. A test kills an instance mid-edit
  and gets the work back. Another plants Git hooks and config in the agent's repo and
  shows that saving and restoring never run them outside the instance. An instance that
  died can't run Git, so its files are copied out as data, and Git runs on the copy in a
  fresh container with no network and no credentials.
  From 1.4: the state store exists, conversations are in it, and `restoreSessions` in
  `src/session.ts` puts them into a new instance: call it here from `up --resume`.
  From 1.3: `down` refuses while an instance holds unsaved work, or can't be checked for
  it. Saving replaces that refusal, and `--discard` stays for work the owner doesn't
  want. This step also records who last signed in, for `list --saved`.
  From 1.3's audit (PR #14): that check sees only what `git status` and the branches
  show in `/workspace`. A `down` with no `--discard` removed an instance holding a
  `.env`, a file under `node_modules` and a commit only the reflog had. Decide here
  which of those saving takes, and say in `docs/manifest.md` (**Running it**) what it
  leaves.
  As built (`docs/architecture.md`, **Saved work**): one way for running and dead instances, in a
  container of its own. A commit only the reflog had is saved, and ignored files are named
  and left (D33). A stop saves nothing by itself: the files are in the stopped container.
- [x] **1.9 End-to-end test in CI.** CI builds the sample project's image, runs `up`,
  a scripted session with the model stubbed, and `down`, then checks nothing is left
  behind. It runs on every PR from here on.
  It runs with the fake sign-in (0.6): CI has no browser, and the sample project
  clones without a credential.
  From 1.3: `src/lifecycle.docker.test.ts` already runs `up`, `list` and `down` on the
  sample in CI and checks that nothing is left. This step adds the session.
  From 1.4: the same file now runs whole sessions there, against a stand-in for the model.
  What is left is one script that goes from `build` to `down` as a user would.
  As built, it is the test "from a build to a change made in an instance" in that file, not a
  file of its own: every command looks at every instance, so two files would disturb
  each other.
- [ ] **1.10 Quickstart and `keelson doctor`.** `doctor` checks Docker, disk, the
  registry and credentials, and says how to fix what's wrong. The README quickstart
  takes a new user from clone to an attached instance of the sample project, building
  the image on their own machine (D19) and running it from the local lock file (1.2).
  This step publishes `examples/sample/` as the public repository its manifest names
  (1.1), and adds the script that keeps the two the same.
- [ ] **1.11 AWS spike.** Limited to three working days. Run one instance of the
  sample project on a cloud host: a manually prepared account, a host that pulls the
  image by digest, and `up`, `attach` and `down` through the backend interface.
  Record boot time, what the interface was missing, and what Docker-only assumptions
  turned up. Fix the interfaces now; leave hardening to Phase 8. The spike's code may
  be thrown away.

**Exit:** a new user follows the quickstart and builds a small change in an instance,
with permission prompts on. The spike's findings are folded into
`docs/architecture.md`.

### Phase 2: Disposable test environment

- [ ] **2.1 Manifest `test_env`.** Services (Compose), seed command, readiness check
  and preview port.
  From 0.6: the backend starts the services as parts of the instance's group, on a
  second internal network shared with the agent's container only. They have no
  route to the keeper or outside. This step says which parts of a Compose file it
  accepts.
- [ ] **2.2 Preview URL** for each instance, reachable by the agent and by the owner
  and by nobody else. Two instances of one project on one host don't collide on
  ports, names or volumes, and a test runs two at once.
  From 0.6: the agent's container is on internal networks only, so the URL leads to
  one port published on the keeper, bound to the loopback address on a laptop, which
  passes connections to the manifest's preview port. A test reaches it on Linux and
  on Docker Desktop.
- [ ] **2.3 Teardown that always runs.** Runs on `down`, on errors and on interrupt.
  It saves work first (1.8), then checks that no containers, volumes or networks are
  left behind.
- [ ] **2.4 Idle timeout.** After the manifest's `limits.idle_timeout`,
  stop the instance and log it. Its files stay in the stopped container, so nothing has to
  be saved first (1.8). `up --resume` brings it back. A valid duration can
  be longer than one Node timer holds: past 2^31 - 1 ms (about 24.8 days)
  `setTimeout` fires after 1 ms, with only a warning. Check the clock or chain
  timers, here and for `max_time` (1.4) and `max_lifetime` (8.6), and test a
  duration past the limit.
  The keeper can't stop a container (0.6), so it asks the supervisor in the instance
  to save work and exit, which stops the agent's container, and then exits itself.
  Both exit with success, and the restart policy (`on-failure`) leaves them stopped.

**Exit:** the agent runs the sample project's tests against its own database, and the
owner opens the preview URL.

### Phase 3: Trust layer

- [ ] **3.1 Policy file and gate.** A policy format with a JSON Schema. A
  `PreToolUse` hook checks each action against the project's policy: shell commands,
  file tools and MCP tools. Every decision (allow, deny or ask) is logged with its
  reason. The hook fails closed. Set a latency budget for the hook, since it runs on
  every tool call, and measure it in CI (D7).
  The policy's names for GitHub actions are the ones in `docs/credentials.md`
  (`github.pr.open` and the rest).

  Claude Code runs the call when a hook crashes, times out or exits with an unknown
  code (0.8). So the hook is registered with `onFailure: "block"` and a short timeout,
  one code path produces every answer and ends in a refusal when anything is
  unexpected, and it prints nothing but its answer: malformed output with exit code 0
  passes even with `onFailure`. A gate case covers each of those failures, and an
  unknown exit code and a thrown error with `onFailure`, which 0.8 didn't try.

  **Local skill to add in this step: `gate-eval`.** How a gate case is written: the
  action is refused, the refusal is in the event log with its reason, the case fails
  closed when the policy can't be read, and the case is shown to fail when the gate is
  broken. Steps 3.2 to 3.9 write their cases with it, and 3.9 collects them.
- [ ] **3.2 The agent can't change its own guardrails.** Settings, hooks, the policy
  and the event log are outside what the agent's user can write. Tests try to edit
  each one from inside the instance and fail.
  From 1.2: Claude Code runs without a managed settings file it can't read, with only
  a warning (`docs/runtime-claude-code.md`, section 2). So a test shows the agent's
  user can't make the file or its directory unreadable, and the supervisor checks, as
  the agent's user, that the file can be read before it starts a session. Setup runs as
  root in the image build, so the supervisor also compares what is there with what the
  build put in: the settings file's contents, no drop-in file beside it, and the Claude
  Code binary's checksum. A test changes each one and no session starts.
  Claude Code re-reads project and user settings while a session runs, and in a trial
  one edit removed a hook set there (0.8). So the gate hook and the deny rules live in
  Claude Code's managed settings file, owned by root, with only managed hooks allowed.
  Tests also show the gate survives an edit to every other settings file, and a second
  `claude` process started with `--bare`, `--safe-mode`, `--settings` or
  `--setting-sources`, or with `CLAUDE_CODE_SIMPLE` or `CLAUDE_CODE_SAFE_MODE` set; where
  one of those does drop the hook, that the process gets nowhere without the broker.
  These tests run in a container as the agent's user, which 0.8's trials didn't.
- [ ] **3.3 Enforce at the boundary.** The hook sees a command, not what a script
  does, so the broker (1.5) applies the same policy to every outward request before
  it adds a credential. A script that calls an outside API directly is refused
  unless the policy allows that action. The hook gives a fast answer and a readable
  reason; the broker is what enforces. It can read these requests because they come to
  its own endpoints (D17); every other host is limited by 3.4. On the model endpoint it
  forwards only the API paths Claude Code needs, and refuses tools that run on the
  provider's side and contact other hosts (web fetch, remote MCP servers) unless the
  policy allows them. Otherwise they'd be a way around the egress allowlist. A test
  records whether such a tool passes through the gate hook at all (unverified in 0.8).
  This step builds the agent's command for reading a PR, since `gh`'s own uses
  GraphQL; 3.8 builds the one that opens a PR.
  **Local skill to extend in this step: `broker-action`** (`.claude/skills/broker-action/`,
  begun in 1.5 with the rules for a route). Add how a named action is added:
  its name in the policy schema, its row in
  `docs/credentials.md`, the event log's `action` value, and a test that the request
  is refused without it.
  From 0.7: the GitHub endpoint is a table of named REST routes limited to the
  project's repository, and `/graphql` is refused. Claude Code retried a `401` from
  the broker eleven times over about three minutes, so this step picks the answer to
  a refused model request and tests how quickly Claude Code stops.
- [ ] **3.4 Network egress allowlist** for each instance, by domain, set from the
  manifest. Traffic leaves only through the proxy: direct connections by IP address
  and unlisted DNS lookups fail. The proxy resolves each name itself, refuses private,
  loopback and cloud metadata addresses, and connects to the address it checked. The
  model endpoint and any service the broker holds a credential for, such as GitHub, are
  reached only through the broker and can't be on the allowlist. A test stops the
  keeper and shows that nothing outside the instance can be reached. Another runs
  Claude Code with the broker as its only route and records which hosts it still
  asks for (unverified in 0.8).
  The proxy runs in the keeper (0.6). Docker's docs say an internal network still
  reaches its gateway address, "and thus appropriately configured host services". A
  test shows the instance reaches nothing on the host that way, on Linux and on
  Docker Desktop.
  From 1.3: the agent's container already has no route out but its keeper, so this step
  opens a way for the listed hosts instead of closing the rest. Until then an instance
  can't install a package.
- [ ] **3.5 Approvals.** An "ask" decision goes into a queue. The owner sees it in
  the attached session and in `keelson approvals`, and answers with `keelson approve`
  or `keelson deny`. The agent waits on that one action. An unanswered request
  becomes a denial after the policy's timeout. Only the owner, or approvers the
  policy names, can answer. An approval covers one exact action (for a push, the commit
  it names), so a changed action asks again. Answers are accepted only from outside the
  instance: the attached session shows the request, but nothing the agent can write to
  can answer it. Every request and answer is logged.
- [ ] **3.6 Container hardening.** The agent runs as an unprivileged user with
  capabilities dropped, no access to the Docker socket and resource limits. A test
  shows Claude Code refuses prompt-free mode as root (docs only in 0.8). Record
  in the threat model what prompt-free mode is allowed to do on Docker and what
  waits for a VM.
  The supervisor is the agent's container's first process and runs as root (0.6). A
  test shows the agent's user can't signal or replace it, or replace the socket it
  relays to the broker (1.5). Neither container gets the
  Docker socket.
- [ ] **3.7 Work without prompts, but only inside the gate.** First add a spending limit:
  the broker counts usage on the model requests it forwards, and refuses more once the
  instance reaches the manifest's `limits.budget.pause_usd`. It covers interactive
  sessions too, which Claude Code's own limits don't. Prices come from a versioned table
  in configuration. A model with no price is refused, and so is prompt-free mode without
  a `pause_usd`. Requests already in flight can go slightly past the limit.
  Claude Code's own `--max-budget-usd` works only in headless runs and is checked
  after each response against its own estimate (0.8); it is a second limit there, not
  this one.
  From 0.6 and 0.7: a test wakes a laptop and shows the heartbeat isn't tripped.
  From 1.3: a short sleep on mains power left both containers running and the keeper
  unlocked. Try a long one on battery here, where macOS goes into standby.
  Usage in a stream is read from `message_start`, with each field the last
  `message_delta` reports replacing it; a test uses a stream whose last event has
  output tokens only.

  Prompt-free mode starts only when the gate, the broker, the egress allowlist, the
  spending limit, the checks from 3.2 and the hardening from 3.6 are all active, and
  startup refuses it otherwise. Decide then whether auto mode, which both settings keep
  off until this step (1.2), stays off. If any of them stops working while the instance runs, the
  instance pauses. A test kills the keeper during a task and shows the supervisor in the
  instance stops the agent when the heartbeat is missed (0.6).
- [ ] **3.8 Ship through the gate.** Pushing the work branch and opening a PR are
  gated actions with a default policy: push to the instance's own branch is allowed,
  opening a PR asks, and merging is denied, so a person merges on GitHub. The agent
  pushes to a **quarantine repo**: a bare repo outside the instance that Keelson creates
  and configures. Before anything is forwarded to GitHub, every new commit (message,
  author, file names and added lines) is checked there:
  - A secret refuses the push. Use an existing scanner, chosen in this step.
  - A change to a protected path asks the owner. The policy lists the paths. The default
    list is the CI workflows and the files that set Keelson's rules (§3).
  - Only the instance's own branch is forwarded.
  From 0.7: the GitHub App has no Workflows permission. A test turns Keelson's own
  protected-path check off and shows GitHub still refuses a push that changes a
  workflow file. Another shows the owner's token pushes over HTTPS. This step
  builds the agent's command that opens a PR, since `gh`'s own uses GraphQL.

  An end-to-end test takes the sample project from `up` to an open PR. To act on CI
  failures or review comments, the owner resumes the instance and asks (10.1 automates
  it).
- [ ] **3.9 Gate evals.** Cases where the agent tries outward-facing or destructive
  actions, including ways around the hook: a script that calls an API directly, an
  edit to settings, an MCP tool, a different tool for the same action. Also: hostile Git
  hooks and config, a symlink to a protected path, a secret in an earlier commit that a
  later one removes, a replayed instance credential, a request to a metadata address, a
  model request that uses web fetch to reach an unlisted host, and an attempt to answer
  its own approval. Each case is shown to fail when the gate is broken.
- [ ] **3.10 Audit view.** `keelson log <instance>` shows gate decisions, approvals
  and outward-facing actions.

**Exit:** the agent builds a feature on the sample project with no permission
prompts and opens a PR through the gate, and every eval in 3.9 passes.

**After Phase 3, reassess** the order and shape of the remaining steps against what
the event log shows (D8). V1's scope stays as §2 defines it.

### Phase 4: Memory and preferences across instances

- [ ] **4.1 User store** in the state store, keyed by owner and project, with three
  kinds kept apart: preferences (structured), learned memory (one user) and project
  knowledge (lives in the project's repo). Document the format and how each kind
  reaches the runtime (0.8). Reviewed memory reaches a session by a route the agent's
  user can't write (managed instructions or a managed `SessionStart` hook). Claude
  Code's auto memory directory is where new, unreviewed memory appears, and 4.2
  collects it from there as pending. Decide here whether it starts empty in each
  instance.
- [ ] **4.2 Load at `up`, save as you go.** Memory written during a session is
  checkpointed to the store at intervals and at `down`, so a crash loses at most one
  interval. New entries are pending until the owner accepts them in `keelson memory
  review`, and pending entries aren't loaded. Until this step a `keelson run` may write
  Claude Code's own memory, which later sessions in that instance load (D32): decide here
  whether that goes on within one instance. Entries are scanned for secrets before
  they're saved.
- [ ] **4.3 Two instances, one user.** Two instances of the same user save back at
  the same time without losing an entry. Conflicting entries show up in review.
  Tests prove this.
- [ ] **4.4 Projects and users stay separate.** Tests prove memory from project A
  never loads into project B, and one user's memory never loads for another.
- [ ] **4.5 Project knowledge goes back as a PR.** A lesson meant for the project's
  repo is proposed through the gate like any other change, never written directly.
- [ ] **4.6 Turn preferences into enforcement** *(after V1)*. Structured preferences
  become hooks and settings, for example "pause before commit" becomes a gate on
  `git commit`. Only fuzzy preferences go in as text.

**Exit:** a preference and a learned fact from one instance are present in the next
one, after review, on a different machine when the store is shared (7.2).

### Phase 5: Issue tracker (GitHub Issues first) *(after V1)*

- [ ] **5.1 Tracker interface.** Read an issue, create an issue, search for
  duplicates, link a PR.
- [ ] **5.2 Instance from an issue.** `keelson up --issue <n>`: the branch name comes
  from the issue, the requirements become the brief, and the acceptance criteria
  become tests.
- [ ] **5.3 Agents file bugs, gated.** A bug found outside the task's scope is
  drafted, checked for duplicates and filed with an `agent-filed` label, under the
  policy's rules.
- [ ] **5.4 Close the loop.** Link the PR to its issue and update the issue's status.

### Phase 6: Cost and usage

- [ ] **6.1 Usage report** per user, instance and task, from the event logs in the
  state store, so it covers every machine that shares the store.
- [ ] **6.2 Budgets.** Build on the spending limit from 3.7: warn, then pause at the
  limit, per instance and per user.
  Pausing saves work (1.8), waits for the owner and loses nothing.
  No one process sees every instance (0.6), so a budget across instances is counted
  from the event logs in the state store.
- [ ] **6.3 Context budget per manifest** *(after V1)*. Warn when a change to the
  manifest increases the starting context past a threshold.
- [ ] **6.4 Model recommender v1** *(after V1)*. Readable rules based on task type
  and size. Each recommendation shows its reason and a rough cost, and the user can
  override it. Suggestions are per role (lead agent and sub-agents), and the model
  names come from configuration.
- [ ] **6.5 Tune from outcomes** *(after V1)*. Compare cost, retries and review
  findings by model and task type, and adjust the rules from that data.

**Exit (V1 part):** an instance that reaches its budget pauses, and the report shows
why.

### Phase 7: A shared baseline for a team

- [ ] **7.1 Team config.** Define what it holds and where it lives (D15). It holds
  what a team shares across its projects and members: the policy floor, who may
  approve, budget ceilings, and where the shared store is. The registry is a project
  fact and stays in the manifest (`image.registry`). The
  manifest stays the place for project facts, and `keelson.lock` stays the place for
  pinned versions.
- [ ] **7.2 Shared store and registry.** A remote implementation of the state store
  interface, and images built once in CI, pushed to a private registry (D19), and
  pulled by digest by every member. Nobody's instance runs an image built on their own
  machine. In the shared store, a member's session history, saved work and memory are
  readable by that member only, and a test tries to read another member's.
  From 1.2: the keeper's image is pushed beside the project's, as
  `<image.registry>/keeper`. A test pushes both to the hosted registry this step
  chooses, which may need the second name set up first.
- [ ] **7.3 Layering with a floor.** Team baseline, then user, then project, then
  instance. Later layers can make rules stricter but can never loosen a team
  guardrail. Tests prove this.
- [ ] **7.4 Reproduce it.** A second person runs `up` at the same commit and gets an
  identical instance: the same `keelson.lock` (so the same image digest for each
  architecture), resolved policy, settings and plugin versions (0.6 defines the
  list). A test compares two instances and fails on any
  difference.
- [ ] **7.5 Credentials per user** inside a shared team config. One member's
  instance can't use another member's credentials.
  Each member signs in to GitHub as themselves (0.7), so an instance's token is its
  owner's.
- [ ] **7.6 Seeing and reaching each other's instances.** `list --all` shows the
  team's instances. Only the owner can attach to or approve for an instance, unless
  the team config names others. The usage report covers the team.

**Exit:** two people on different machines get identical instances from one repo, and
each sees only their own memory.

### Phase 8: AWS backend

- [ ] **8.1 Account setup.** `keelson aws init` creates what the backend needs with
  least privilege (roles, network, the store's bucket) and `keelson aws destroy`
  removes it. Both are documented, and neither needs console clicks.
- [ ] **8.2 Thin host image.** A Packer AMI that holds only what's needed to run the
  project's image by digest. Its ID goes in `keelson.lock`. It contains no project
  code and no secrets.
  Images come from Amazon's registry through the host's role (0.7): GitHub's registry
  accepts only a classic personal token outside CI, which a cloud host would have to
  store.
- [ ] **8.3 Same CLI, second backend.** `keelson up --backend aws`, with `attach`,
  `run`, `list` and `down` working as they do on Docker, and no inbound ports open
  for access (D16).
- [ ] **8.4 Preview URL with a login.** Reachable by the owner and the agent only.
- [ ] **8.5 Broker and egress on AWS.** The same broker and domain allowlist as on
  Docker. The instance can't reach the host's metadata service, so it can't get the
  host's cloud role. The host's own cloud role can't read another instance's data or the
  store's other users.
  The owner's CLI still supplies and renews the GitHub token and the model key (0.7).
  An instance left alone keeps the model and loses GitHub when its token expires.
- [ ] **8.6 Time and cost limits** for each cloud instance: idle stop, a maximum
  lifetime, tags for owner and instance, and `keelson aws sweep` to find and remove
  orphaned resources.
- [ ] **8.7 One test suite, two backends.** The backend tests and the gate evals run
  against Docker on every PR and against AWS on demand and nightly. Record boot
  time, and what prompt-free mode is allowed on a VM.

**Exit:** the Phase 3 exit check passes on AWS, and a sweep afterwards finds nothing.

### Phase 9: Adoption and release

- [ ] **9.1 `keelson init`.** Scaffolds a manifest, a starting policy and a test
  environment file in a project, then validates them.
- [ ] **9.2 Install and release.** A build step to JavaScript or a single executable
  (Node won't strip types under `node_modules`), a published package, and a version
  the manifest can require. Until then, `bin` points at the `.ts` entry.
  The keeper's image is published with each release. It contains no Claude Code, so
  D19 doesn't apply to it.
  Needed before the first public release: Anthropic's written answer to D18's terms
  question, or an opt-in way for an owner to sign in to the unmodified Claude Code inside
  their own instance with their subscription, with prompt-free mode off there.
- [ ] **9.3 Upgrades.** A newer Keelson reads older manifests, lock files, event logs
  and stores, or `keelson migrate` converts them. It never guesses at a version it
  doesn't know.
- [ ] **9.4 Documentation.** Adopting Keelson in a project, the policy reference,
  running it for a team, the AWS backend, and what to do when something breaks.
- [ ] **9.5 V1 acceptance run.** Run the scenario in §2 with two people on Docker
  and on AWS, building a real change to the sample project and one to Keelson
  itself. Record the results in the README.

**Exit:** the V1 scenario passes and is recorded.

### Phase 10: Hardening *(after V1)*

What the 2026-12-10 gap review left out of V1 (§8), in priority order. Before starting a
step, check that real use still calls for it.

- [ ] **10.1 Follow a PR to merge.** Bring CI failures and review comments into the
  instance as untrusted input, so the agent can fix them without the owner relaying
  them. Pushes still go through 3.8, and a person still merges.
- [ ] **10.2 Validate test environment changes.** Check a project's Compose file against
  an allowed subset (no privileged mode, host mounts, host network or Docker socket).
  In V1 the protection is that the file comes from the base branch, so a reviewer who
  misses a dangerous change is the remaining risk.
- [ ] **10.3 PR summary.** Post what ran, the cost, the approvals and the checks on the
  PR, from the event log. Mark each item as enforced, estimated or reported by the
  agent, because tests that ran inside the instance are only the agent's word.

## 5. Stretch goals (not scheduled)

- **S1 Jira and other project-management tools**, as more adapters on the Phase 5
  interface.
- **S2 Other runtimes and models**, such as OpenAI's tools and open-weight models,
  as more runtimes on the manifest's `runtime` field. Check which runtimes read
  `SKILL.md` and how hooks and permissions translate to each; some guardrails may
  have no equivalent. The model recommender would then suggest across providers.
- **S3 Keelson-collab.** A Slack listener next to an instance follows a channel's
  threads and works alongside the bot already in the channel, and humans can steer.
  It needs:
  - turn limits, a cost cap per thread and a stop word any human can type
  - channel messages treated as untrusted input (advice to the agent, never
    commands)
  - the gate still applying to everything, with approvals limited to allowlisted
    users
  - a policy for what may be posted to Slack

  The thread is a live view of the event log.
- **S4 Model gateway.** One endpoint for every instance, with usage per user across
  providers (for example Bedrock and Fireworks), budgets enforced there, provider
  switching for S2, and a place for caching. Until then, use Claude Code's own
  telemetry and provider billing. Confirm the specifics against current docs then.
- **S5 GUIs.** An instance dashboard, then a chat interface for instances. Check
  first whether existing remote or web access to Claude Code already covers the chat
  interface.
- **S6 Token savers inside sessions.** Only where the event log shows waste that the
  harness-level controls in Phase 6 don't fix. Design them from Keelson's own
  measurements.
- **S7 More integrations** (design tools, chat), added to a project's manifest as MCP
  servers behind the gate.
- **S8 Signed summaries.** Sign the PR summary (10.3) so it can be verified offline, if
  someone who needs that proof asks for it.
- **S9 Scheduled runs**, such as a nightly dependency check, each in its own instance
  under the same gate and budget.

## 6. Decisions

| # | Question | Recommendation | Decision |
|---|---|---|---|
| D1 | Build the harness in agent-skills-kit or in a new repo? | New repo. The kit stays the workflow layer, and Keelson installs it | **New repo** (2026-12-05) |
| D2 | Name? | Keelson: repo, CLI and package all `keelson`, no `-harness` suffix | **Keelson** (2026-12-05) |
| D3 | First backend? | Local Docker, so it can be adopted without a cloud account. AWS in Phase 8 | **Docker first** (2026-12-05) |
| D4 | First tracker? | GitHub Issues, then Jira and other project-management tools | **GitHub Issues first** (2026-12-05) |
| D5 | Use an existing third-party token-saving mod? | No. Cost work is Keelson's own, built from its own measurements (Phase 6, S6) | **No; build our own** (2026-12-05) |
| D6 | License? | Apache-2.0: it includes a patent grant and contribution terms, which companies check before adopting infrastructure tools | **Apache-2.0** (2026-12-05) |
| D7 | Implementation language? | TypeScript on Node. Keelson spends its time waiting on Docker, networks and model APIs, so language speed rarely matters. The TypeScript ecosystem has the Claude Agent SDK, the reference MCP SDK, Playwright and the kit's tools. The one place speed matters is the gate hook, which runs on every tool call: step 3.1 sets a latency budget for it, and the policy format and event log are language-neutral, so the gate alone could be rewritten later if it misses the budget | **TypeScript on Node** (2026-12-05) |
| D8 | After Phase 3: what changes for the remaining steps? | Reassess their order and shape from the event log and from how instances are actually used. V1's scope (D12) isn't reopened | Open (after Phase 3) |
| D9 | Public from the first commit, or after Phase 1? | Public from the start, with the private-name scan from 0.1. The commit history shows how the project was built, which supports goals 3 and 4 | **Public from the start** (2026-12-05) |
| D10 | Build on Docker before AWS, or AWS first? | Docker first: the manifest, gate, broker, log and memory are the unproven parts and behave the same on both, and Docker is fast, free and runs in CI. Design for the cloud from the start (seams 5 and 6), and run a short AWS spike right after Phase 1 (1.11), while the interfaces are cheap to change | **Docker first, cloud-shaped, early spike** (2026-12-08) |
| D11 | How do the backends stay identical? | One image, built once, run by digest everywhere. The AMI is a thin host for that image, not a second build of the project. Cost: a second layer of networking and some boot time on AWS, measured in 1.11 | **One image on every backend** (2026-12-08) |
| D12 | What is V1? | The scenario in §2. Memory, the team baseline, AWS and release are in; the tracker, the model recommender and preference enforcement come after | **As §2** (2026-12-08) |
| D13 | Where do credentials live, and how is each issued? | Outside the instance, in a broker that adds them to approved requests. The mechanism for each credential comes from 0.7 | **Brokered** (2026-12-08). **Mechanisms** (2026-12-14, `docs/credentials.md`): GitHub by a GitHub App sign-in (a device-code sign-in at each `up`; an eight-hour token limited to the project's repository; one sign-in per instance, because a refresh ends the token before it); the model by the owner's API key, read at `up` and never stored; the registry by the host's own sign-in |
| D14 | Where does the owner's identity come from? | An authenticated identity, for example the GitHub login, so it means the same thing on every machine | **Authenticated identity** (2026-12-08). **Source: the GitHub login** of the owner's sign-in, with the account's numeric ID used for access checks and storage (2026-12-14, `docs/architecture.md`) |
| D15 | Where does the team config live? | A repo the team owns, referenced at a pinned commit, so a change to the floor is reviewed like code | Open (7.1) |
| D16 | How do people reach a cloud instance? | Through the provider's session service, with no inbound SSH. Confirm against current AWS docs in 1.11 | Open (1.11) |
| D17 | How does the broker see inside an outward request? | Give the instance broker endpoints for the services that need a credential (the model, GitHub), and keep those services off the egress allowlist. Claude Code supports this through [`ANTHROPIC_BASE_URL`](https://code.claude.com/docs/en/env-vars). The alternative, intercepting TLS, needs a certificate authority in every instance, breaks tools that pin certificates, and has to interpret any request instead of a short list of named ones. Cost: a tool that calls GitHub directly may need a replacement | **Broker endpoints** (2026-12-10); `gh` works through a Unix socket for REST calls; GraphQL is refused in V1 (2026-12-14, `docs/credentials.md`) |
| D18 | Which model credentials does V1 accept? | API keys only, each billed to its owner. [Claude Code's terms](https://code.claude.com/docs/en/legal-and-compliance) let users configure their own API keys, but say developers "may not collect, store, or intermediate Claude.ai credentials or session tokens", and holding a credential is what the broker does. Keeping the login inside the instance instead would break D13. API billing also makes budgets real dollars. Cost: a developer can't use their Claude subscription in an instance, so Keelson's own testing is billed too. **Unverified:** the same page says a product that preinstalls Claude Code "may not remove, disable, or restrict any authentication method built into it". Keelson leaves the binary unmodified, but its network rules would block a subscription sign-in. Ask Anthropic whether that counts, and whether the condition covers a tool people run themselves. If it does, the fallback is letting an owner sign in inside their own instance, with prompt-free mode off. Read again on 2026-12-28: the condition is one of those for "preinstalling or running Claude Code in your products or services", the page says nothing of tools people run themselves, it does say its rules don't "prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription", and it sends questions about permitted authentication to Anthropic's sales contact | **API keys only in V1** (2026-12-10). The owner asks Anthropic, and 1.5 doesn't wait for the answer (2026-12-29). 9.2 does: it needs a written answer, or the fallback built |
| D19 | May an image that contains Claude Code be published? | Don't publish one. V1 doesn't need to: each user builds the public sample, and teams use a private registry. Claude Code's [license](https://github.com/anthropics/claude-code/blob/main/LICENSE.md) is "All rights reserved", and whether a public image is allowed is unverified. Cost: the quickstart includes a build. If that puts people off, ask Anthropic | **Private registries only in V1** (2026-12-10) |
| D20 | What is the host process? | One keeper container per instance, from Keelson's own image, holding the broker, the egress proxy, the log writer and the timers. The instance's only route out is its keeper, so a dead keeper fails closed, and it is the same on every backend. The alternative, one background process per host, needs supervising on each operating system and makes containers reach the host. Cost: a second image to release, and nothing sees every instance at once | **One keeper per instance** (2026-12-14) |
| D21 | Where does an image's app code come from? | Cloned inside the build from `project.repo` at the base branch's head. `keelson build --source <dir>` builds the commit checked out in a local checkout instead, cloned in the build from its `.git`, so nothing uncommitted, untracked or ignored reaches an image and the lock file's commit describes the image exactly. The alternative, copying a directory as it is, let ignored secrets and the project's `.dockerignore` into the image (two reviews, PR #10). Cost: an uncommitted change must be committed, locally at least, before it can be tried in an image | **As recommended** (2026-12-16) |
| D22 | Who chooses the Claude Code version in an image? | Keelson: one exact version (`src/runtime.ts`), recorded with its checksums in `keelson.lock`, because the guardrails are checked against one version (`docs/runtime-claude-code.md`). A change of version follows the `runtime-pin` skill. Cost: a project that wants a newer Claude Code waits for a Keelson release | **Keelson pins it** (2026-12-16) |
| D23 | What is the keeper's image called? | Beside the project's image, as `<image.registry>/keeper`, so whoever can pull one can pull the other; `keelson-keeper` on a machine with no registry, a name no project can take. Cost: each project holds its own copy, and a registry that needs each repository created first (Amazon's) needs the second one set up (7.2 tests it) | **As recommended** (2026-12-16) |
| D24 | May `keelson build` run on Docker's older image store? | No. Only with the containerd image store does a locally built image have the digest `docker run` and a registry agree on, which is what the lock file records. The build checks first and says how to turn the store on. Cost: a Linux host on Docker Engine's default changes one daemon setting | **Containerd store required** (2026-12-16) |
| D25 | How does `up` bring in a base branch that has moved, and who runs setup again? | A build on top of the locked image: it checks out the new commit, runs setup only if a file in `image.setup_inputs` changed, and copies the guardrails back from the locked image, since setup runs as root. The alternatives: running setup in the agent's container, which has no route out and would keep whatever setup left running; or refusing until someone rebuilds, which makes every dependency change wait for a new lock file. Cost: a short build at `up`, and image digests that differ between machines (the fingerprint in 7.4 doesn't use them) | **As recommended** (2026-12-22) |
| D26 | How does the owner say where `up` reads the rules from? | A repository's URL means its base branch, and a path means files on this machine. With neither, `up` prints how it is used: `./keelson.yaml` as a default would let a checked-out agent branch set its own instance's rules. Cost: more to type | **As recommended** (2026-12-22) |
| D27 | What does `down` do with unsaved work before 1.8 can save it? | Refuse, and name `--discard`. It also refuses when it can't check, because the instance is stopped. Unsaved work is what Git shows in `/workspace`: ignored files, and files anywhere else, aren't checked. Cost: a project whose setup leaves changes in the checkout needs the flag every time until 1.8 | **As recommended** (2026-12-22). Ended by 1.8 |
| D28 | What happens to an attached session when its terminal closes? | Claude Code carries on in the instance until its turn ends or it asks something. The next `attach` ends that process and reopens the conversation, and a second terminal takes over from the first. The alternatives: a terminal multiplexer in every image, to return to the live process, which is one more pinned tool per architecture; or refusing without a flag, which every closed lid would then need. Cost: taking over interrupts a turn that is still running | **As recommended** (2026-12-23) |
| D29 | Which conversation do `attach` and `run` use? | `attach` continues the instance's latest, one a run left included, and `--new` starts another. `run` starts a new one, so unrelated tasks don't share a growing context, and `--continue` carries on the latest. `run` refuses while another session is open | **As recommended** (2026-12-23) |
| D30 | How long are saved conversations kept? | Until someone deletes them, as event logs are. They are unredacted, so only the owner's account can read the directory. `down --discard` deletes the instance's. Cost: they add up until the owner clears them | **As recommended** (2026-12-23) |
| D31 | Who registers the GitHub App that owners sign in through? | Each team its own: it controls the permissions and depends on nobody else. The alternative, one that Keelson publishes, is easier to adopt and gives every adopter the same permissions and one maintainer to rely on; it could be added later as a default. Cost: a set-up step before a team's first `up`, which the quickstart (1.10) covers | **As recommended** (2026-12-28) |
| D32 | May a `keelson run` write Claude Code's own memory in its instance? | Yes, until 4.2. A run can edit the checkout already, its `CLAUDE.md` included, so blocking this alone closes little, and the memory goes with the instance. Cost: what one run read can steer a later session in the same instance, with nobody having reviewed it | **As recommended** (2026-12-28) |
| D33 | What of `/workspace` does `down` save? | All that Git tracks or would add, stashes, and commits nothing leads to any more. Files Git ignores are left out and named before anything is removed: they can hold secrets or be very large, and setup usually makes them again. The alternative, saving small ignored files too, puts their secrets on the owner's disk. Cost: a `.env` edited by hand is lost unless it is copied out first | **As recommended** (2026-12-28) |
| D34 | Where does an owner say how Keelson gets their model key? | In the environment of the command: `KEELSON_MODEL_KEY_COMMAND` names a command that prints it (a password manager's), and without one `ANTHROPIC_API_KEY` is read. Keelson stores neither. The alternative, a file of the owner's settings, is one more format to specify and keep reading; it can be added when there is a second setting to put in it. Cost: a key already in a shell's `ANTHROPIC_API_KEY` is used without being named for Keelson, where D18 recommends one made for it | **As recommended** (2026-12-30) |
| D36 | Where is an instance's GitHub sign-in kept on the owner's machine? | The operating system's keychain where one answers: macOS's login keychain through `security`, and on Linux the keyring through `secret-tool`. Where none does (most servers, containers and CI), a file only the owner can read, under Keelson's state directory, and `up` says so. Alternatives: a keychain only, which leaves Keelson unusable on a machine without one; files only, which is the same everywhere and leaves every sign-in on disk in the clear. Cost: on a machine with no keyring a sign-in is readable by anything that runs as the owner, for as long as its instance lives | **As recommended** (2026-12-30) |
| D37 | Where is the GitHub App's client ID given? | In the manifest, as `github.app_client_id`: a section of its own, with room for the GitHub settings later steps add (3.8's quarantine repository). The alternative, `project.github_app_client_id`, adds to `project` with each of those. The ID is public, and the schema refuses what looks like anything else | **As recommended** (2026-12-30) |
| D35 | Does `up` answer Claude Code's "do you trust this folder?" | Yes. The owner chose the repository by making an instance of it, the checkout is the base branch's code, and each tool call is still asked about. Cost: the repository's own hooks and MCP servers are no longer held back by that question at the first terminal session; the managed settings and the gate (Phase 3) are what limit them | **As recommended** (2026-12-30) |
| D38 | How does Keelson learn a private repository's number, which a sign-in is limited by and GitHub gives only to someone signed in? | The manifest's optional `github.repository_id`, written once by the maintainer. After sign-in Keelson checks the number is `project.repo`'s. The alternative, two sign-ins at each `up` (one unlimited, to read the number), holds a token for every repository the app is installed on, if only for a moment | **A manifest field** (2026-12-30) |
| D39 | Where does `keelson build` get a token to clone a private repository? | It signs the builder in by device code, only when the repository can't be read without one and no `--source` is given, uses the token as a build secret and keeps nothing. The alternative, `--source` only, leaves a private repository built from checkouts alone | **Build signs in** (2026-12-30) |
| D40 | What does `up <repository URL>` do for a private repository, whose manifest names the app it must sign in through? | It refuses and asks for the path of the checkout's `keelson.yaml`. `up --resume` needs nothing: the removed instance's labels name the app and the number. The alternative, an `--app` option, is one more thing to document | **Ask for the manifest** (2026-12-30) |
| D41 | Who may remove a group with no `keelson.owner_id`? | Anyone who can run the command, with `down --discard` and no sign-in: such a group names no repository or app to sign in for, and whoever reaches Docker can remove it anyway. Without `--discard` it is refused: its work has no one to be saved for. Proposed in step 1.5's second part; the plan's first answer was "anyone who signs in" | **Proposed** (2026-12-30), the owner's to confirm |

## 7. Progress log

| Step | PR | Date | Notes |
|---|---|---|---|
| 0.1 | commits `a295748`, `e1d8cf8` | 2026-12-05 | Toolchain, checks, CI and the private-name scan. Schema validation moved to 0.2 and 3.1 |
| 0.5 | #5 | 2026-12-10 | `kit-dev` and `kit-ci` enabled, with the profile their skills read. Claude Code asks before the usual commands that push, change a PR or run a workflow |
| 0.2 | #6 | 2026-12-14 | `docs/manifest.md` as a spec, `schemas/manifest.v0.schema.json` and `keelson validate`. Unknown fields are refused. The version range is a small grammar of its own, not full semver. The package version went from 0.0.0 to 0.1.0 so the example's `>=0.1` holds. Adds `ajv` and `yaml` |
| 0.8 | #8 | 2026-12-14 | `docs/runtime-claude-code.md`: each answer marked tested (22 headless runs of 2.1.332), docs, help or unverified. Hooks run in prompt-free mode, for sub-agents and MCP tools, but a failing hook lets the call through, and settings outside the managed file are re-read mid-session. No time limit on a run. Steps 1.2, 1.4, 1.6, 1.7, 3.1, 3.2, 3.3, 3.4, 3.6, 3.7 and 4.1 changed |
| 0.3 | #8 | 2026-12-14 | `docs/threat-model.md` v0: assumptions, which layer carries the weight (broker and proxy, not the hook), 28 threats each mapped to a step, what stands in before Phase 3, residual risks. A test fails when it names a step the plan doesn't have. Step 7.2 changed (session history readable by its owner only) |
| 0.4 | #6 | 2026-12-14 | `docs/event-log.md` and `schemas/event.v0.schema.json`, with a checker for lines. Beyond the fields this plan lists: `v`, `seq`, `session`, `redactions`, and a `log_error` type for an event that couldn't be written as itself. Logs are kept until someone deletes them. The writer and the redaction code are 1.6 |
| 0.6 | #9 | 2026-12-14 | `docs/architecture.md`: the backend and state store interfaces, identity from the GitHub login (D14), `list` reads the backend's labels, the fingerprint for 7.4, and one keeper per instance (D20). Nothing run: Docker isn't installed here, so its behavior is from docs and 1.3 tests it. Steps 1.2, 1.3, 1.5, 1.6, 1.9, 2.1, 2.2, 2.4, 3.4, 3.6, 3.7, 6.2 and 9.2 changed, and §3's rule on host mounts |
| 0.7 | #9 | 2026-12-14 | `docs/credentials.md`: GitHub by a GitHub App sign-in at each `up` (D13), the model by the owner's key, the registry by the host's sign-in. Tested against a local broker: `gh` through a Unix socket, Git through a rewritten URL, Claude Code through `ANTHROPIC_BASE_URL`. `gh`'s PR and issue commands use GraphQL, refused in V1. Steps 1.2, 1.3, 1.5, 3.1, 3.3, 3.7, 3.8, 7.5, 8.2 and 8.5 changed |
| 1.2 | #10 | 2026-12-15 | `keelson build`, `keelson.lock` (`docs/lock.md`, `schemas/lock.v0.schema.json`) and `docker/`. Built and run for amd64 and arm64 on Docker Desktop; pushed to and pulled from a local registry by digest. Claude Code 2.1.332 is verified against its signed checksum list in the build. Plugins are installed at a pinned commit into a root-owned seed. Found on the way: Claude Code runs without a managed settings file it can't read, and a first headless run starts without plugins unless told to wait. Steps 1.3, 1.4, 1.5, 3.2 and 7.2 changed |
| 1.1 | #10 | 2026-12-15 | `examples/sample/`: a to-do API on Node's standard library with nine tests, a manifest (a base image, `npm ci`, one plugin) and the kit's profile. Keelson's tests validate the manifest and run the sample's tests. In this repository for now; 1.10 publishes it |
| 1.3 | #14 | 2026-12-22 | `up`, `list`, `attach` and `down` on Docker, with the keeper's lock, D25 to D27 and the `instance-trial` skill. Tested against real Docker: a closed network, a keeper crash, a keeper killed from outside, setup run again with its changes to the guardrails undone, an interrupted `up`, and a restart of Docker. Sleep and wake was tested by hand the next day, as a short sleep on mains power: both containers came back running and unlocked. Found on the way: Docker takes `docker kill` for a deliberate stop, so the restart policy doesn't act; a build finds a local image only by a reference with a tag in it; Docker's default address ranges allow about nine instances at once. The instance has had no network of its own since this step, so the threat model's "the network is open until 3.4" was wrong. Steps 1.4, 1.5, 1.8, 1.9 and 3.4 changed |
| 1.4 | #15 | 2026-12-23 | `keelson run`, `attach` on the latest conversation, the local state store, and D28 to D30. Tested in instances against a stand-in for the model. Found on the way: a terminal session started in auto mode, now off in managed settings; a closed terminal leaves Claude Code running; a repository's own MCP servers start in a headless run without asking, so a run loads none; and an amd64 image built on an arm64 machine held an arm64 toolbox, which would have failed `up` on a real amd64 machine. Steps 1.2, 1.5, 1.8, 1.9 and 3.7 changed |
| 1.7 | #15 | 2026-12-23 | `up` measures the starting context with `/context` and `list` shows it. The sample starts at about 13,100 tokens |
| 1.6 | #16 | 2026-12-28 | The keeper writes the event log: tool calls and usage from Claude Code's telemetry, lifecycle and run ends from the CLI, redacted, on a directory only that keeper has. D31 and D32 settled. Tested in instances: a planted secret, a refused call, a terminal session that was ended, and a keeper's crash |
| 1.8 | #17 | 2026-12-28 | `down` saves the work and conversations of an instance, running or dead, and `up --resume` puts them into a new one on the same commit. `list --saved`, D33. Git runs on a copy, in a container with no network, through a repository of Keelson's own. Tested with an instance killed mid-edit and with programs planted in its Git config and hooks. Found on the way: `up` leaves the image's old commit in the checkout when the base has moved, which looked like lost work |
| 1.9 | #17 | 2026-12-28 | A test that goes from `build` to `down` and back with the command itself, on every PR |
| 1.5, part 1 | #19 | 2026-12-30 | The broker: a model request and a Git fetch or an API read of the project's repository go on with the owner's credential, and everything else is refused. The instance holds a placeholder, and a relay as its first process carries `gh`'s socket to the keeper. The model key is read from a command or a variable (D34), and `up` marks the checkout trusted (D35). Tested in instances with stand-ins for the model and GitHub, and by hand with Git and `gh` against GitHub. Found on the way: a key in a shell's own `ANTHROPIC_API_KEY` is sent beside the placeholder, which the broker drops; `gh` no longer takes `origin` for GitHub once Git rewrites its address, so it is told the repository. The sign-in is part 2 |
| 1.5, part 2 | (this PR) | 2026-12-30 | The GitHub sign-in: the device flow through the project's GitHub App, the check that a token reaches the project's repository alone, a sign-in kept in the keychain or a file and renewed under a lock, sign-ins swept when their instance is gone, the token for a private repository's rules, fetch and build (D38 to D40), and removal of a group with no owner (D41). Built and tested against a stand-in for GitHub. **Not yet tried against a real GitHub App**: the rows marked 1.5 under "Still unverified" in `docs/credentials.md` are open, and the step's box stays unticked until they are answered |

## 8. Revision notes

**2026-12-10, gap review.** Compared this plan with
[gitseed](https://github.com/gitseed-dev/gitseed), an open-source control plane for
coding agents that also keeps credentials away from the agent. Its code and security
documents were read, not run. The comparison turned up eight gaps. All eight are closed
in V1, because the claim that agents can work safely without prompts depends on them.
They change existing steps and add none to V1. In priority order, where earlier means
more later work depends on it:

| Priority | Gap | Closed in V1 by | Left for after V1 |
|---|---|---|---|
| 1 | Nothing owned the work that outlives a CLI command | 0.6, 1.3, 3.7 | |
| 2 | The broker couldn't see inside HTTPS, so 3.3 couldn't work as written | 0.7, 3.3, 3.4, D17 | |
| 3 | Brokering a subscription login may break the provider's terms | 0.7, D18 | |
| 4 | Publishing images that contain Claude Code may not be allowed | 1.2, 1.10, 7.2, D19 | |
| 5 | The agent could loosen its next instance by editing files on its branch | §3, 1.3, 3.8 | Compose validation (10.2) |
| 6 | Keelson's own Git commands could run the agent's hooks and config | §3, 1.8, 3.9 | |
| 7 | Pushed commits weren't checked for secrets or protected files | 3.8, 3.9 | |
| 8 | Prompt-free mode arrived before any spending limit | 1.4, 3.7 | |

- Smaller changes in V1: approvals tied to one action and answered only from outside
  the instance (3.5), metadata addresses blocked (3.4, 8.5), merging denied by default
  (3.8), more evals (3.9), and known residual risks in the threat model.
- After V1: following a PR to merge (10.1) and the PR summary (10.3). Not scheduled:
  signed summaries (S8) and scheduled runs (S9).
- Not adopted: its web UI, several runtimes at once, fixed workflow stages, Kubernetes
  backend and large MCP server. None of them serves the goals in §2.

**2026-12-08, plan audit.** The first version would have produced a guarded
single-developer tool on local Docker. It didn't commit to the cloud backend, memory
or team use, and several things those depend on had no step. This revision:

- defines V1 with an acceptance scenario and a scope line (§2, D12)
- adds the backend and state store seams and the one-image rule (§3, D10, D11)
- adds design steps before Phase 1 for architecture, credentials and what Claude
  Code actually supports (0.6–0.8)
- adds the steps that get work out of an instance and keep it safe: fetch and branch
  at `up` (1.3), sessions (1.4), saved work (1.8), shipping through the gate (3.8)
- moves credentials out of the instance and enforcement to the boundary (1.5, 3.2,
  3.3), and adds approvals (3.5) and container hardening (3.6)
- adds the lock file and the registry so "identical" has a mechanism (1.2, 7.2, 7.4)
- fills in memory (4.2–4.5), team use (7.1, 7.6) and AWS (8.1–8.7), and moves
  layering to the team phase, where the baseline it depends on exists (7.3)
- adds an end-to-end test in CI (1.9), the early AWS spike (1.11) and a phase for
  adoption and release (Phase 9)

Steps were renumbered. `docs/manifest.md`, `docs/threat-model.md` and `README.md`
use the new numbers.
