# Manifest (`keelson.yaml`): spec v0

Each project that adopts Keelson keeps a `keelson.yaml` in its own repo. The manifest
holds **every project-specific fact Keelson needs**, and Keelson's core holds none
(`CLAUDE.md`, rule 1).

A **project** is one repository that adopts Keelson. The **app** is the software that
repository builds. The project's other fact file is agent-skills-kit's
`.claude/project-profile.md`: the kit's workflows read it inside the instance, and
Keelson's core never reads it. When Keelson needs a fact, the fact goes in the
manifest.

The fields are defined by [`schemas/manifest.v0.schema.json`](../schemas/manifest.v0.schema.json)
(JSON Schema 2020-12), and this page describes them. `keelson validate` checks a
manifest against the schema. Until a step that reads a field is built, the field is
validated and otherwise unused.

[`examples/sample/keelson.yaml`](../examples/sample/keelson.yaml) is a small working
manifest. This example shows every field:

```yaml
version: 0
keelson: ">=0.1"                # the Keelson versions this manifest works with

project:
  name: example-project
  repo: https://github.com/example/example-project
  base_branch: main             # the default

github:
  app_client_id: Iv23liAbCdEfGhIjKlMnOp   # your team's GitHub App (public, not a secret)
  repository_id: 1296269        # needed for a private repository only

runtime: claude-code            # the only runtime until stretch goal S2

image:
  base: node:22-bookworm        # resolved to a digest in keelson.lock
  setup:                        # run once at image build
    - npm ci
  setup_inputs:                 # `up` re-runs setup when one of these changed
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
    - github                    # Keelson's own GitHub tools, through the broker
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
  idle_timeout: 30m             # step 2.4; the default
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

## Checking a manifest

```sh
keelson validate              # checks ./keelson.yaml
keelson validate <manifest>   # checks another file
```

It exits 0 when the manifest is valid and 1 when it isn't, with one line per problem
on standard error. Text from the file or the command line is printed so it can't
forge a line or drive the terminal: a control or invisible character (variation
selectors included) is written as `\uXXXX`, a backslash in the path or in a
parser's message is doubled, and a field name holding any of these, a quote, a dot
or a bracket is quoted. It checks, in this order:

1. The file is YAML 1.2 that reads one way: no duplicate keys (counting `1` and
   `"1"` as one), no unknown tags, no `%YAML 1.1` directive, no alias without an
   anchor, one document, and a mapping at the top. A key is text, a number or
   `true`/`false`, read as its text; not null (`~`), a list, a mapping, an alias or
   a value a tag such as `!!binary` makes.
2. `version` is a manifest version this Keelson reads. If it isn't, nothing else is
   checked, because the other fields can't be judged against the wrong version's
   schema.
3. Every field matches the schema. **An unknown field is an error**, so a misspelt
   limit can't be silently ignored.
4. This Keelson's version is inside the manifest's `keelson` range.
5. `limits.budget.warn_usd` is less than `limits.budget.pause_usd` when both are set.

Every command that reads a manifest runs the same checks first and refuses an invalid
one. Validation doesn't check that the files a manifest names exist (`policy`,
`test_env.compose`, `image.setup_inputs`): the steps that read them do.

## Building its image

```sh
keelson build                 # builds from ./keelson.yaml, writes ./keelson.lock
keelson build <manifest> --platform linux/arm64   # one platform only
keelson build --source .      # the commit checked out here, not project.repo's
keelson build --update        # resolve the base image and the plugins again
keelson build --push          # push the images to image.registry
```

`keelson build` (plan step 1.2) makes the project's image and writes
[`keelson.lock`](lock.md) next to the manifest. It needs Docker with the containerd
image store, which gives an image built on the machine the same digest a registry
would. The image holds:

- the app's code at `/workspace`, cloned from `project.repo` at the head of
  `project.base_branch`: a Git checkout of that one commit, with `origin` set and no
  earlier history (`up` fetches what it needs, step 1.3). The clone uses no
  credential, so `project.repo` must be a public `https://` URL until step 1.5.
  `--source <directory>` takes the commit that is checked out in a checkout on the
  machine instead, cloned inside the build from its `.git` directory. Only what is
  committed reaches the image: not a change that isn't committed, an untracked file
  or an ignored one. The directory must have a `.git` directory of its own, which a
  linked worktree and a submodule don't. It must also hold all its own objects, which
  a `git clone --shared` or `--reference` checkout doesn't (the clone fails), and have
  no submodules (the build refuses them; a build from `project.repo` fetches them)
