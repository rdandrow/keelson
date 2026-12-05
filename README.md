# Keelson

**Reproducible, guarded workspaces for AI coding agents.**

*A keelson is the beam fastened along a ship's keel to stiffen the hull. Keelson is
the structure underneath your agents.* Pronounced "KEL-sun".

> Status: **planning**. Nothing runs yet. The plan is in
> [docs/plans/keelson-v1.md](docs/plans/keelson-v1.md).

## What it is

You add Keelson to a project once, at the start, and every feature after that is
built the same way. The project's manifest describes its setup, its guardrails and
how its work is checked. Each feature then gets its own disposable instance built
from that manifest. The fiftieth feature gets the same setup and the same checks as
the first, whether one person builds it or several. A whole project can be built
this way, one feature at a time.

Every instance comes ready to use:

- **The app is already installed**: its code, dependencies and toolchain.
- **The agent is already set up**: skills, hooks, rules and integrations (MCP
  servers), all pinned to versions.
- **Each instance has its own test environment**: a database, services and a preview
  URL. Agents and people test there, not on a laptop.
- **There's a permission gate.** Agents can work without prompting inside the
  instance, because the instance is isolated and disposable, its credentials are
  scoped, and every action that reaches outside it is checked against a policy.
- **Memory and preferences follow the user from instance to instance.** Structured
  preferences are enforced as hooks, not just remembered.
- **Every instance writes an event log**: tool calls, gate decisions, tokens, cost and
  outcomes. Usage reports, budgets and model recommendations are built from it.

## Principles

1. **Every automatic decision can be explained, overridden and checked.** Gate
   decisions, model recommendations and memory writes each record their reason.
2. **Enforce what you can instead of only remembering it.** A rule that matters
   becomes a hook or a policy, not a sentence in a prompt.
3. **Instances are disposable; nothing important lives only in one.**
4. **Measure before optimizing.** Cost and quality claims come from the event log.
5. **The app supplies its facts; Keelson supplies the workflow.** Every
   app-specific detail lives in that app's manifest.

## How it relates to agent-skills-kit

[agent-skills-kit](https://github.com/rdandrow/agent-skills-kit) holds reusable
Claude Code workflows as plugins. Keelson is the runtime that installs those plugins
into every instance. The kit doesn't depend on Keelson.

## License

[Apache-2.0](LICENSE).
