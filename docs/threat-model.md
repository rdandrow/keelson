# Threat model: outline v0

Plan step 0.3 fills this in. The core claim it has to support is: **agents can work
without prompting inside an instance because the instance is isolated, disposable,
holds no long-lived credentials, can't change its own guardrails, and every action
that reaches outside it is checked at the boundary.** If any of those parts fails,
prompt-free mode is unsafe, and step 3.7 refuses to start it or pauses the instance.

## Assets

- Source code and unreleased work
- Credentials: GitHub tokens, model API keys, integration tokens
- The owner's accounts and the things they can publish to: repos, issues, Slack
- User memory and preferences
- Money: model usage and cloud resources
- The event log, as the record of what the agent did

## Actors and inputs

- The owner, and other team members
- The agent, which may be manipulated by the content it reads
- **Untrusted content the agent reads:** the repo itself, issue text, dependency
  code, web pages, and Slack messages (S3)

## Trust boundaries

1. Instance and host (container or VM isolation)
2. Instance and the network (egress allowlist)
3. Instance and outside services (the gate, and the broker that holds credentials)
4. The agent and its own guardrails (settings, hooks, policy, event log)
5. One user's memory and another's; one project's memory and another's
6. One user's instance and another's (attach, approvals, preview URL)
7. Team baseline and user overrides (layering with a floor)

## Threats → which step addresses each

| Threat | Addressed by |
|---|---|
| Prompt injection from repo, issue or Slack content leads to an outward action | 3.1 gate, 3.3 enforcement at the broker, 3.4 egress, 5.3 gated filing, S3 rules |
| A script or MCP tool performs an outward action the hook never sees | 3.3 enforcement at the broker, 3.4 egress, 3.9 evals for ways around the hook |
| Secret exfiltration | 1.5 credentials kept outside the instance, 3.4 egress, 1.6 redaction, 3.8 secret scan on every pushed commit, 4.2 secret scan on memory |
| The agent edits its settings, hooks, policy or event log | 3.2 guardrails outside the agent's reach, 1.6 log written from outside |
| The agent loosens its next instance, or changes a CI workflow, by editing files on its branch | 1.3 rules read from the base branch, 3.8 protected paths |
| Hooks or config in the agent's repo run code outside the instance | 1.8 and 3.8 never run Git on that repo on the host, 3.9 evals |
| The host process stops, and nothing enforces or logs | 3.4 no outside access while it's down, 3.7 stops the agent |
| The model's server-side tools reach a host the egress allowlist refuses | 3.3 refused at the broker, 3.9 evals |
| A request reaches the host's network or cloud metadata | 3.4 private and metadata addresses refused, 8.5 |
| Destructive commands inside the instance | Disposable instance, 1.8 saved work, 2.3 teardown; host stays out of reach |
| Escape to the host | 3.6 container hardening, Phase 8 VM isolation |
| The gate fails or is bypassed | Fails closed (3.1), 3.7 refuses to start or pauses without it, 3.9 evals |
| Someone other than the owner, including the agent, approves a gated action | 3.5 approvals limited to the owner and named approvers and answered from outside the instance, 7.6 |
| An approved action changes before it runs | 3.5 an approval covers one exact action |
| Someone else reaches a preview URL or attaches to an instance | 2.2 and 8.4 owner-only preview, 7.6 access rules, 8.3 no inbound ports |
| One member's instance uses another member's credentials | 7.5 credentials per user, 8.5 host role limits |
| Runaway cost | 1.4 run limits, 2.4 idle timeout, 3.7 spending limit, 6.2 budgets, 8.6 cloud limits |
| Memory poisoning, or memory leaking between projects or users | 4.2 review before keeping, 4.4 separation |
| A user override loosens a team guardrail | 7.3 floor |
| Work lost when an instance stops or crashes | 1.8 saved work, 4.2 memory checkpoints |
| A changed image, plugin or runtime version reaches instances unreviewed | 1.2 lock file, 7.2 images pulled by digest |
| Resources left behind after teardown | 2.3 leftover check, 8.6 sweep for orphans |

## Known residual risks

Accepted for V1. Step 0.3 reviews this list.

- **Allowlisted hosts.** The proxy sees the host name, not the request. A script can
  send data to an allowlisted host that accepts uploads, such as a package registry,
  using an attacker's own credential. Keep the allowlist short.
- **CI runs the agent's code.** Protected paths cover the workflow files, not the tests
  and scripts they run. A pushed branch can run the agent's code in the project's CI,
  outside the instance's network limits. Give CI on those branches no secrets and a
  read-only token.
- **Test results are the agent's word.** Tests run inside the instance, where the agent
  can fake them. CI on the PR is the check to rely on.
- **Secret scans match known patterns.** An encoded or unusual secret can pass. That
  goes for pushed commits, memory and the event log's redaction (`docs/event-log.md`).
- **Event logs are kept until someone deletes them.** A log holds the owner's
  identity, file paths and command lines, and Keelson deletes none on its own in V1
  (`docs/event-log.md`).
- **The test environment file is checked only by people.** A reviewer could approve one
  that gives a service access to the host (10.2 adds a check).
- **Docker shares the host's kernel.** A kernel exploit escapes the container (3.6, 8.7).

## Open questions

- How strong the isolation is on Docker compared with a VM, and what that allows
  prompt-free mode to do on each backend (3.6, 8.7).
- How each credential is issued and scoped, and which GitHub actions the broker offers
  (0.7, plan D17).
- Who can approve a gated action in S3 collab threads.
