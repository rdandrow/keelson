# Threat model: outline v0

Plan step 0.3 fills this in. The core claim it has to support is: **agents can work
without prompting inside an instance because the instance is isolated, disposable,
holds only scoped credentials that expire, and every action that reaches outside it
passes the gate.** If any of those parts fails, prompt-free mode is unsafe, and step
3.2 refuses to start it.

## Assets

- Source code and unreleased work
- Credentials: GitHub tokens, model API keys, integration tokens
- The owner's accounts and the things they can publish to: repos, issues, Slack
- User memory and preferences
- Money: model usage and cloud resources

## Actors and inputs

- The owner, and other team members
- The agent, which may be manipulated by the content it reads
- **Untrusted content the agent reads:** the repo itself, issue text, dependency
  code, web pages, and Slack messages (S3)

## Trust boundaries

1. Instance and host (container or VM isolation)
2. Instance and the network (egress allowlist)
3. Instance and outside services (the gate, and scoped credentials)
4. One user's memory and another's; one project's memory and another's
5. Team baseline and user overrides (layering with a floor)

## Threats → which step addresses each

| Threat | Addressed by |
|---|---|
| Prompt injection from repo, issue or Slack content leads to an outward action | 3.1 gate, 3.3 egress, 5.3 gated filing, S3 rules |
| Secret exfiltration | 1.5 scoped credentials, 3.3 egress, no secrets in logs or memory |
| Destructive commands inside the instance | Disposable instance, 2.3 teardown; host stays out of reach |
| Escape to the host | Container hardening (to be detailed), Phase 8 VM isolation |
| The gate fails or is bypassed | Fails closed (3.1), 3.2 refuses to start without it, 3.4 evals |
| Runaway cost | 2.4 idle timeout, 6.2 budgets, 8.3 cloud limits |
| Memory poisoning, or memory leaking between projects | 4.2 review before keeping, 4.5 project separation |
| A user override loosens a team guardrail | 4.4 floor |
| Resources left behind after teardown | 2.3 leftover check, 8.3 cleanup of orphans |

## Open questions

- How strong the isolation is on Docker compared with a VM, and what that allows
  prompt-free mode to do on each backend.
- Who can approve a gated action in a shared team setup and in S3 collab threads.
- How long event logs are kept, and redacting sensitive output before it's logged.
