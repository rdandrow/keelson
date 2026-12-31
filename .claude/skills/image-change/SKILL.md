---
name: image-change
description: Change what goes into the images keelson build makes, or how they are built: anything in docker/, src/image.ts (managed settings, the plugin seed script, the setup script) or src/build.ts. Use before adding a file, a package, a user, a variable or a setting to a project's image or the keeper's, before changing a base image pin, and when a plan step says something is "set in the image" or "built into the image".
---

An image is what every instance of every project starts from, and most of what
Keelson promises about an instance (the pinned runtime, the settings the agent can't
change) is a fact about the image. These are the rules step 1.2 arrived at, with what
went wrong on the way. Use it with `kit-dev:work-step`.

## 1. Where a change goes

| What | Where |
|---|---|
| A step every project's image needs | `docker/project.Dockerfile` |
| Something made from the manifest (a setting, a plugin, a command) | A file `src/image.ts` writes into the build context, copied in by the Dockerfile |
| A value resolved at build (a digest, a commit, a checksum) | A build argument from `src/build.ts`, recorded in `keelson.lock` (then it is a `contract-change` too) |
| The keeper | `docker/keeper.Dockerfile` |
| What an instance needs beyond the locked image | `docker/refresh.Dockerfile` and its scripts. It may name no image but the locked one: `up` would then depend on a registry and its rate limit |

- **Nothing from a manifest is pasted into Dockerfile text.** The Dockerfiles are
  fixed files. A manifest's value reaches a build as an argument, or inside a file
  that is copied in.
- **A value passed to Docker or Git as an argument is checked first**: it can't start
  with `-` or hold a space, and `--` goes before a URL. See `resolveBase` and
  `resolveSource`.
- **A project fact needs a manifest field** (`CLAUDE.md`, rule 1), added through
  `contract-change` before the image reads it.
- **No secret in an image**, in a layer, an argument, a label or a build's metadata
  (rule 4). A credential a build needs is a build secret, named by a variable and never
  written into an argument (`secretFor` in `src/git-auth.ts` is the first). Where a tool insists on a credential the image holds
  `PLACEHOLDER` (`src/broker.ts`), which the broker never sends on.
- **A program Keelson adds to every image is static, and built for the image's
  platform on that platform** (the `relay` stage: no `--platform=$BUILDPLATFORM`). A
  project's base image may have any C library or none of the usual tools. The image
  test reads its header beside the toolbox's and looks for a loader's name in it.
- **Nothing reaches an image from a developer's directory except a commit.**
  `--source` first copied the directory as it was, and a review found what came with
  it: ignored files holding secrets, the project's own `.dockerignore` deciding what
  was copied, a lock file whose presence changed the digest it records, and a commit
  in the lock file that didn't describe the image. The build now clones the checked-out
  commit from the directory's `.git`, which is the only part Docker is given.
