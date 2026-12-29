---
name: runtime-pin
description: Change the Claude Code version Keelson's images carry (CLAUDE_CODE_VERSION in src/runtime.ts), or the signing key its download is checked against. Use when asked to "bump", "update" or "pin" Claude Code, when a Claude Code release fixes or changes something Keelson relies on (hooks, managed settings, permissions, plugins, headless flags), and before editing src/runtime.ts or the version line of docs/runtime-claude-code.md.
---

Every image carries one exact Claude Code version, named in `src/runtime.ts`, and the
gate, the limits and the plugin loading are only known to work on that version:
`docs/runtime-claude-code.md` records what was checked, against which version. A
project can't choose another. So a new version is a change to Keelson, made here,
with the checks repeated. Use it with `kit-dev:work-step` (branch, review, PR) and
`design-step` (how a trial is run and labelled).

## 1. Before changing anything

- Read the release notes between the two versions
  (`https://code.claude.com/docs/en/changelog`) for anything touching what Keelson
  rests on: hooks and `onFailure`, managed settings and their `env`, permission
  modes, plugins and the seed directory, `-p` flags and output, session files,
  update switches. List each one: it is a trial to re-run in step 3.
- Confirm the release publishes a signed checksum list:
  `https://downloads.claude.ai/claude-code-releases/<version>/manifest.json` and
  `manifest.json.sig` both exist. Keelson's build refuses a version without them.
- Ask the owner once for the trials that spend usage (`design-step`, section 3).
  The ones in `design-step` section 3b cost nothing.

## 2. Change the pin

1. `CLAUDE_CODE_VERSION` in `src/runtime.ts`.
2. The version line at the top of `docs/runtime-claude-code.md` ("It describes
   **Claude Code <version>, checked on <date>**"). `src/runtime.test.ts` fails until
   the two agree. Don't change the line before step 3 is done: it claims the page
   was checked.
3. Nothing else names the version. `git grep -n '<old version>'` should find only
   examples (`docs/lock.md`, tests) and the dated record of old trials.

**The signing key** (`SIGNING_KEY`) changes only if the publisher rotates it. Take the
new fingerprint from the setup page of the docs
(`https://code.claude.com/docs/en/setup`, "Binary integrity and code signing"), read
in a browser by the owner as well as by you: it is the one value the whole download
check trusts, and a wrong one accepts another signer. Say so in the PR.

## 3. Re-run what the page marks as tested

- **In the image, at no cost:** `node --test src/build.docker.test.ts`. It downloads
  the new binary, checks it against the signed list, and shows in a real image that
  the version is the pinned one, updates are refused, prompt-free mode and auto mode are
  refused for an ordinary user, and a first headless session loads the sample's plugin from the
  seed. Then `node --test src/lifecycle.docker.test.ts`, which runs whole sessions in an
  instance against a stand-in for the model. It rests on things no page documents:
  `/context` in a headless run and the shape of its `**Tokens:**` line, the
  `hasCompletedOnboarding` field, where conversations are kept and what they are named,
  and that Claude Code's process is `/usr/local/bin/claude`. A failure here is a behavior change: find it in the release notes before
  touching the test.
- **What the event log rests on:** the fields of the OpenTelemetry reports, how a long
  input is cut, and which `OTEL_` variables a shell can still change
  (`docs/runtime-claude-code.md`, section 4). List the `OTEL_` names in the new binary and
  try each that is new.
- **Each answer the page labels "Tested"**, by the method in its **How the trials
  were run** and in `design-step` sections 3 to 3b. Re-run every one for a change of
  minor version; for a patch, at least those the release notes touch, and say which
  were not re-run and why.
- Update each label's date, and move anything that changed into the page's **What
  this changes** and into the plan step it affects, in the same commit.

## 4. What reaches projects

A project's `keelson.lock` names the old version and its checksums, and `up` runs the
old image until the project rebuilds. `keelson build` with the new Keelson writes the
new version into the lock file. Say in the PR which Keelson release carries the new
pin.

## 5. Traps found so far

- **Run trials as an ordinary user, not root.** Root reads a managed settings file
  whose directory is closed to everyone else, and Claude Code run by another user
  then skips the file with only a warning (found in step 1.2).
- **A first run on a fresh config directory differs from a second.** Plugins from the
  seed are missing from a first headless run unless
  `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` is set.
- **Read what a terminal session starts in, not only a headless one.** Their defaults
  differ: auto mode was the default for terminal sessions only, and every check until step
  1.4 was headless. Look at the status line of a real `attach` (`instance-trial`).
- **`claude -p "/context"` isn't documented for headless use** (step 1.7 relies on
  it). Check it still answers without a model request.
- A version's checksums never change. If the list for a version already in a lock
  file gives different ones, stop and tell the owner.
