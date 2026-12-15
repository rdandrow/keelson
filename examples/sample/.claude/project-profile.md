# Project profile

<!-- Read by agent-skills-kit's skills. Facts about this repo only. -->

## Stack

JavaScript (ES modules) on Node 24 or later, standard library only, npm.

## Run

- **Start:** `npm start`
- **Ready check:** `curl -fsS http://localhost:3000/health`
- **Port:** 3000, or `PORT`
- **Status / stop:** runs in the foreground; stop it with Ctrl-C
- **Services:** n/a (to-dos are kept in memory)
- **Production build:** n/a
- **Worktree setup:** `npm ci`
- **Quirks:** n/a

## Test

- **Baseline (all gates):** `npm test`
- **Unit / one test:** `node --test test/todos.test.js`; by name:
  `node --test --test-name-pattern="<text>"`
- **Scoped runs:** n/a
- **E2E:** n/a. `test/server.test.js` starts the server on a free port
- **Types / lint / format:** n/a
- **Generated code:** n/a
- **Mutation testing:** no tool. Break the behavior by hand to show a new test can fail
- **Quirks:** n/a
- **Test locations:** `test/<source file>.test.js`

## Plan

- **Source of work:** n/a. Work arrives as a task
- **Picking the next item:** n/a
- **Done when:** the change has a test that fails without it, and `npm test` passes
- **Conventions skill:** n/a. The rules are in `CLAUDE.md`
- **Local skills:** n/a

## Branching

- **Base branch:** `main`
- **Branch names:** `feature/<slug>`, `fix/<slug>`
- **Merge method:** merge commits. A person merges
- **Stacked PRs:** n/a
- **PR body:** Summary, then a test plan
- **Audit fixes:** the audited PR's own branch

## Browser

- **Harness:** n/a (an API with no pages)

## CI

- **Workflows:** n/a

## Dependencies

- **Package managers / lockfiles:** npm (`package-lock.json`)
- **Upgrade policy:** no dependencies. Adding one needs a reason in its PR
