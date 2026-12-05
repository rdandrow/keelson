# Plan: Keelson v1

Status: **not started**. Created 2026-12-05. Tick a step's checkbox and add its
**Progress log** row in the PR that completes it. Build it with `kit-dev:work-step`
(once the kit is enabled here in step 0.5), one step per PR unless a step says
otherwise, following `CLAUDE.md`'s **Before opening a PR**.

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

1. **Show advanced agent workflows built, maintained and used.** Each phase ships
   something that works and can be demoed.
2. **Show an approach to AI built on infrastructure you can trust, not vibe coding**:
   guardrails, evals, a threat model, measured results, and decisions recorded with
   their reasons.
3. **Others can adopt it.** It runs on local Docker with no cloud account. Project facts
   live in a manifest, and the quickstart works on a public sample app.
4. **A small team can share a baseline**: a pinned team config, so every member's
   instances are identical.

## 3. Constraints (apply to every step)

- The rules in `CLAUDE.md`: no project facts in core, gates fail closed, disposable
  instances, no secrets at rest, outward actions gated, measure first.
- **Four seams, decided now so later goals don't force a rewrite.** Each is a field
  or a choice, not an abstraction layer:
  1. Every instance has an **owner** (a username).
  2. Every instance writes one **append-only event log**.
  3. The manifest names the **runtime** (`claude-code` is the only one for now).
  4. **Model endpoints are configuration**, so a gateway can be put in front of them
     later.
- **Claude Code is the only runtime** until stretch goal S2.
- Docker is the only backend until Phase 8.

## 4. Phases

### Phase 0: Foundation

- [ ] **0.1 Repo basics.** Apache-2.0 `LICENSE` and `NOTICE` (done 2026-12-05), the
  TypeScript and Node toolchain (Node pinned in `.nvmrc`, strict `tsconfig`, schema
  validation for manifests and policies), a check command,
  CI with pinned actions and a read-only token, `.gitignore`, and a scan for private
  names, as in the kit's `scan-terms.sh`. Note for the first npm release: Node won't
  strip types from files under `node_modules`, so publishing needs a build step to
  JavaScript (or a single executable). Until then, `bin` points at the `.ts` entry.
- [ ] **0.2 Manifest spec v0.** Finish `docs/manifest.md`: every field, its
  defaults, and which phase reads it. Add a JSON Schema and a validator command.
- [ ] **0.3 Threat model v0.** Fill in `docs/threat-model.md` and map each threat to
  the step that addresses it.
- [ ] **0.4 Event log schema v0.** One JSON object per line. Common fields are `ts`,
  `instance`, `owner`, `type` and `reason`. Types include `tool_call`, `gate`,
  `usage`, `model_choice`, `lifecycle` and `outcome`. Version the schema from the
  start.
- [ ] **0.5 Use the kit here.** Enable agent-skills-kit's `kit-dev` and `kit-ci` and
  create this repo's `.claude/project-profile.md`.

### Phase 1: A preloaded instance on Docker

- [ ] **1.1 Image build from a manifest.** Includes the app checkout, dependencies,
  Claude Code, the manifest's plugins, settings, hooks and MCP configs. Builds are
  reproducible, with base images and tools pinned.
- [ ] **1.2 CLI lifecycle.** `keelson up <manifest>`, `list`, `attach`, `down`.
  Every instance has an owner, and `list` shows owner, age and status.
- [ ] **1.3 Event log writer.** Hooks in the instance append tool calls, usage and
  lifecycle events. The log is written outside the container, so it survives
  `down`.
- [ ] **1.4 Measure starting context.** Record the context size at the start of the
  first turn (skills, plugins, MCP servers, rules) and show it in `up` and `list`.
- [ ] **1.5 Credentials per instance.** Issued at `up`, scoped to the instance,
  never written into the image, and revoked at `down`.
- [ ] **1.6 Public sample app.** Write a manifest for a small public app, so the
  quickstart works for anyone.

### Phase 2: Disposable test environment