- **A command run in a project's image names its entrypoint** (`docker run
  --entrypoint git ...`). A base image's own entrypoint would otherwise get the
  words as its arguments.
- **A path from the user is made absolute before Docker sees it.** Docker and Git run
  in the temporary build context, not in the user's directory.
- **A setting that turns something on doesn't pin what it depends on.** For a mechanism
  the managed settings rely on, list the variables its binary reads (`grep -aoE` for the
  prefix), set each in a shell with the managed settings in place, and pin the ones that
  change the outcome. The event log's export had
  five, and a proxy variable besides, which only a trial between two containers showed (step 1.6).
- **Pin what the build downloads**: a base image by digest (in the Dockerfile, where
  Dependabot bumps it), anything else by a checksum checked in the build.

## 2. Guardrail files

For anything the agent must not change (managed settings, the plugin seed, the
runtime's binary, the setup script, the relay and `gh`'s settings):

- Owned by root (`--chown=0:0`), with the mode stated (`--chmod`).
- **Make the directory first, with its mode stated.** A `COPY --chmod=0644` that
  creates its parent directory gives the directory that mode too, with no search
  permission, and only root can then read the file. Claude Code run by anyone else
  skips managed settings it can't read and carries on with none.
- **Copy it in after `image.setup` has run**, into the directory the Dockerfile's last
  stage cleans. Setup runs as root, and so does every install script of every
  dependency: the first version put the guardrails in first, and a setup command that
  deleted the managed settings gave an image that built without a word and allowed
  prompt-free mode (audit of PR #10). The image test's setup tries to overwrite each
  of them: add a new one to its list. `keelson up` can run setup again on top of the
  image (`docker/refresh.Dockerfile`), so add its path to the list in
  `docker/restore.sh` too, unless it is under one already there.
- Put a Claude Code variable in the managed settings' `env`, not in the image's
  `ENV`: a shell can unset the second. A variable for another tool (Git, `gh`) that
  only routes it to the broker is given to the container at `up` (`instanceEnv` in
  `src/broker.ts`): losing it loses the route, and no credential.
- **A variable set in managed settings doesn't stop the same tool reading others.**
  Claude Code sent an `ANTHROPIC_API_KEY` from the shell beside the token the settings
  set. Test what a request carries with a listener where the service will be, not what
  the settings say.

## 3. Test it in the image, as the agent would meet it

Add the check to `src/build.docker.test.ts`, which builds the sample and runs the
image by the lock file's digest with no network.

- **Run the check as an ordinary user** (`--user 1000:1000`), not root. Root passes
  checks the agent's user fails.
- **Read what a session actually loaded** from its `system/init` line, with the
  model's address on a dead port (`design-step`, section 3b). A file being present in
  the image doesn't show Claude Code uses it.
- **Show the refusals.** For each thing the image must stop (an update, prompt-free
  mode, a write to a guardrail file), the test tries it.
- **A check the real download can't reach** (a changed binary, a list signed by
  another key) runs against a stand-in release the test signs itself: see
  `FAKE_RELEASE`.
- **gpg's `VALIDSIG` and exit code don't mean the key is good**: a revoked or expired
  key gives both. Look for `GOODSIG` beside it.
- **A stage with `--platform=$BUILDPLATFORM` makes files for the builder.** Only what is
  the same on every platform, or was fetched for `$TARGETARCH`, may be copied from it. The
  toolbox once wasn't, and no test noticed: an arm64 machine ran the arm64 tool inside
  the amd64 image. The test reads the program's header instead of running it.
- **What is built once per platform can differ per platform.** Read a fact the lock
  file states from every image, not the first.
- **Break it and watch the test fail** (`kit-testing:review-tests`): remove the
  Dockerfile line or the setting and run the Docker test. Each run takes a minute or
  two, so list the mutations and run them in one background batch, and don't edit
  `src/` or `docker/` while it runs.

## 4. Check it against Docker

- Build for both platforms once by hand before the PR
  (`keelson build ... --platform linux/amd64 --platform linux/arm64`): the test
  builds only the machine's own, and the other runs under emulation.
- Docker finds `<name>@<digest>` only while a tag of that name is on the image. A tag
  that moves takes the old digest with it, so each image keeps a tag of its own.
- A change to naming, tags or pushing: try it against a registry on the loopback
  address (`docker run -d -p 127.0.0.1:<port>:5000 registry:2`), pull by the lock
  file's digest, and remove the registry afterwards.
- `keelson build` needs the containerd image store. Without it a built image's
  digest isn't the one a registry gives it.
- In `zsh`, an unquoted variable isn't split into words: `docker run $OPTS image`
  passes one argument. Run a trial with several flags in a variable through `bash`.
- Afterwards remove what the trial left: `docker image ls 'keelson-local/*'`,
  `keelson-keeper`, the trial's own tags, and any container still running.

## 5. Make the other files agree

`docs/manifest.md` (**Building its image**) says what an image holds.
`docs/runtime-claude-code.md` records what Claude Code did in the image.
`docs/threat-model.md` has a row for each thing an image defends. `git grep -n` the
path or setting you changed across `docs/`, `CLAUDE.md` and the plan.