- what `image.setup` installed, each command run in order in `/workspace`. The
  commands stay in the image as `/opt/keelson/setup.sh`. They run as root, before the
  two items below go in, so they can't use Claude Code, and what they write
  where it, its settings or the plugins go is removed. Root can still change the rest
  of the image, so list only commands you trust (`docs/threat-model.md`)
- Claude Code at the one version this Keelson is checked against, verified against
  its publisher's signed checksum list, with every update path off and prompt-free
  mode disabled (`/etc/claude-code/managed-settings.json`)
- the manifest's plugins under `/opt/keelson/plugins`, each marketplace at the commit
  the lock file records, enabled in the managed settings
- `/opt/keelson/busybox`, static tools that put the items above back after `up` has run
  setup again
- `/opt/keelson/relay`, the container's first process, which carries `gh`'s requests to
  the keeper's broker through the socket in `/run/keelson`, and `/opt/keelson/gh`, the
  settings that point `gh` there. Until plan step 3.6 that process runs as the base
  image's own user, so with a user that isn't root `gh` has no route, and `up` says so

`image.base` must have Git, a shell and glibc (Claude Code's Linux build needs it): a
Debian or Ubuntu image, not Alpine. The build says so when it doesn't.

Images are built for `linux/amd64` and `linux/arm64` unless `--platform` names one.
An image for the other kind of processor is built under emulation and is slower. The
keeper's image is built alongside (`docs/architecture.md`).

Each image is tagged `<platform>` (the newest build, such as `linux-arm64`) and
`<platform>-<the digest's first 12 digits>`. The second tag never moves, so the image
an earlier lock file names still runs after a rebuild, and it is the one `--push`
pushes. Old images therefore stay until you remove them with `docker image rm`.

A manifest that lists anything under `agent.mcp` can't be built until Keelson's
integrations catalog exists (step 3.3): the build refuses it.

## Running it

```sh
keelson up https://github.com/<owner>/<repo>   # the base branch's rules and code
keelson up <manifest>                          # this manifest and the lock file next to it
keelson up <manifest> --source .               # and the commit checked out here
keelson list                                   # every instance: owner, age, context, status
keelson attach <instance>                      # Claude Code in it; --new, or --shell for a shell
keelson run <instance> "<task>"                # one task with nobody watching; --continue
keelson down <instance>                        # save its work and remove it; --discard saves nothing
keelson up --resume <instance>                 # start a stopped one again, or a removed one's work in a new one
keelson list --saved                           # the removed ones whose work is saved
```

`keelson up` (plan step 1.3) makes an instance from the image `keelson.lock` names for
this machine's platform. If the image isn't on the machine it is pulled from
`image.registry` by digest. The instance gets the base branch's newest code: when that
has moved since the build, `up` adds it in a small image of the instance's own, and runs
`image.setup` again only if a file in `image.setup_inputs` changed or setup had edited a
tracked file (`docs/architecture.md`, **The image an instance starts from**). Work goes on a branch
named `keelson/<instance>`.

`up` stops when the lock file and the manifest disagree: another `project.repo`,
`image.base` or list of marketplaces, or an image built with other setup commands,
plugins or settings. The answer is `keelson build`.

`up` prints how large a session's context is before its first turn, by Claude Code's own
estimate: its instructions, tools, skills and plugins. `list` shows it as `CONTEXT`.

`attach` opens the instance's latest conversation, or a new one with `--new`. If your
terminal closes, Claude Code carries on until its turn ends or it asks something, and the
next `attach` takes over from it. So does an `attach` in a second terminal.

`run` starts a new conversation, or carries on the latest with `--continue`, and prints
the answer when the task ends. There is nobody to ask, so until plan Phase 3 it can only
read files and edit the ones in the checkout: it has no shell, and can't run tests. One
place outside the checkout it can still write is Claude Code's own memory
(`~/.claude/projects/-workspace/memory/`), which later sessions in the instance start
with and which `down` removes (`docs/runtime-claude-code.md`, section 6). Whether Claude
Code lets it write any other place of its own is unverified. It says
which tools it was refused, and stops at `limits.run`. It exits with 0 only when Claude
Code reports success, and it refuses to start while another session is open.

Conversations are saved on your machine after each `attach` and `run` and at `down`, in
`~/.local/state/keelson` (or under `$XDG_STATE_HOME`), readable by your account only. They
hold everything the agent read, secrets included, and stay until you delete them;
`down --discard` deletes that instance's, before or after it was removed. Over 256 MB of
them can't be saved, and `down` says so instead of removing the instance.

`down` saves the work in `/workspace` in the same place, then removes the instance:

- **Saved:** every branch and tag, stashes, commits that no branch leads to any more, what is staged, and
  each file as it is, new ones too.
- **Not saved: files Git ignores**, such as a `.env` or `node_modules`. `down` names them (the
  first ten, and how many more), in a second worktree or a submodule too, before it
  removes them, and doesn't wait for an answer: copy what you need out first. Nor are the repository's own Git settings (a sparse checkout
  comes back with all its files) and hooks, a merge or rebase that was going on (its files are), and anything outside
  `/workspace` but the conversations.
- **When it can't save, nothing is removed.** It says why, and leaves the instance stopped.
  A Git repository inside the checkout is one reason, a second worktree there with
  uncommitted changes, or with Git LFS files, another, and more than 256 MB a third.
  So is a second worktree anywhere outside `/workspace`, clean or not, until it is removed, and a stash in a submodule. A large file that was committed
  or stashed counts until Git has deleted it, and the message says how. A commit that an earlier restore
brought back is kept by a ref under `refs/keelson/lost`, to delete first.

`keelson up --resume <instance>` makes a new instance with that work and its conversations,
on the commit the work was made on, under the rules the base branch has now. The rules come from
`project.repo`, or from a manifest given after the name, with `--source` if you use it:
that checkout must be at the same commit. If the project has submodules and `keelson.lock`
has been built again since, give a manifest whose lock file is for the commit the work was made on. Saved work isn't redacted, and stays until
`down --discard <instance>`.

What happens in an instance is logged on your machine too, under `events` in the same
directory: when it was made, stopped and removed, how each run ended, each tool call and
each model request's tokens (`docs/event-log.md`). Known kinds of secret are taken out
first. `down` never deletes a log, with `--discard` either: delete its file when you no
longer want it. If the log can't be written, a full disk for one, nothing new runs in the
instance, and `list` says why.

In an instance, Claude Code, Git and `gh` hold a placeholder where each wants a
credential. Model requests, a fetch of the project's repository and `gh api
repos/<owner>/<repo>/...` go to the keeper's broker, which adds the owner's credential;
a push, another repository and GitHub's GraphQL API (so `gh pr` and `gh issue`) are
refused there (`docs/credentials.md`). Your model key is read whenever
a keeper is handed it (at `up`, and when a keeper has restarted), and never to list or remove
an instance, from
`KEELSON_MODEL_KEY_COMMAND`, a command that prints it, or else from `ANTHROPIC_API_KEY`,
and is never stored.

`up` signs you in to GitHub by a code it prints, through the app `github.app_client_id`
names, and refuses without one. A private repository also needs `github.repository_id`,
and `up` is then given the path of the checkout's `keelson.yaml`, not the repository's
URL: the manifest names the app, and can't be read from GitHub before signing in.
`keelson build` asks for the same sign-in when it can't read the repository without it.

## Fields

"Read by" names the plan steps (`docs/plans/keelson-v1.md`) that use the field. A field
with no default and "no" under Required is simply absent when left out.

| Field | Required | Default | Read by | Notes |
|---|---|---|---|---|
| `version` | yes | | all | The manifest schema version: `0`. Keelson refuses versions it doesn't know |
| `keelson` | yes | | all | The Keelson versions this manifest works with, as a range (see **Value formats**). Keelson refuses to run when its own version is outside it, whether too old or too new |
| `project.name` | yes | | 1.2, 1.3 | Names the project's images and instances. Lowercase letters, digits and hyphens, at most 63 characters |
| `project.repo` | yes | | 1.2, 1.3, 1.5 | The project's repository on GitHub, as `https://github.com/<owner>/<name>` (`.git` or one `/` may follow): where the app's code is cloned from, and the one repository an instance's GitHub token and its broker reach. Nothing else is taken: another host, `ssh`, a path, or a URL with a credential, `?` or `#` in it. It is copied into the lock file and the image (`docs/credentials.md`) |
| `project.base_branch` | no | `main` | 1.2, 1.3 | `keelson build` clones its head, unless given `--source`. `up` fetches it and creates a work branch from it. Also the branch the rules are read from (see **Which copy is used**) |
| `runtime` | yes | | 1.2 | One of the seams (plan §3). `claude-code` is the only value until stretch goal S2 |
| `image.base` | yes | | 1.2 | The base image, with Git, a shell and glibc. Resolved to a digest in `keelson.lock`, and kept at that digest until `keelson build --update` |
| `image.setup` | no | none | 1.2, 1.3 | Shell commands run in order, in the app's checkout, when the image is built, and again by `up` when a setup input changed: they must work a second time on their own results. The build stops at the first that fails |
| `image.setup_inputs` | no | none | 1.3 | Files or directories, by their paths in the repository, whose change since the image was built makes `up` re-run `setup`. `up` stops at one that isn't in the repository. With none, `setup` isn't run again when the code moves on |
| `image.registry` | no | | 1.2, 7.2 | Where built images are pushed and pulled from by digest: an image name such as `ghcr.io/<owner>/<repo>`. Must be private (plan D19). The keeper's image goes beside it, as `<registry>/keeper`. Without it, images stay on the machine that built them, named `keelson-local/<project.name>` (and `keelson-keeper`) |
| `agent.plugins.marketplaces` | no | none | 1.2 | Plugin marketplaces, each as `github: <owner>/<repo>`. The commit actually used is recorded in `keelson.lock` |
| `agent.plugins.enabled` | no | none | 1.2 | Plugins to enable, each as `<plugin>@<marketplace>` |
| `agent.mcp` | no | none | 1.2 | MCP servers, by their names in Keelson's integrations catalog. One that needs a credential goes through the broker. `github` is Keelson's own small set of tools, not the upstream server (`docs/credentials.md`) |
| `agent.model.endpoint` | no | `default` | 1.5 | One of the seams (plan §3). `default` is the provider's own API, `https://api.anthropic.com`. Anything else is the address of a gateway that speaks the same protocol, as `https://`, with a host name (or an IP address written in full) and a port that exists if it names one, made of unaccented letters, digits and `. _ ~ - : /` only, so with no credential, `?`, `#` or `%` in it and no letter that only looks like another (`http://` only for `127.0.0.1`, `localhost` or `[::1]`, which is the keeper's own container). The instance never reaches either: its keeper's broker sends each model request on there, **with the key of whoever ran `up`**, so `up` names an address that isn't the default (`docs/credentials.md`) |
| `agent.context_budget_tokens` | no | | 1.7, 6.3 | `up` warns when the starting context is larger than this. No warning when absent |
| `test_env.compose` | with `test_env` | | 2.1 | The Compose file for the test environment's services. Leave `test_env` out for a project with none |
| `test_env.seed` | no | | 2.1 | A command that loads test data once the services are up |
| `test_env.ready_check` | no | | 2.1 | A URL that answers once the app is ready |
| `test_env.preview_port` | no | | 2.2 | The port the app serves on inside the instance, which the preview URL points to |
| `policy` | no | | 3.1 | The path of the project's policy file. Prompt-free mode needs one (3.7) |
| `network.egress_allow` | no | none | 3.4 | Domain names the instance may reach, with no scheme, port, path or wildcard. An IP address isn't accepted. With none, the instance reaches only what the broker offers. Can't list a service the broker holds a credential for, which 3.4 checks |
| `limits.cpu` | no | `2` | 1.3 | CPUs the instance may use. May be a fraction |
| `limits.memory` | no | `4g` | 1.3 | Memory the instance may use |
| `limits.idle_timeout` | no | `30m` | 2.4 | An instance idle this long is stopped. Its files are kept, and `up --resume` brings it back |
| `limits.run.max_turns` | no | `100` | 1.4 | A headless run stops at this many turns, or at `max_time`, whichever comes first |
| `limits.run.max_time` | no | `1h` | 1.4 | An instance keeps the limits it was made with |
| `limits.max_lifetime` | no | `24h` | 8.6 | The longest a cloud instance lives |
| `limits.budget.warn_usd` | no | | 6.2 | Warn the owner when the instance has spent this much. Must be less than `pause_usd` |
| `limits.budget.pause_usd` | no | | 3.7, 6.2 | The broker refuses model requests once the instance has spent this much. There is no default, and prompt-free mode is refused without it |
| `github.app_client_id` | with `github` | | 1.5 | The client ID of the GitHub App owners sign in through at `up`, which starts with `Iv`. Each team registers its own app (plan D31, `docs/credentials.md`). It is public. The app's client secret and private key are never needed, and never go here. `up` refuses without it |
| `github.repository_id` | for a private repository | | 1.5 | The number GitHub gives `project.repo`: `gh api repos/<owner>/<name> --jq .id` prints it. A sign-in is limited to one repository by this number, and GitHub gives a private repository's only to someone signed in, so `up` can't look it up first. Once signed in, `up` checks that the number is `project.repo`'s and that the sign-in reaches nothing else, and stops if not. Without the field, the number is looked up, which works for a public repository only |
| `tracker.kind` | with `tracker` | | Phase 5 | After V1. `github-issues` is the only value |

