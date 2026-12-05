# Manifest (`keelson.yaml`): draft v0

Each app that Keelson runs keeps a `keelson.yaml` in its own repo. The manifest holds
**every app-specific fact**, and Keelson's core holds none (`CLAUDE.md`, rule 1).
This is a draft. Plan step 0.2 turns it into a spec with a JSON Schema.

```yaml
version: 0

app:
  name: example-app
  repo: https://github.com/<owner>/<repo>
  base_branch: main

runtime: claude-code            # the only runtime until stretch goal S2

image:
  base: node:22-bookworm        # pinned by digest in the built image
  setup:                        # run once at image build
    - npm ci

agent:
  plugins:
    marketplaces:
      - github: rdandrow/agent-skills-kit
    enabled:
      - kit-dev@agent-skills-kit
      - kit-testing@agent-skills-kit
  mcp:                          # names from Keelson's integrations catalog
    - github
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
  egress_allow:                 # Phase 3.3
    - registry.npmjs.org
    - api.github.com

limits:
  idle_timeout: 2h              # Phase 2.4
  budget:                       # Phase 6.2
    warn_usd: 5
    pause_usd: 10

tracker:                        # Phase 5
  kind: github-issues
```

## Fields read by every phase

| Field | Read by | Notes |
|---|---|---|
| `version` | all | The manifest schema version. Keelson refuses versions it doesn't know |
| `app.*`, `image.*` | 1.1 | |
| `runtime` | 1.1 | One of the four seams (plan §3) |
| `agent.plugins`, `agent.mcp` | 1.1 | Pinned versions come from the team config (Phase 7) |
| `agent.model.endpoint` | 1.1 | One of the four seams (plan §3) |
| `agent.context_budget_tokens` | 1.4, 6.3 | |
| `test_env.*` | Phase 2 | |
| `policy`, `network.*` | Phase 3 | |
| `limits.*` | 2.4, 6.2 | |
| `tracker.*` | Phase 5 | |

Instances also get fields that are **not** in the manifest:
- the **owner**, from whoever ran `up`
- **credentials**, issued at `up` (step 1.5)

Secrets never go in a manifest.
