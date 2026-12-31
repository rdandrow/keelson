# Architecture

How Keelson's parts fit together: the two interfaces everything else is written
against, where an owner's identity comes from, what `list` trusts, what makes two
instances identical, and the long-running process beside each instance. This is plan
step 0.6, written on 2026-12-14. Step numbers are the plan's
(`docs/plans/keelson-v1.md`).

**Nothing here had been run when it was written.** Docker wasn't installed then, so a
statement about Docker rests on its documentation and is marked **docs**. Step 1.2 has
since built both images, and step 1.3 the instances: what its tests showed is marked
**tested** (Docker 29, on Docker Desktop for the first run). 1.11 tests the design on
a cloud host. **Still unverified** lists what later steps must show. Design choices are
Keelson's own and carry no label.

## Summary

| Question (plan 0.6) | Answer | Built in |
|---|---|---|
| What is the host process? | One **keeper** per instance: a second container beside the agent's, from Keelson's own image. Decided 2026-12-14 (plan D20) | 1.3 |
| How does it start? | `up` creates it before the agent's container and hands it the credentials | 1.3, 1.5 |
| How does it find its instance after a crash or restart? | It never loses it: it serves one instance, named in its own labels. What it loses is the credentials in its memory, and the broker refuses until the owner's CLI hands them back | 1.3, 1.5 |
| What notices that it died? | The instance's network (the keeper is its only route out), a supervisor inside the instance, and the next CLI command | 3.4, 3.7 |
| Where does the owner's identity come from? | The GitHub login that the sign-in at `up` belongs to. Decided 2026-12-14 (plan D14) | 1.5 |
| What does `list` trust? | The backend's labels | 1.3 |
| What does "identical" mean? | The same fingerprint: a short list of digests and hashes | 7.4 |

## The parts

| Part | Lives | Lifetime | Holds |
|---|---|---|---|
| The CLI (`keelson`) | On the owner's machine | One command | Nothing between commands |
| The backend | Docker, later AWS | | The containers, networks and volumes of every instance, with labels |
| The agent's container | In the backend | The instance | The project's image: the checkout, Claude Code, the test environment's client side. No credentials |
| The keeper | In the backend, beside it | The instance | The broker, the egress proxy, the event log writer, the timers. The instance's credentials, in memory only |
| The state store | A local directory, later a shared remote store | Outlives every instance | Event logs, memory, saved work, session history |
| The owner's credential store | On the owner's machine | Outlives every instance | One GitHub refresh token for each instance, from `up` until `down`, and who last signed in (`docs/credentials.md`) |

The CLI is the only part with the backend's full powers. The keeper has none: it
can't create, stop or remove a container.

**What a keeper that is taken over can reach** is what it holds, and that is more
than one instance's worth (`docs/credentials.md`): the owner's model key, which is
long-lived; a GitHub token, for up to eight hours, limited to the project's repository when
issued and checked again at each renewal (`docs/credentials.md`); this instance's part of the state store; and the owner's
reviewed memory for the project, to read. It can't reach the backend, another
owner's data, or another instance's logs, saved work or session history. The keeper
is therefore hardened like the agent's container (3.6), and the code in it that
reads requests from the instance is kept small.

## The backend interface (seam 5)

Everything that creates or touches an instance goes through these calls
(`src/backend.ts`; `expose` joins them in 2.2). An
**instance** at this level is a group: the agent's container, its keeper, the test
environment's services (Phase 2), two private networks and their volumes, all
carrying the same `keelson.instance` label. The Docker
backend makes the group from separate objects. The AWS backend may make it one
machine that runs both containers (1.11 decides).

| Call | Does |
|---|---|
| `create(spec)` | Makes the whole group, stopped. On any failure it removes what it made |
| `start(id, part)` | Starts one part. `up` starts the keeper, hands it its credentials through `exec`, waits for it to report unlocked, and only then starts the services and the agent's container |
| `stop(id, part)` | Stops one part. The agent's container is always stopped before the keeper |
| `destroy(id)` | Removes the group and its volumes, and reports anything it couldn't remove |
| `exec(id, part, command, streams)` | Runs a command in one part (`agent`, `keeper` or a service), with input and output as streams. Files are copied in and out this way, as data |
| `expose(id, port)` | Returns a URL that reaches a port of the agent's container. The agent's container is on internal networks only, so the URL leads to the keeper, which passes the connection in (see **Network**) |
| `list()` | Returns each group there is anything left of, with its labels and each part's state |