Phase 2 (step 2.1) may still change `test_env`.
Any such change follows **Versions** below.

## Value formats

- **Durations** (`idle_timeout`, `max_time`, `max_lifetime`): a whole number of at
  most six digits and a unit, `s`, `m` or `h`: `90s`, `30m`, `2h`. That allows more
  than one Node timer holds (2^31 - 1 ms, about 24.8 days), so the steps that read a
  duration don't rely on a single timer.
- **Sizes** (`memory`): a whole number of at most six digits and a unit, `m` for
  mebibytes or `g` for gibibytes: `512m`, `4g`.
- **Whole numbers** (`max_turns`, `context_budget_tokens`): at most
  9007199254740991 (2^53 - 1), the largest a JSON number holds exactly.
- **Version ranges** (`keelson`): one or more comparators separated by single spaces,
  all of which must hold. A comparator is an optional `>=`, `>`, `<=`, `<` or `=` and
  a version of one to three numbers; missing numbers are zero and a bare version means
  `=`. So `">=0.1 <1"` accepts 0.1.0 up to, but not including, 1.0.0. There is no `^`,
  `~`, `||`, wildcard or pre-release tag: Keelson refuses a range it can't read
  instead of guessing. Quote the value, or YAML reads `0.1` as a number.

## Versions

