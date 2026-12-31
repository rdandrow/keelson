# Threat model v0

The claim this page has to support: **agents can work without prompting inside an
instance because the instance is isolated, disposable, holds no long-lived
credentials, can't change its own guardrails, and every action that reaches outside
it is checked at the boundary.** If any of those parts fails, prompt-free mode is
unsafe, and step 3.7 refuses to start it or pauses the instance.

Version 0 is the model the plan is built to. It names each threat and the plan step
that addresses it, and each of those steps ships the test that shows the defence
works. It is revised when a step lands differently from what is written here, and
reviewed as a whole at the end of Phase 3 (plan D8). Step numbers are the plan's
(`docs/plans/keelson-v1.md`), and a test fails when this page names a step the plan
doesn't have.

## What the model assumes

- **The agent is treated as hostile.** Nobody expects it to be, but anything it reads
  can instruct it, and a defence that holds only while the agent behaves isn't one. In
  a trial the model declined to delete its own hook, then did it when told it was a
  test (`docs/runtime-claude-code.md`). That is judgment, and this model doesn't count
  it.
- **Inside the instance, the agent can do anything its user can:** run any program,
  write any file that user owns, start a second agent with different settings, and
  read everything the instance holds. The defences are the instance's walls and what
  is kept outside them, not rules about what the agent runs inside.
- **The owner, the host and the host's Docker are trusted.** So are the model
  provider, GitHub and the registry, to do what they say. A malicious owner, a
  compromised laptop and a compromised provider are out of scope.
- **Reviewers are trusted but can miss things.** Where a defence is "a person reviews
  it", the residual risks say so.

## Assets

- Source code and unreleased work
- Credentials: GitHub tokens, model API keys, registry and integration tokens
- The owner's accounts and the things they can publish to: repos, issues, Slack
- User memory and preferences
- Money: model usage and cloud resources
- The event log, as the record of what the agent did
- Session history, which holds everything the agent read and every command's output
- The host, and the other instances on it

## Actors and inputs

- The owner, and other team members
- The agent, which may be manipulated by the content it reads
- **Untrusted content the agent reads:** the repo itself, issue text, dependency
  code, web pages, tool and MCP server output, and Slack messages (S3)

## Trust boundaries

1. Instance and host (container or VM isolation)
2. Instance and the network (egress allowlist)
3. Instance and outside services (the gate, and the broker that holds credentials)
4. The agent and its own guardrails (settings, hooks, policy, event log)
5. One user's memory and another's; one project's memory and another's
6. One user's instance and another's (attach, approvals, preview URL)
7. Team baseline and user overrides (layering with a floor)
8. The agent's work branch and the base branch, which sets the next instance's rules

## Which defence carries the weight

Three layers check an outward action. They aren't equal, and step 0.8's trials are
why (`docs/runtime-claude-code.md`).

| Layer | Sees | Can the agent get past it? |
|---|---|---|
| The gate hook (3.1) | Each tool call Claude Code makes, before it runs | Yes: a script, or a second agent started from the shell, makes calls no hook sees. The hook gives a fast answer and a readable reason |
| The broker (1.5, 3.3) | Every request to a service that needs a credential | No. The credential is outside the instance, so a request that skips the broker has none |
| The egress proxy (3.4) | Every other connection, by host name | No. There is no other route out. It can't see inside a request to a host it allows |

So a threat counts as addressed only when the broker or the proxy stops it, or when
it needs nothing outside the instance. A row below that names only the hook would be
a gap.

## Threats → which step addresses each

### Outward actions