Step 1.3 found two more were needed. `platform()` says which kind of processor images
run on, so `up` can pick the digest. `exec` is two calls in the code: `exec`, whose
output Keelson reads, and `attach`, which gives a command the owner's own terminal.

The `spec` carries the image digests, the labels, `limits.cpu` and `limits.memory`,
the test environment file (as read from the base branch), the agent's container's first
process and the variables its commands start with, the variables that tell the keeper
what its broker serves (the project's repository, and where the model and GitHub are),
and **one optional mount, for the keeper only**, which the state store's implementation
supplies (see below). None of those variables is a secret: anyone who can list
containers can read them.
Nothing from the host's file system reaches the agent's container, and no host port
is fixed (plan §3).

The interface deliberately has no "run this image" call. Saving work (1.8) needs a
throwaway container to run Git on a copy of the agent's repository, so the group has a
third part for that, `copy`, with three calls: `openCopy` makes it, `copy` brings one
directory of the agent's container into it, and `closeCopy` removes it. It is made from
the instance's own image, as built, with no network and no credentials, and carries the
group's labels, so whatever removes the group removes it too (**Saved work**).

## The state store interface (seam 6)

Everything that must outlive an instance goes through five calls (`src/state-store.ts`),
and a sixth, `mount`, that connects a keeper (below), on keys of the form
`<owner id>/<project>/<kind>/<name>`. The kinds are `events`, `memory`, `pending` (memory not
yet reviewed), `work` and `sessions`. Under every kind but `memory`, a name has the
form `<instance id>/<rest>`, so each instance's objects sit under a prefix of their
own (a directory, in the local store), which is how the store hands a keeper its own instance's
objects and no other's.

| Call | Does |
|---|---|
| `put(key, stream)` | Writes an object whole |
| `append(key, bytes)` | Adds to the end of an object. Only event logs use it |
| `get(key)` | Reads an object as a stream |
| `list(prefix)` | Names the keys under a prefix |
| `delete(key or prefix)` | Removes one object, or everything under a prefix |

A key starts with the owner's numeric ID, so the remote store can limit each member
to their own prefix (7.2), and a renamed login keeps its data. Every such limit, and
every `list`, uses the prefix with its trailing `/` (`12/`, never `12`), or member
12's limit would also cover member 123's keys. The same goes for an instance's ID.

**The local store** is `$XDG_STATE_HOME/keelson`, or `~/.local/state/keelson`, on macOS
too. Only the owner's account can open it. A key holds letters, digits, `.`, `_`, `-` and
`/` only, because an instance names some of its objects and a key becomes a path here.

**Who writes.** While an instance runs, its keeper appends the event log and writes
memory checkpoints. The CLI writes the `work` kind, at `down`, before it destroys
anything, and the `sessions` kind: the
conversations, after each `attach` and `run` and at `down`, and the size of the starting
context, at `up` (**Sessions**).

**How the keeper reaches the store.** A store implementation says how a keeper is
connected to it, and the CLI puts that in the `spec`. The local directory answers
with a mount: a directory of this instance's own, and nothing beside it. Each step mounts
what its part of the keeper needs. 1.6 mounts the instance's `events`, and 4.1 and 4.2 about `pending` and the owner's reviewed `memory`, read-only.
`sessions` and `work` are never mounted: the CLI writes them, and they hold everything the
agent read or made.
Memory the instance writes goes to `pending` (4.2). Nothing is mounted into the
agent's container. The keeper runs as the owner's own user ID, so that it can write in a
directory only that account can open; for an owner who is root the directory is given to
the image's ordinary user instead. **Tested** (1.6): the keeper writes there on Docker
Desktop, and CI repeats it on Linux; it finds no other instance's log, and the agent's
container finds none. **Unverified:** Docker without root, or with user namespaces, where
an ID in a container isn't the same one outside; `up` refuses there if the log can't be
written. A remote store answers with a URL and a short-lived credential
limited to the same paths (7.2). Plan §3's rule against host mounts for state is
reworded to allow exactly this one, since the local store can't work without it.

## Identity (D14)

The owner of an instance is a GitHub account. At `up` the owner signs in to GitHub by
approving a code (`docs/credentials.md`). The CLI then asks GitHub who the
sign-in belongs to (`GET /user`) and records two values as labels on the group:

- **`owner`**, the login, such as `octocat`. It is what people see, and it is the
  event log's `owner` field (`docs/event-log.md`).
- **`owner_id`**, the account's numeric ID. Logins can be renamed and IDs can't, so
  every access check and every state store key uses the ID.

**Commands other than `up`.** The CLI keeps nothing secret between commands, and
only `up` signs in. So:

- A command on an instance (`attach`, `run`, `down`, unlocking a keeper) needs that
  instance's refresh token from the owner's credential store. Having it is the proof
  of being the owner. On a machine without it, or to use an instance once it has
  expired, the owner signs in again for that instance, through the app and for the
  repository number its labels name.
- A group with no `owner_id` (something else's object under Keelson's label, or one
  whose other labels were lost) is no one's: `down --discard` removes it with no
  sign-in, and nothing else is done with it (plan D41).
- A command on local data with no instance (`list --saved`, reviewing memory) uses
  the owner the CLI recorded at the last sign-in: a login and an ID in `owner.json`,
  beside the local store, which is no secret. That is remembered, not proven. It is enough because
  the local store is files on the owner's own machine, protected by that machine.
- Anything shared proves it. The remote store and another member's instances check
  a real sign-in that leads to the same GitHub ID (7.2, 7.6).

**Tests and CI have no browser.** The sign-in is one function, and tests replace it
with a fake that returns a fixed owner and no GitHub token; the public sample
project clones without one. A released build has no setting that does this. Steps
1.3 and 1.4 are built with that fake, before the app exists, and 1.5 adds the real
sign-in.

The operating system's username is never used (plan §3, seam 1). Keelson needs GitHub
in V1 for repos and PRs already, so this adds no new service. A project on another
host would need a second identity source; that is out of V1's scope.

**Docs.** `GET /user` returns the authenticated user, and its response lists `login`
as a required string
([users](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)).
GitHub's own tutorial for a CLI does exactly this with a device-flow token
([building a CLI](https://docs.github.com/en/apps/creating-github-apps/writing-code-for-a-github-app/building-a-cli-with-a-github-app)).

## What `list` trusts

The backend. `list` reads the groups carrying Keelson's labels, so it is right after
a crash, with no file of Keelson's own to go stale. **Docs:** `docker ps --filter
"label=color=blue"` "matches containers with the `color` label with the `blue` value"
([docker container ls](https://docs.docker.com/reference/cli/docker/container/ls/)),
and labels "are static for the lifetime of the object"
([labels](https://docs.docker.com/engine/manage-resources/labels/)).

| Label | Value |
|---|---|
| `keelson.instance` | The instance's ID |
| `keelson.part` | `agent`, `keeper`, or `service:<name>` |
| `keelson.owner`, `keelson.owner_id` | As above |
| `keelson.project`, `keelson.repo` | The manifest's `project.name` and `project.repo`. A repository's address can't hold a credential (`docs/manifest.md`) |
| `keelson.commit` | The base branch's commit the instance started from |
| `keelson.created` | When `up` ran, in UTC |
| `keelson.version` | The Keelson version that made it |
| `keelson.run_max_turns`, `keelson.run_max_time` | The manifest's `limits.run`. Later commands have no manifest to read, and the checkout's copy is the agent's to edit |
| `keelson.github_app`, `keelson.github_repository` | The manifest's `github.app_client_id` and `github.repository_id`, or empty. Signing in again for the instance needs them, and both are public |
| `keelson.fingerprint` | See **Identical instances**. Added by 7.4 |

Labels never hold a secret: anyone who can list containers can read them.

A status comes from the states of the agent's container and the keeper (a service's
state is shown beside it and doesn't change the status), which the backend reports, and from one
question the CLI asks a running keeper through `exec`: whether it holds a
usable credential for the model and one for GitHub. A keeper that lacks one,
or whose GitHub token has expired, is `locked`, and `list` names which.

| Agent's container | Keeper | `list` shows | The CLI then |
|---|---|---|---|
| Running | Running, holding credentials | `running` | |
| Running | Running, missing a credential or holding an expired one | `locked` (GitHub, the model, or both) | Hands them back or renews them, if the owner ran the command |
| Running or paused | Stopped, paused or missing | `unguarded` | Stops the agent's container at once |
| Paused, or in a state Keelson doesn't know | Running | `paused` | Offers `up --resume`, which stops the container and starts it again: files are kept, and what was running isn't |
| Stopped, never started or missing | Either | `stopped` | Offers `up --resume` or `down` |

A keeper that Docker is restarting is given two seconds to come back before it counts
as stopped. One that runs and doesn't answer is `locked`. The CLI stops an `unguarded`
instance whoever owns it: that only closes something, and costs no work.

An instance that has been torn down no longer exists in the backend. Its saved work
is in the state store, and `list --saved` reads it from there.

## Saved work (1.8)

`down` saves an instance's work and then removes it. `up --resume` puts it into a new
one. The code is `src/saved-work.ts`, `docker/save-work.sh` and `docker/restore-work.sh`.

**There is one way to save, for a running instance and for one that died.** The session
is asked to end, the agent's container is stopped, and `/workspace` and the conversations
are copied from it into the `copy` part, container to container. Git runs there. So nothing
writes while the files are read, a broken or changed Git in the instance doesn't matter,
and the case that is hard to test, the crash, is the case that always runs. Cost: the
whole checkout is copied, ignored files too. **Tested:** 40,000 files and 480 MB of them
took 16 seconds, and the sample 2.

**The agent's repository names programs, and none runs.** Hooks, filters, `core.fsmonitor` and
the rest come from a repository's own config. The scripts work through a second
repository that has none of them, and which only borrows the first one's objects. It says
that no attribute applies, so each file is kept byte for byte. The one command given the
agent's own config reads its refs. **Tested:** with a program planted in ten
settings and six hooks, which a plain `git status` in the instance ran, it didn't run while
saving or restoring. Nor did one named by a repository inside the checkout, which Git would
have entered to see whether it had changed.

**What is kept** is a Git bundle and a record (`work.bundle` and `work.json`): each branch
and tag, `HEAD`, each stash, commits nothing leads to any more, what was staged, and every file
Git doesn't ignore. The bundle leaves out the commit the instance started from and all
before it. Git's config and hooks aren't kept. `down` names what isn't kept before it removes anything:
files that Git ignores (D33), those inside a second worktree or a submodule too, and that a merge or rebase was going on.

**When it can't save, it doesn't remove.** The instance stays, stopped, and the message
says why and what to do: no Git repository, over 256 MB, a store that can't be written, or
a repository inside the checkout, which Git keeps only as a commit's name. A submodule that is as the base commit has it
is no obstacle, unless it has a stash or something staged; its commits on other branches aren't looked for. A second worktree in the
checkout with nothing uncommitted is left out and named, and one with changes is refused. So is one, or a submodule, with files that a filter changes
(Git LFS): telling whether they changed would mean running the filter. A second worktree outside the checkout is always
refused: its files aren't in the copy, so whether it is clean can't be told.

**A restored instance starts from the commit the work was made on**, not the base branch's newest,
so the agent's changes are the only ones there, and merging a base that moved is a step
somebody takes knowingly. Its rules, though, are the base branch's as they are now. A project with submodules is the
exception: its image can't be moved to another commit (D25), so once `keelson.lock` is for a
newer one, `up --resume` needs the manifest and lock file that were for the old one, by path. The work goes in
before Claude Code first starts there. The old work branch becomes the new instance's. What was
saved stays until `down --discard` with the old instance's name.

**A stop saves nothing by itself.** The files of a stopped container are kept, and `down` or
`up --resume` finds them.

## Identical instances (7.4)

Two instances are identical when their **fingerprints** match. The fingerprint is a
hash over:

- the manifest, as resolved, and the base branch's commit
- `keelson.lock`, whole: the project image's digest for every architecture, the
  Claude Code version, and each plugin's commit. Two people on different kinds of
  processor run different digests from the same lock file, and are identical
- the keeper image's digests for every architecture, and the Keelson version
- the resolved policy, after layering (7.3)
- the managed settings file the instance starts with (3.2)

It leaves out what is meant to differ: the instance's ID, its owner, times,
credentials, memory, session history, and preview URLs. Step 7.4 builds the
comparison and prints which item differs. Whether the fingerprint also goes into the
event log is 7.4's choice, made through the `contract-change` skill.

## The keeper

The plan called this the host process. It is everything that must keep running
between CLI commands, and there is **one per instance**.

**What it runs:** the credential broker (1.5), the egress proxy (3.4), the event log
writer (1.6), the idle timer (2.4), approval
timeouts (3.5), memory checkpoints (4.2), and the spending limit (3.7).

**The event log** (1.6, `src/event-writer.ts`). Claude Code reports each tool call and
model request to the keeper on a port of its own (OpenTelemetry's log export, set in the
image's managed settings), and the CLI hands over what it did through `exec`. The writer
numbers each line, redacts it and appends it. It reads the log's end before each write,
since the CLI writes the lines about an instance whose keeper isn't running. A report can
only add lines of two types, `tool_call` and `usage`, so nothing in the instance can write
a `lifecycle` or `gate` line. What unfinished reports make the keeper hold is limited, and
its container has a memory limit of its own, 512 MB. Before anything new starts the CLI
asks for the keeper's status, for which it tries whether another line would fit. When the log can't be written the broker refuses, and the
status the CLI reads says so.

**Why a container per instance, and not one process per host:**

- It is the same on a laptop and on a cloud host, which a background process on the
  owner's machine is not.
- The instance's only route out is its keeper, so a dead keeper means no outside
  access. That failure is closed without any code noticing it.
- One keeper failing affects one instance.
- It restarts with the backend, with nothing to install or supervise on the host.

**What it costs:** Keelson has a second image to build and release (1.2, 9.2). It
contains no Claude Code, so it may be published (plan D19 doesn't apply). And
anything that spans instances, such as a team budget, has to read the state store,
because no single process sees every instance (6.2).

### Network

The instance has two private networks, both internal. The agent's container and the
keeper share the first. The agent's container and the test environment's services share
the second. The keeper also joins a third, ordinary network, and it is the only part that
does. That one is the instance's own too, and not Docker's default network, where every
other container on the machine could reach the keeper. The broker listens only on the
first network's address. **Tested** (1.3): from the agent's container the keeper answers,
and an outside host, another instance's keeper and the keeper's outside address don't.
The cost is three networks for each instance. Docker's default address ranges ran out
after 29 here, so a machine holds about nine instances; after that `up` fails with
Docker's "all predefined address pools have been fully subnetted" and removes what it
made. Docker's `default-address-pools` setting raises the number. **Docs:** on an
internal network
containers "may communicate between each other, but not with any other network, as no
default route is configured and firewall rules are set up to drop all traffic to or
from other networks"
([docker network create](https://docs.docker.com/reference/cli/docker/network/create/)).

The same page adds: "Communication with the gateway IP address (and thus
appropriately configured host services) is possible". So an internal network alone
doesn't keep a container from a service listening on the host, and that goes for
both networks. Step 3.4 must close it and test it from the agent's container and
from a service (`docs/threat-model.md`).

Inside the instance, the broker's endpoints are the keeper's name on the first
network (`docs/credentials.md`). `gh` needs a Unix socket rather than an address, and
no volume is shared between the two containers, so the supervisor (below) runs a
small relay in the agent's container: a root-owned socket at a short, fixed path,
passed on to the keeper's address. Step 1.5 built the relay (`docker/relay.c`, a static
program in the image) before 3.6 adds the supervisor and the unprivileged agent user, so
until then the relay is the container's first process, and 3.6 tests that the agent's
user can't replace the socket. **Tested** (1.5): a request sent to
`/run/keelson/gh.sock`, by root and by another user, reaches the broker and its answer
comes back. Until 3.6 the relay runs as the image's own user, so in an image whose user
isn't root it can't make the socket: the instance is made all the same, and `up` says
that `gh` has no route. The alternative, a volume holding only the socket
and mounted into both, would be the one thing shared between them. The keeper knows a request came from the agent's
container because nothing else is on that network. The services are on the second
only, so they have no route to the broker or the proxy, and none outside once 3.4 has
closed the gateway address: a service that needs the internet doesn't get it in V1.

**The services** are started by the backend from the test environment file in the
`spec`, as parts of the group, so `destroy` and `list` cover them. Neither the agent
nor the keeper can start a container. Step 2.1 builds this and says which parts of a
Compose file it accepts.

**The preview URL** comes in through the keeper. The `spec` names the manifest's preview port. `create` publishes one port of the
keeper on the host, chosen by the backend and not fixed, bound to the loopback
address on a laptop, and the keeper passes connections on it to that port in the
agent's container. `expose` returns its URL, and refuses any other port.
**Docs don't say** that a container on an internal network can publish a port, and
on Docker Desktop the host can't reach a container's address directly, which is why
the route is the keeper. Step 2.2 builds and tests it, and 8.4 puts a sign-in in
front of it.

### Starting, and handing over credentials

0. `up` checks the lock file against the manifest and this machine's platform, so
   nobody signs in for an instance that can't be made.
1. `up` runs the GitHub sign-in, checks that the token reaches the project's
   repository and no other (`docs/credentials.md`), and learns the owner. If the
   check fails or can't be made, `up` stops here, before `create`. Then it settles
   the image (**The image an instance starts from**), fetching the base branch with
   the sign-in. (`up --resume` of a removed instance signs in first, from what the
   instance's labels say, and reads the rules with the sign-in: a private
   repository's can't be read before. The rules must then name the same app.)
2. `create` makes the group. `start` starts the keeper.
3. The CLI sends the keeper its credentials over `exec`'s input stream. They are
   never in an environment variable, a label, an image or a file: `docker inspect`
   shows the first three to anyone with access to Docker. **Tested** (1.5): after a
   session had run, neither credential was in what `docker inspect` and `docker logs`
   show of either container, in the instance's event log, or in any file or process of
   the agent's container.
4. The keeper reports unlocked and logs that the instance was made. Then the services and
   the agent's container start. `up`
   then creates the work branch, `keelson/<instance>`, in the agent's container.

A failure or an interrupt at any point removes the group and the instance's own image.
A second interrupt ends `up` at once, and `keelson down` removes what is left.

### The image an instance starts from

The lock file's image holds the commit it was built at, and the base branch moves on.
When the two differ, `up` builds a thin image on top of the locked one
(`docker/refresh.Dockerfile`, plan D25): it checks out the base branch's commit, runs
`image.setup` again only if a file in `image.setup_inputs` changed or setup had changed
a tracked file, and then puts the guardrails back from the locked image, because setup
runs as root. The tools that do that are in the locked image too
(`/opt/keelson/busybox`), so `up` needs no other image. It is a build and not a step in the instance because the agent's container
has no route out, and nothing setup leaves running can outlive a build. The image
belongs to the instance: it carries the group's labels, and `destroy` removes it.

Its digest differs from one machine to the next. Two instances are still identical by
the rule below: the lock file and the base branch's commit decide what is in it.

`up` also refuses a locked image whose setup commands or managed settings aren't the
ones the manifest gives, which is what a manifest edited after the build looks like.

### After a crash, a restart or a sleep

The keeper keeps the credentials in memory only, so every restart of it ends in the
`locked` state: the instance is intact, the broker refuses every request, and 3.3 logs
the refusals (with a remote store, kept on the keeper's volume until it can reach it
again). The next CLI command the owner runs (`attach`, `run`, `list`,
`approvals`) hands the credentials back. Nothing else needs recovering, because the
keeper's other state is in the store or on its volume:

| Event | What happens |
|---|---|
| The keeper crashes | The backend restarts it, because it exited with an error (**tested**; the `on-failure` policy, see below). It comes back `locked` |
| Someone runs `docker kill` on the keeper | Docker takes it for a deliberate stop and doesn't restart it (**tested**). The instance is `unguarded`, and the next command stops it |
| Docker restarts | **Tested** on Docker Desktop, with `docker desktop restart`; CI repeats it on Linux. **Docs:** "By default, when the Docker daemon terminates, it shuts down running containers" ([live restore](https://docs.docker.com/engine/daemon/live-restore/)), and `on-failure` doesn't start them again. The instance is `stopped`, with its volumes intact, and the owner runs `up --resume` (1.4, 1.8). Nothing starts without the owner |
| The laptop sleeps | Both containers freeze together. On waking, the idle timer compares clock times, so an idle timeout that passed during sleep fires at once. The heartbeat counts with a clock that doesn't advance while frozen, so waking isn't taken for a dead keeper. A token that expired meanwhile leaves the instance `locked`. **Tested** by hand (1.3; Docker Desktop, Docker 29.10.2, macOS on arm64, lid closed for 6 minutes 40 seconds on mains power, with two of macOS's own 45-second background wakes in between): both containers were still `running`, with no restart and the start times they had before, `list` said `running` and not `locked`, so the keeper kept its memory, and the agent's container still reached the broker. Docker Desktop's documentation doesn't describe sleep and wake, and a long sleep on battery wasn't tried |
| The owner's machine is off, cloud backend | The instance keeps running until its GitHub token expires (`docs/credentials.md`), then it is `locked` (GitHub) |

**The restart policy is `on-failure` for the keeper and none for the agent's
container.** A part that exits with success meant to stop, and stays stopped; that
is how an idle timeout ends an instance (below). `always` and `unless-stopped` would
start it again: `always` will "Always restart the container if it stops". **Docs**
([start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/)):
`on-failure` "doesn't restart the container if the daemon restarts". If the agent's
container crashes, it stays down, `list` shows `stopped`, and the owner resumes.

### Sessions

A session is a Claude Code process in the agent's container, and a conversation is the
file it writes. `src/session.ts` holds the scripts that open, run, end and save them, run
by the image's own static shell (`/opt/keelson/busybox`), since a project's image may hold
any shell.

- **One process writes to a conversation at a time.** **Tested** (1.4): when the owner's
  terminal closes, is killed or is ended, Docker leaves the process it started running in
  the instance, and nothing can open its terminal again. So a session is found by looking
  for Claude Code's processes, not by a record of who started one. `attach` ends what it
  finds and carries the conversation on; `run` refuses (plan D28, D29). Two commands
  started in the same instant could both find nothing: the owner is one person, and the
  cost is a conversation with mixed lines.
- **A run's time limit is a timer in the instance**, not in the keeper, which can't reach
  into the agent's container, nor in the CLI, whose machine may be off. In a headless run
  the agent has no shell to end the timer with. Hooks and plugins of the repository run
  there too, and could: they are the base branch's, or were changed in an attached
  session with the owner watching.
- **Conversations are copied out as data**, one object for each, named by its ID, with its
  files and their names inside. The agent can make any file there, so no name of its
  choosing becomes a key or a path on the owner's machine, no archive it could shape is
  unpacked, and links are left behind. A save adds to the last one and removes nothing
  the instance no longer has. More than 256 MB is refused with what to do, since it
  passes through the CLI's memory.
- **Only the checkout's own conversations are saved**, the ones `attach` can open. A
  session started by hand in another directory isn't, nor is Claude Code's own memory,
  which 4.2 collects for review.
- **A command that never came back saves nothing.** What was said after a closed terminal
  is in the instance until the next `attach`, `run` or `down` saves it. `down` finds it in
  a stopped instance too.

### What notices a dead keeper

Three things, none of which the agent can reach:

1. **The network.** With no keeper there is no broker and no proxy, so nothing
   outside the instance answers (3.4 tests this).
2. **A supervisor inside the instance.** The first process in the agent's container
   runs as root, which the agent's user can't signal. It expects a heartbeat from the
   keeper and stops the agent's processes when one is missed (3.7 tests this by
   killing the keeper during a task).
3. **The CLI.** Any command that finds an agent's container without a running keeper
   shows `unguarded` and stops it.

### Stopping without the backend's powers

The keeper can't stop a container, and an idle timeout (2.4) has to. So the keeper
asks the supervisor to exit. The supervisor is the container's first
process, and the container stops when it exits. The keeper writes the last log
lines and exits with success, so the backend doesn't restart it. Both are then `stopped`, with nothing running, and `down` or
`up --resume` deals with what is left. On a cloud host, the host shuts itself down
when both have exited (8.6).

Nothing is saved on this path: the files are kept in the stopped container, and `down`
saves them from there (**Saved work**). On a cloud host 8.6 has to save before the host
goes.

## What this changes

The plan's steps now say these.

- **1.2 Image build.** Keelson's keeper image is built too, and its digest is in
  `keelson.lock`.
- **1.3 CLI lifecycle.** `up` makes the group and starts the keeper first. The
  restart test kills the keeper, and shows it comes back `locked` and that the next
  owner command unlocks it. `list` shows the four statuses, and the CLI stops an
  `unguarded` instance.
- **1.5 Broker.** It runs in the keeper. Credentials arrive over `exec`'s input.
  A relay in the agent's container carries `gh`'s socket to it. Built in its first
  part (`src/broker.ts`); the sign-in that supplies a GitHub token is its second
  (`src/github-identity.ts`).
- **1.6 Event log writer.** It runs in the keeper and reaches the store as above, with
  its own directory only.
- **2.1 Test environment**, **2.2 Preview URL.** Services are parts of the group on
  a second internal network, with no route out. The preview URL comes in through
  the keeper.
- **2.4 Idle timeout.** The keeper asks the supervisor to exit, and both
  exit with success so nothing restarts them.
- **1.8 Saved work.** The group's third part, `copy`.
- **1.9 End-to-end test in CI.** It runs with the fake sign-in.
- **3.4 Egress.** The proxy runs in the keeper. A test shows the gateway address of
  each internal network reaches nothing on the host, from the agent's container and
  from a service.
- **3.6 Hardening.** The supervisor runs as root as the container's first process;
  the agent is an unprivileged user and can't signal it or replace the socket it
  relays. Neither container gets the
  Docker socket.
- **3.7 Prompt-free mode.** The heartbeat and the supervisor, with a test that a
  laptop waking doesn't trip it.
- **6.2 Budgets.** A budget across instances is counted from the state store.
- **7.4 Reproduce it.** The fingerprint's list.
- **9.2 Install and release.** The keeper image is published with each release.

## Still unverified

| What | Tested in |
|---|---|
| A port published on the keeper reaches the agent's container's preview port, on Linux and on Docker Desktop | 2.2 |
| The backend can start a Compose file's services on a second internal network as parts of the group | 2.1 |
| The heartbeat isn't tripped by a laptop waking | 3.7 |
| What Docker Desktop does to running containers across a long sleep on battery, where macOS goes into standby (a short one on mains power froze and thawed both: 1.3) | 3.7, with the heartbeat's test |
| The agent's user can't signal or replace the supervisor | 3.6 |
| Each internal network's gateway address reaches no host service, from the agent's container and from a service, on Linux and on Docker Desktop | 3.4 |
| One machine can host the group on AWS, and the interface needs no more calls | 1.11 |

None of these blocks Phase 1: each is the first test of the step that builds the
part. If a long sleep behaves differently from the short one tested, the keeper's design doesn't
change, because it already assumes it can lose its memory at any time.