Two versions are in a manifest, and they answer different questions:

- `version` is the **shape of the file**. A change that makes a valid manifest invalid
  or changes what a field means gets a new number and a new schema file, and Keelson
  keeps reading the old ones or converts them (step 9.3). Until Keelson's first
  release (step 9.2), version 0 may change in place.
- `keelson` is **which Keelson releases the project has been set up for**. Set a lower
  bound when the manifest relies on a newer Keelson's behavior, and an upper bound to
  hold the project back from a release it hasn't been tried on.

## Which copy is used

The agent can edit its own checkout, so Keelson reads the manifest, `keelson.lock`, the
policy and the test environment file from the base branch (`keelson up
<repository-url>`), or from a path the owner passes on the host (`keelson up
<manifest>`). There is no default: a manifest in the current directory could be on a
branch an agent wrote. The base branch is the one the manifest on the repository's
default branch names, and the manifest there must name the same one. With a path on the
host, the lock file next to that
manifest is used, which is how a locally built image is run (step 1.2). A change the
agent makes to one of them takes effect only once it's merged, and pushing it needs the
owner's approval (step 3.8).

## The lock file (`keelson.lock`)

`keelson build` writes `keelson.lock` next to the manifest (step 1.2), and the project
commits it. It records what the manifest resolved to: the base image's digest, the
Claude Code version, each plugin marketplace's commit, the Keelson version, the
commit of the app's code, and the built image's digest for each architecture. `up`
runs what the lock file names, so two people at the same commit get the same instance
(step 7.4). Its fields are specified in [`docs/lock.md`](lock.md).

## What isn't in the manifest

- the **owner**, from the authenticated identity of whoever ran `up` (plan D14)
- **credentials**, issued at `up` and kept in a broker outside the instance (step 1.5)
- the **backend** (`docker` or `aws`), chosen at `up`
- what a team shares across projects: the policy floor, approvers, budget ceilings,
  and where the shared store is. Those go in the team config (step 7.1)

Secrets never go in a manifest or a lock file.
