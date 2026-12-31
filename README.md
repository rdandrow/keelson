# Keelson

**The foundation for building software with AI agents, from the first commit to the
finished project.**

*A keelson is the beam fastened along a ship's keel to stiffen the hull. Keelson is
the structure underneath your agents.* Pronounced "KEL-sun".

> Status: **early building**. `keelson build` makes a project's image and its lock file,
> and `up`, `list`, `attach`, `run` and `down` run instances of it on Docker. `up` signs
> you in to GitHub through your team's GitHub App, for the project's repository alone,
> and a broker beside each instance holds that sign-in and your model key and adds them
> to requests, so the instance never has either. What else exists so far: the
> [plan](docs/plans/keelson-v1.md), the [threat model](docs/threat-model.md), a record
> of [what Claude Code was checked to do](docs/runtime-claude-code.md), the
> [architecture](docs/architecture.md) and [credential design](docs/credentials.md), the
> [manifest spec](docs/manifest.md) with a command that checks a manifest against it,
> the [lock file spec](docs/lock.md),
> the [event log schema](docs/event-log.md), a [sample project](examples/sample/) that
> later steps are built against, and the checks and tests that guard this repo.
> The plan defines V1 as two developers building in identical instances from one
> repo, on Docker and on AWS. Results from real instances will be added here once
> Phase 1 runs.

AI agents can build a feature in an afternoon. Building a whole project with them is
harder. Every session starts from a different setup, nobody can see what the agent
did, and quality varies from one feature to the next. Keelson is the infrastructure
that keeps every feature to the same standard.

You add it to a project once. From then on, every feature is built in an identical,
preloaded instance with the same workflows, guardrails and checks. That works for one
person now, and for a whole team once shared team baselines arrive (Phase 7 of the
plan).

## The stack

Keelson and [agent-skills-kit](https://github.com/rdandrow/agent-skills-kit) are
companion projects by the same author, designed and maintained together. The kit holds
the workflows, and Keelson runs them.

| Layer | What it holds | Where it lives |
|---|---|---|
| **Workflows** | How work gets done: pick the next item, build it test-first, review it, ship it, record what was learned | [agent-skills-kit](https://github.com/rdandrow/agent-skills-kit) |
| **Runtime** | Where work happens: preloaded instances, test environments, the permission gate, memory, the event log | Keelson |
| **Project facts** | What's specific to one project: commands, services, policy | The project's own repo: `keelson.yaml` for Keelson, `.claude/project-profile.md` for the kit's workflows |

Each layer is versioned and tested on its own. The workflows improve through use:
lessons from each project flow back into the kit. Keelson installs whichever plugins a
project's manifest lists, normally the kit, and the kit doesn't depend on Keelson.

## What every instance comes with

- **The app is already installed**: its code, dependencies and toolchain.
- **The agent is already set up**: skills, hooks, rules and integrations (MCP
  servers), all pinned to versions.
- **Its own test environment**: a database, services and a preview URL. Agents and
  people test there, not on a laptop.
- **A permission gate.** Agents can work without prompting inside the instance,
  because the instance is isolated and disposable, its credentials are kept outside
  it, and every action that reaches outside it is checked against a policy.
- **Memory and preferences that follow the user** from instance to instance.
  Structured preferences are enforced as hooks, not just remembered.
- **An event log**: tool calls, gate decisions, tokens, cost and outcomes. Usage
  reports, budgets and model recommendations are built from it.

## Principles

1. **Every automatic decision can be explained, overridden and checked.** Gate
   decisions, model recommendations and memory writes each record their reason.
2. **Enforce what you can instead of only remembering it.** A rule that matters
   becomes a hook or a policy, not a sentence in a prompt.
3. **Instances are disposable; nothing important lives only in one.**
4. **Measure before optimizing.** Cost and quality claims come from the event log.
5. **The project supplies its facts; the kit and Keelson supply everything else.**
   Every project-specific detail lives in that project's own repo: the manifest for
   Keelson, the profile for the kit's workflows.

## Development

**Built with:** TypeScript on Node 26, run directly without a build step; TypeScript 7
for type checking; Node's built-in test runner; Bash and ShellCheck for repo scripts;
GitHub Actions for CI. Instances will run Claude Code on Docker first, then on AWS
running the same image (see the plan).

Instances can't sign in to anything yet. A quickstart arrives at the end of Phase 1, built
around the [sample project](examples/sample/) (plan steps 1.1 and 1.10). To work on Keelson itself:

```sh
npm ci                     # the pinned toolchain
scripts/install-hooks.sh   # the pre-push hook: private-name scan, then the checks
scripts/check.sh           # everything CI runs, plus the private-name scan
npm run -s keelson -- validate <manifest>   # check a keelson.yaml against the spec
npm run -s keelson -- build <manifest>      # build its image and write keelson.lock
node scripts/dev-keelson.ts up <manifest>   # an instance, with a stand-in for the sign-in
```

You need Node 26, git, ShellCheck and actionlint, and Docker (with the containerd
image store, Docker Desktop's default) to build images or run the test that does. The private-name scan reads a gitignored
`.forbidden-terms` file, one name per line, listing anything that must never be
published. It fails closed, so create the file with at least one term before running
the checks. [`CLAUDE.md`](CLAUDE.md) has the rules every change follows.

## License

[Apache-2.0](LICENSE).
