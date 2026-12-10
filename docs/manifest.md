# Manifest (`keelson.yaml`): draft v0

Each project that adopts Keelson keeps a `keelson.yaml` in its own repo. The manifest
holds **every project-specific fact Keelson needs**, and Keelson's core holds none
(`CLAUDE.md`, rule 1).

A **project** is one repository that adopts Keelson. The **app** is the software that
repository builds. The project's other fact file is agent-skills-kit's
`.claude/project-profile.md`: the kit's workflows read it inside the instance, and
Keelson's core never reads it. When Keelson needs a fact, the fact goes in the
manifest.
This is a draft. Plan step 0.2 turns it into a spec with a JSON Schema.

```yaml
version: 0
keelson: ">=0.1"                # the Keelson version this manifest needs (0.2)

project:
  name: example-project
  repo: https://github.com/<owner>/<repo>
  base_branch: main

runtime: claude-code            # the only runtime until stretch goal S2

image:
  base: node:22-bookworm        # resolved to a digest in keelson.lock
  setup:                        # run once at image build
    - npm ci
  setup_inputs:                 # `up` re-runs setup when one of these changed (1.3)
    - package-lock.json
  registry: ghcr.io/<owner>/<repo>   # private registry for built images (1.2); optional

agent:
  plugins:
    marketplaces:
      - github: rdandrow/agent-skills-kit
    enabled:
      - kit-dev@agent-skills-kit
      - kit-testing@agent-skills-kit
  mcp:                          # names from Keelson's integrations catalog
    - github                    # goes through the broker (0.7)
  model:
    endpoint: default           # configuration, so a gateway can be put in front later
  context_budget_tokens: 40000  # warn when the starting context grows past this (6.3)

test_env:                       # Phase 2
  compose: .keelson/test-env.compose.yml
  seed: npm run db:seed
  ready_check: http://localhost:3000/health
  preview_port: 3000

policy: .keelson/policy.yaml    # Phase 3

network:
  egress_allow:                 # step 3.4
    - registry.npmjs.org        # GitHub and the model go through the broker instead

limits:
  cpu: 2                        # step 1.3
  memory: 4g                    # step 1.3
  idle_timeout: 2h              # step 2.4
  run:                          # step 1.4, headless runs
    max_turns: 100
    max_time: 1h
  max_lifetime: 24h             # step 8.6
  budget:
    warn_usd: 5                 # step 6.2
    pause_usd: 10               # step 3.7

tracker:                        # Phase 5, after V1
  kind: github-issues
```

## Fields and the steps that read them

| Field | Read by | Notes |
|---|---|---|
| `version` | all | The manifest schema version. Keelson refuses versions it doesn't know |
| `keelson` | all | The Keelson versions this manifest works with. Keelson refuses to run outside the range |
| `project.*`, `image.*` | 1.2, 1.3 | `up` fetches `base_branch` and creates a work branch from it |
| `image.setup_inputs` | 1.3 | Files whose change since the image was built makes `up` re-run `setup` |
| `image.registry` | 1.2, 7.2 | Where built images are pushed and pulled from by digest. Must be private (plan D19). Without it, images stay on the machine that built them |
| `runtime` | 1.2 | One of the seams (plan §3) |
| `agent.plugins`, `agent.mcp` | 1.2 | The versions actually used are recorded in `keelson.lock` |
| `agent.model.endpoint` | 1.2, 1.5 | One of the seams (plan §3). The instance reaches it through the broker |
| `agent.context_budget_tokens` | 1.7, 6.3 | |
| `test_env.*` | Phase 2 | |
| `policy` | Phase 3 | |
| `network.egress_allow` | 3.4 | Can't list a service the broker holds a credential for |
| `limits.cpu`, `limits.memory` | 1.3 | |
| `limits.idle_timeout` | 2.4 | |
| `limits.run.*` | 1.4 | A headless run stops at whichever comes first |
| `limits.max_lifetime` | 8.6 | |
| `limits.budget.*` | 3.7, 6.2 | 3.7 enforces `pause_usd` at the broker, and prompt-free mode needs it set. 6.2 adds warnings and per-user limits |
| `tracker.*` | Phase 5 | After V1 |

## Which copy is used

The agent can edit its own checkout, so Keelson reads the manifest, `keelson.lock`, the
policy and the test environment file from the base branch, or from a path the owner
passes on the host (step 1.3). With a path on the host, the lock file next to that
manifest is used, which is how a locally built image is run (step 1.2). A change the
agent makes to one of them takes effect only once it's merged, and pushing it needs the
owner's approval (step 3.8).

## The lock file (`keelson.lock`)

`keelson build` writes `keelson.lock` next to the manifest (step 1.2), and the project
commits it. It records what the manifest resolved to: the base image's digest, the
Claude Code version, each plugin's commit, the Keelson version, the built image's
digest for each architecture, and the cloud host image once Phase 8 exists. `up` runs
what the lock file names, so two people at the same commit get the same instance
(step 7.4).

## What isn't in the manifest

- the **owner**, from the authenticated identity of whoever ran `up` (plan D14)
- **credentials**, issued at `up` and kept in a broker outside the instance (step 1.5)
- the **backend** (`docker` or `aws`), chosen at `up`
- what a team shares across projects: the policy floor, approvers, budget ceilings,
  and where the shared store is. Those go in the team config (step 7.1)

Secrets never go in a manifest or a lock file.