| Threat | Addressed by |
|---|---|
| Prompt injection from repo, issue, tool output or Slack content leads to an outward action | 3.1 gate, 3.3 enforcement at the broker, 3.4 egress, 5.3 gated filing, S3 rules |
| A script or MCP tool performs an outward action the hook never sees | 3.3 enforcement at the broker, 3.4 egress, 3.9 evals for ways around the hook |
| The agent starts a second agent with no hooks (another `claude` process with other settings, or another program) | 3.3 and 3.4: it has no credential and no other route out. 3.2 tests it, 3.9 evals |
| The model's server-side tools reach a host the egress allowlist refuses | 3.3 refused at the broker, 3.9 evals |
| A request reaches the host's network or cloud metadata | 3.4 private and metadata addresses refused, 8.5 |
| The instance reaches a service on the host through the gateway address of either of its networks, which Docker's internal networks leave open | 3.4 tests that nothing on the host answers there, from the agent's container and from a service |
| Claude Code sends a credential it finds to wherever its base URL points (in a trial it sent a machine's own sign-in) | 1.5 the image holds no sign-in, the base URL is the broker's in settings a shell can't change, and a test shows a request carries only a placeholder. What a process in the instance puts in its own environment is sent too, to the broker, which drops it |
| A project's manifest names where model requests go (`agent.model.endpoint`), and the owner's model key goes with them | 1.5 the address is `https://` and plain letters only, and its host is the one a machine reads there (no number that stands for another address), so it goes to the host it reads as, and `up` names one that isn't the provider's own before the keeper is handed the key. Residual until 1.5's second part decides it: the owner is told, not asked |
| A body sent behind a request that only reads is taken by GitHub as a second request, which the broker never routed | 1.5 the broker refuses a `GET` or `HEAD` with a body and sends none on, with a test |
| A GraphQL request hides a write the broker's route table can't read | 3.3 the broker refuses GraphQL in V1 |
| A GitHub token reaches more than the project's repository: GitHub ignores the limit at sign-in without an error when the app can't reach the repository, and a renewal may not keep it. Such a token reaches every repository that both the owner and the app can access | 1.5 the CLI checks each new or renewed token's reach and never uses one that isn't limited to the project's repository |
| Secret exfiltration | 1.5 credentials kept outside the instance, 3.4 egress, 1.6 redaction, 3.8 secret scan on every pushed commit, 4.2 secret scan on memory |
| An approved action changes before it runs | 3.5 an approval covers one exact action |
| Someone other than the owner, including the agent, approves a gated action | 3.5 approvals limited to the owner and named approvers and answered from outside the instance, 7.6 |

### The guardrails themselves

| Threat | Addressed by |
|---|---|
| The gate hook crashes, times out or prints bad output, and Claude Code runs the call anyway (its default) | 3.1 the hook blocks on failure and has one code path for every answer, with a case per failure; 3.3 the broker enforces regardless |
| The agent edits its settings, hooks, policy or event log. Claude Code re-reads settings files during a session, so one edit removes a hook set there | 3.2 the gate is set in managed settings the agent's user can't write, 1.6 the log is written from outside, on a directory its container has no way to |
| A program in the instance reports calls that never happened, or runs Claude Code without its reports, so the log misleads | 1.6 a report can only add `tool_call` and `usage` lines, which the format says are the agent's word; 3.1 and 3.3 log each decision themselves. A residual risk until then |
| A program in the instance makes the keeper hold or work through so much that it stops answering, or uses up the machine's memory | 1.6 limits on a report's size, on what all of them hold together and on how long one may take, no redaction pattern that can run for long, and a memory limit on the keeper's container; one that is ended comes back locked |
| The event log can't be written, and work goes on unrecorded | 1.6 `up` starts nothing without its first line, and the broker and the CLI refuse new work; 3.7 pauses a session that is already open |
| The gate fails or is bypassed | Fails closed (3.1), 3.7 refuses to start or pauses without it, 3.9 evals |
| The keeper (`docs/architecture.md`) stops, and nothing enforces or logs | 3.4 the keeper is the instance's only route out, so nothing is reachable while it's down; 3.7 a supervisor in the instance stops the agent; 1.3 the CLI stops an instance it finds without one |
| The keeper restarts and comes back without its credentials | 1.3 and 1.5: it is `locked` and the broker refuses until the owner's CLI hands them back |
| The agent loosens its next instance, or changes a CI workflow, by editing files on its branch | 1.3 rules read from the base branch, 3.8 protected paths |
| Hooks or config in the agent's repo run code outside the instance | 1.8 and 3.8 never run Git on that repo on the host: 1.8 runs it on a copy, with no network and none of the repo's config or hooks, 3.9 evals |
| A file name or link the agent makes leads a saved conversation out of its place, on the owner's machine or in the next instance | 1.4 a conversation is stored under its ID, the names in it are checked before they are paths, links are skipped, and nothing is unpacked |
| A user override loosens a team guardrail | 7.3 floor |
| A changed image, plugin or runtime version reaches instances unreviewed, or Claude Code updates itself | 1.2 lock file, pinned version with updates off, 7.2 images pulled by digest |
| The Claude Code binary or its checksum list is changed where it is downloaded from | 1.2 the build checks the list's signature against a key fingerprint held in Keelson, refusing a revoked or expired key, and the binary against the list and the lock file |
| The managed settings file can't be read, and Claude Code runs without it (its default) | 1.2 the image states the directory's mode, and a test starts a session as an ordinary user; 3.2 the agent's user can't bring it about, and a session doesn't start without it |
| `image.setup`, or an install script of a dependency it installs, changes the settings, plugins or Claude Code binary while the image is built: it runs as root | 1.2 the guardrails are copied in after setup, over a directory cleaned with the build's own tools, and a test's setup tries to change them. 1.3 when `up` runs setup again, they are put back from the locked image, with the same test. Root can still change the rest of the image (Git, the shell, system libraries), so 3.2 the supervisor compares the settings and the binary with what the build put in before a session, and 3.3 the broker enforces regardless |
| Usage or cost reported from inside the instance is wrong, so a budget never trips | 3.7 the broker counts usage on the responses it forwards; 1.6 marks each figure's source |

### Isolation between instances, users and the host

| Threat | Addressed by |
|---|---|
| Escape to the host | 3.6 container hardening, Phase 8 VM isolation |
| Destructive commands inside the instance | Disposable instance, 1.8 saved work, 2.3 teardown; host stays out of reach |
| Someone else reaches a preview URL or attaches to an instance | 2.2 and 8.4 owner-only preview, 7.6 access rules, 8.3 no inbound ports |
| One member's instance uses another member's credentials | 7.5 credentials per user, 8.5 host role limits |
| A keeper is taken over through a request it handles | 1.3 it has no backend powers, and 1.6 its store mount is its own instance's paths, so it can't reach another owner or another instance's data; 3.6 hardening applies to it too. It still holds the owner's model key and a GitHub token: a residual risk |
| A credential is read from a label, an environment variable or `inspect` output | 1.5 credentials reach the keeper over `exec`'s input only, with a test |
| The token a private repository is cloned or fetched with is left in a command's arguments, an image's layer or the lock file | 1.5 Git and the build are given it in a variable of the command, the build as a secret, with tests that no argument and nothing a build returns holds it. That the builder keeps a secret out of the image is Docker's documented behavior, which the step's trial looks for in a built image |
| A label on an instance or its saved work names another GitHub App or repository number than the project's, and the owner signs in through it | 1.5 only the manifest's own shapes are taken from a label; at `up --resume` the base branch's manifest must name the same app and number, or `up` stops; and any token is still checked to reach the repository in `keelson.repo` alone. An owner who signs in again for a running instance from a label alone trusts whoever can reach that Docker engine |
| Memory poisoning, or memory leaking between projects or users | 4.2 review before keeping, 4.4 separation |
| Reviewed memory is edited by the agent before the next session loads it | 4.1 it reaches the session by a route the agent's user can't write |
| Session history, which holds what the agent read, is read by someone other than the owner | 1.4 kept in the state store under the owner, in a directory only their account can open; 7.2 readable by its owner only in the shared store |

### Cost and loss

| Threat | Addressed by |
|---|---|
| Runaway cost | 1.4 run limits, 2.4 idle timeout, 3.7 spending limit, 6.2 budgets, 8.6 cloud limits |
| A headless run never ends: Claude Code has no time limit of its own | 1.4 a timer in the instance stops the run at `limits.run.max_time`, whatever happens to the owner's machine |
| Work lost when an instance stops or crashes | 1.8 saved work, 4.2 memory checkpoints |
| Resources left behind after teardown | 2.3 leftover check, 8.6 sweep for orphans |

## Before Phase 3

Phases 1 and 2 ship instances with no gate, broker policy or egress allowlist. What
stands in for them until then:

- **Claude Code's own permission prompts stay on** (plan §3). Prompt-free mode, and the
  auto mode a terminal session would otherwise start in, are turned off in settings
  until step 3.7's conditions hold.
- **A headless run can't ask anyone**, so a call that would prompt is refused, and
  the run gets the file tools only, is allowed edits in the checkout only, and loads no
  MCP server (1.4), and neither does the check of the context's size at `up`. Claude
  Code still lets a run write its own memory directory, which later sessions in the
  instance load; whether it lets through any other place of its own is unverified. The
  repository's own hooks and plugins still run in it.
- **Credentials are already outside the instance** (1.5), so a mistake costs what the
  instance's own scoped access allows.
- **The network is closed, not filtered.** The agent's container has no route out
  except to its keeper, whose broker offers the model and reading the project's own
  repository on GitHub (1.5), so an instance can't install a package before 3.4's proxy. What stays open until 3.4 is the host: a
  service listening there can be reached through a network's gateway address. Phase 1
  and 2 instances are for the sample project and for people watching the session.
  Don't point one at a repo with secrets in it.
- **`image.setup` at `up` has a network**, as at the build (plan D25). It runs before
  any agent does, from the base branch.

## Known residual risks

Accepted for V1.

- **Allowlisted hosts.** The proxy sees the host name, not the request. A script can
  send data to an allowlisted host that accepts uploads, such as a package registry,
  using an attacker's own credential. Keep the allowlist short.
- **What the broker allows, the agent can do.** A policy that allows pushing to the
  instance's branch lets a manipulated agent push bad code there. The checks are the
  secret scan and protected paths (3.8), then review of the PR.
- **CI runs the agent's code.** Protected paths cover the workflow files, not the tests
  and scripts they run. A pushed branch can run the agent's code in the project's CI,
  outside the instance's network limits. Give CI on those branches no secrets and a
  read-only token.
- **Test results are the agent's word.** Tests run inside the instance, where the agent
  can fake them. CI on the PR is the check to rely on.
- **Secret scans match known patterns.** An encoded or unusual secret can pass. That
  goes for pushed commits, memory and the event log's redaction (`docs/event-log.md`).
- **A keeper that is taken over holds more than one instance's worth.** The owner's
  model key, which works beyond the instance and outlives it
  (`docs/architecture.md`).
- **The model key is long-lived.** The provider offers no key per instance. It is in
  the keeper's memory while an instance runs; a workspace spend limit bounds a stolen
  one (`docs/credentials.md`).
- **A renewed GitHub token may not keep its one-repository limit.** Unverified until
  1.5 (`docs/credentials.md`). The CLI refuses such a token, so the cost is a new
  sign-in at every renewal, not a wider token. Install the app on chosen
  repositories only.
- **A GitHub token outlives `down` by up to eight hours.** Keelson doesn't revoke it
  at `down`: the one route without the app's secret is GitHub's endpoint for leaked
  credentials, which notifies the owner each time (`docs/credentials.md`). The token
  never enters the instance.
- **Session history and saved work aren't redacted.** Saved work is the agent's files and
  commits as they were. The history is Claude Code's own record and holds file
  contents and command output in full. Redacting it would break resume. It is kept
  for its owner only, until they delete it, and a secret the agent read is in it.
- **A program in the instance can fill the owner's disk through the log.** Nothing limits
  how many reports it sends: a limit would let it end the log by reaching it. The run and
  idle limits (1.4, 2.4) bound the time it has.
- **Event logs are kept until someone deletes them.** A log holds the owner's
  identity, file paths and command lines, and Keelson deletes none on its own in V1
  (`docs/event-log.md`).
- **The test environment file is checked only by people.** A reviewer could approve one
  that gives a service access to the host (10.2 adds a check).
- **Docker shares the host's kernel.** A kernel exploit escapes the container (3.6, 8.7).
- **Claude Code is a dependency Keelson doesn't control.** The gate relies on hook
  and settings behavior checked for one version (`docs/runtime-claude-code.md`). A
  new version is adopted by changing the pin and re-running those checks, never by
  self-update.
- **The model sees everything the agent reads.** Source code and tool output go to
  the model provider in requests. That is the product working as intended, and a
  project that can't accept it can't use an instance.

## Open questions

None of these blocks starting Phase 1. Each is answered in the step named.

- How strong the isolation is on Docker compared with a VM, and what that allows
  prompt-free mode to do on each backend (3.6, 8.7).
- Whether a hook in managed settings survives every way of starting Claude Code, in a
  container as an unprivileged user (3.2). The broker enforces either way.
- Who can approve a gated action in S3 collab threads.