- [ ] **2.1 Manifest `test_env`.** Services (Compose), seed command, readiness check
  and preview port.
- [ ] **2.2 Preview URL** for each instance, reachable by the agent and by the owner.
- [ ] **2.3 Teardown that always runs.** Runs on `down`, on errors and on interrupt,
  and checks afterwards that no containers, volumes or networks are left behind.
- [ ] **2.4 Idle timeout.** Pause or stop an instance after the manifest's
  `limits.idle_timeout`, and log it.

### Phase 3: Trust layer

- [ ] **3.1 Policy file and gate.** A `PreToolUse` hook checks each action against
  the project's policy. Every decision (allow, deny or ask) is logged with its reason.
  The hook fails closed. Set a latency budget for the hook, since it runs on every
  tool call, and measure it in CI (D7).
- [ ] **3.2 Work without prompts, but only inside the gate.** Prompt-free mode is
  allowed only in an instance where the gate is active. Startup refuses it
  otherwise.
- [ ] **3.3 Network egress allowlist** for each instance, set from the manifest.
- [ ] **3.4 Gate evals.** Cases where the agent tries outward-facing or destructive
  actions. Each case is shown to fail when the gate is broken.
- [ ] **3.5 Audit view.** `keelson log <instance>` shows gate decisions and
  outward-facing actions.

**After Phase 3, reassess** phases 4–8 against what the event log shows (D8).

### Phase 4: Memory and preferences across instances

- [ ] **4.1 User store** kept outside instances, with three kinds kept apart:
  preferences (structured), learned memory (one user) and project knowledge (lives
  in the project's repo).
- [ ] **4.2 Load at `up`, save back before `down`.** Memory written during a session
  is reviewed before it's kept.
- [ ] **4.3 Turn preferences into enforcement.** Structured preferences become hooks
  and settings, for example "pause before commit" becomes a gate on `git commit`.
  Only fuzzy preferences go in as text.
- [ ] **4.4 Layering with a floor.** Team baseline, then user, then project, then
  instance. Later layers can make rules stricter but can never loosen a team
  guardrail. Tests prove this.
- [ ] **4.5 Projects stay separate.** Tests prove memory from project A never loads
  into project B.

### Phase 5: Issue tracker (GitHub Issues first)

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

- [ ] **6.1 Usage report** per user, instance and task, from the event log.
- [ ] **6.2 Budgets.** Warn, then pause at the limit, per instance and per user.
  Pausing waits for the owner and loses no work.
- [ ] **6.3 Context budget per manifest.** Warn when a change to the manifest
  increases the starting context past a threshold.
- [ ] **6.4 Model recommender v1.** Readable rules based on task type and size. Each
  recommendation shows its reason and a rough cost, and the user can override it.
  Suggestions are per role (lead agent and sub-agents), and the model names come
  from configuration.
- [ ] **6.5 Tune from outcomes.** Compare cost, retries and review findings by model
  and task type, and adjust the rules from that data.

### Phase 7: A shared baseline for a team

- [ ] **7.1 Team config.** Pins the image recipe, plugin versions, policy and
  integrations.
- [ ] **7.2 Reproduce it.** A second person runs `up` from the same team config and
  gets an identical instance. Write a test that checks this.
- [ ] **7.3 Credentials per user** inside a shared team config.

### Phase 8: AWS backend

- [ ] **8.1 Packer AMIs** built from the same manifest.
- [ ] **8.2 Same CLI, second backend.** `keelson up --backend aws`.
- [ ] **8.3 Time and cost limits** for each cloud instance, plus cleanup of orphaned
  resources.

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
| D8 | After Phase 3: what changes for phases 4–8? | Reassess from the event log and from how instances are actually used | Open (after Phase 3) |
| D9 | Public from the first commit, or after Phase 1? | Public from the start, with the private-name scan from 0.1. The commit history shows how the project was built, which supports goals 1 and 2 | **Public from the start** (2026-12-05) |

## 7. Progress log

| Step | PR | Date | Notes |
|---|---|---|---|
