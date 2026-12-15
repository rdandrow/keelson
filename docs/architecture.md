# Architecture

How Keelson's parts fit together: the two interfaces everything else is written
against, where an owner's identity comes from, what `list` trusts, what makes two
instances identical, and the long-running process beside each instance. This is plan
step 0.6, written on 2026-12-14. Step numbers are the plan's
(`docs/plans/keelson-v1.md`).

**Nothing here has been run.** Docker isn't installed where this was written, so every
statement about Docker rests on its documentation and is marked **docs**. Step 1.3
builds the design and tests it, and 1.11 tests it on a cloud host. **Still
unverified** lists what those steps must show. Design choices are Keelson's own and
carry no label.

## Summary

| Question (plan 0.6) | Answer | Built in |
|---|---|---|
| What is the host process? | One **keeper** per instance: a second container beside the agent's, from Keelson's own image. Decided 2026-12-14 (plan D20) | 1.3 |
| How does it start? | `up` creates it before the agent's container and hands it the credentials | 1.3, 1.5 |
| How does it find its instance after a crash or restart? | It never loses it: it serves one instance, named in its own labels. What it loses is the credentials in its memory, and the broker refuses until the owner's CLI hands them back | 1.3, 1.5 |
| What notices that it died? | The instance's network (the keeper is its only route out), a supervisor inside the instance, and the next CLI command | 3.4, 3.7 |
| Where does the owner's identity come from? | The GitHub login that the owner's sign-in belongs to. Decided 2026-12-14 (plan D14) | 1.5 |
| What does `list` trust? | The backend's labels | 1.3 |
| What does "identical" mean? | The same fingerprint: a short list of digests and hashes | 7.4 |

## The parts

| Part | Lives | Lifetime | Holds |
|---|---|---|---|
| The CLI (`keelson`) | On the owner's machine | One command | Nothing between commands |
| The backend | Docker, later AWS | | The containers, networks and volumes of every instance, with labels |
| The agent's container | In the backend | The instance | The project's image: the checkout, Claude Code, the test environment's client side. No credentials |
| The keeper | In the backend, beside it | The instance | The broker, the egress proxy, the event log writer, the timers. Short-lived credentials, in memory only |
| The state store | A local directory, later a shared remote store | Outlives every instance | Event logs, memory, saved work, session history |
| The owner's credential store | On the owner's machine | Outlives every instance | The owner's sign-in (`docs/credentials.md`) |

The CLI is the only part with the backend's full powers. The keeper has none: it
can't create, stop or remove a container. A keeper that is taken over can misuse the
credentials it holds for one instance, and nothing else.

## The backend interface (seam 5)

Everything that creates or touches an instance goes through these seven calls. An
**instance** at this level is a group: the agent's container, its keeper, a private
network and their volumes, all carrying the same `keelson.instance` label. The Docker
backend makes the group from separate objects. The AWS backend may make it one
machine that runs both containers (1.11 decides).

| Call | Does |
|---|---|
| `create(spec)` | Makes the whole group, stopped. On any failure it removes what it made |
| `start(id)` | Starts the keeper, waits until it reports ready, then starts the agent's container |
| `stop(id)` | Stops the agent's container, then the keeper |
| `destroy(id)` | Removes the group and its volumes, and reports anything it couldn't remove |
| `exec(id, part, command, streams)` | Runs a command in one part (`agent` or `keeper`), with input and output as streams. Files are copied in and out this way, as data |
| `expose(id, port)` | Returns a URL for a port of the agent's container |
| `list(filter)` | Returns each group with its labels and each part's state |

The `spec` carries the image digests, the labels, `limits.cpu` and `limits.memory`,
and nothing from the host's file system: no bind mount into the agent's container,
and no fixed host port (plan §3).

The interface deliberately has no "run this image" call. Step 1.8 needs a throwaway
container to run Git on a copy of the agent's repo. That is an `exec` in a part of the
group made for it, and 1.8 adds the part.

## The state store interface (seam 6)

Everything that must outlive an instance goes through five calls on keys of the form
`<owner id>/<project>/<kind>/<name>`. The kinds are `events`, `memory`, `work` and
`sessions`.

| Call | Does |
|---|---|
| `put(key, stream)` | Writes an object whole |
| `append(key, bytes)` | Adds to the end of an object. Only event logs use it |
| `get(key)` | Reads an object as a stream |
| `list(prefix)` | Names the keys under a prefix |
| `delete(key)` | Removes one object |

A key starts with the owner's numeric ID, so the remote store can limit each member
to their own prefix (7.2), and a renamed login keeps its data.

**Who writes.** While an instance runs, its keeper appends the event log and writes
memory checkpoints and saved work. At `down` the CLI checks that the last of them
arrived before it destroys anything.

**How the keeper reaches the store.** For the local directory, the store's directory
for this owner and project is mounted into the keeper, never into the agent's
container. That is the one mount from the host, and it belongs to the local store's
implementation, not to core. For a remote store the keeper gets a URL and a
short-lived credential (7.2). **Unverified:** the mount works on Docker Desktop as it
does on Linux; 1.6 tests it with the first log line.

## Identity (D14)

The owner of an instance is a GitHub account. `keelson login` signs the owner in to
GitHub once per machine (`docs/credentials.md`). At `up`, the CLI asks GitHub who the
sign-in belongs to (`GET /user`) and records two values as labels on the group:

- **`owner`**, the login, such as `octocat`. It is what people see, and it is the
  event log's `owner` field (`docs/event-log.md`).
- **`owner_id`**, the account's numeric ID. Logins can be renamed and IDs can't, so
  every access check and every state store key uses the ID.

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
| `keelson.part` | `agent` or `keeper` |
| `keelson.owner`, `keelson.owner_id` | As above |
| `keelson.project` | The manifest's `project.name` |
| `keelson.created` | When `up` ran, in UTC |
| `keelson.version` | The Keelson version that made it |
| `keelson.fingerprint` | See **Identical instances** |

Labels never hold a secret: anyone who can list containers can read them.

A status comes from the parts' states:

| Agent's container | Keeper | `list` shows | The CLI then |
|---|---|---|---|
| Running | Running, holding credentials | `running` | |
| Running | Running, without credentials | `locked` | Hands them back, if the owner ran the command |
| Running | Stopped or missing | `unguarded` | Stops the agent's container at once |
| Stopped | Either | `stopped` | Offers `up --resume` or `down` |

An instance that has been torn down no longer exists in the backend. Its saved work
is in the state store, and `list --saved` reads it from there.

## Identical instances (7.4)

Two instances are identical when their **fingerprints** match. The fingerprint is a
hash over:

- the manifest, as resolved, and the base branch's commit
- `keelson.lock`: the project image's digest for this architecture, the Claude Code
  version, and each plugin's commit
- the keeper image's digest and the Keelson version
- the resolved policy, after layering (7.3)
- the managed settings file the instance starts with (3.2)

It leaves out what is meant to differ: the instance's ID, its owner, times,
credentials, memory, session history, and preview URLs. Step 7.4 builds the
comparison and prints which item differs. Whether the fingerprint also goes into the
event log is 7.4's choice, made through the `contract-change` skill.

## The keeper

The plan calls this the host process. It is everything that must keep running
between CLI commands, and there is **one per instance**.

**What it runs:** the credential broker (1.5), the egress proxy (3.4), the event log
writer (1.6), the idle timer (2.4), a headless run's time limit (1.4), approval
timeouts (3.5), memory checkpoints (4.2), and the spending limit (3.7).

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

The agent's container joins one network, made for the instance and marked internal.
The keeper joins that network and an ordinary one. **Docs:** on an internal network
containers "may communicate between each other, but not with any other network, as no
default route is configured and firewall rules are set up to drop all traffic to or
from other networks"
([docker network create](https://docs.docker.com/reference/cli/docker/network/create/)).

The same page adds: "Communication with the gateway IP address (and thus
appropriately configured host services) is possible". So an internal network alone
doesn't keep the agent from a service listening on the host. Step 3.4 must close that
and test it (`docs/threat-model.md`).

Inside the instance, the broker's endpoints are the keeper's name on that network
(`docs/credentials.md`). The keeper knows a request came from its instance because
nothing else is on the network.

### Starting, and handing over credentials

1. `up` signs in to GitHub with the owner's stored sign-in and learns the owner.
2. `create` makes the group. `start` starts the keeper.
3. The CLI sends the keeper its credentials over `exec`'s input stream. They are
   never in an environment variable, a label, an image or a file: `docker inspect`
   shows the first three to anyone with access to Docker.
4. The keeper reports ready, and the agent's container starts.

### After a crash, a restart or a sleep

The keeper keeps the credentials in memory only, so every restart of it ends in the
`locked` state: the instance is intact, the broker refuses every request, and the
refusals are logged. The next CLI command the owner runs (`attach`, `run`, `list`,
`approvals`) hands the credentials back. Nothing else needs recovering, because the
keeper's other state is in the store or on its volume:

| Event | What happens |
|---|---|
| The keeper crashes | The backend restarts it (**docs:** a restart policy; see below). It comes back `locked` |
| Docker restarts | **Docs:** "By default, when the Docker daemon terminates, it shuts down running containers" ([live restore](https://docs.docker.com/engine/daemon/live-restore/)). With the `unless-stopped` policy both containers start again, unless they had been stopped on purpose. The keeper is `locked`, and the agent's session resumes from its history (1.4) |
| The laptop sleeps | Both containers freeze together. On waking, timers compare clock times, so an idle timeout that passed during sleep fires at once. A token that expired meanwhile leaves the instance `locked`. **Unverified:** Docker Desktop's documentation doesn't describe sleep and wake |
| The owner's machine is off, cloud backend | The instance keeps running until its GitHub token expires (`docs/credentials.md`), then it is `locked` for GitHub only |

**Docs** on restart policies
([start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/)):
`unless-stopped` is "Similar to `always`, except that when the container is stopped
(manually or otherwise), it isn't restarted even after Docker daemon restarts", and
`on-failure` "doesn't restart the container if the daemon restarts".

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
asks the supervisor to save work and exit. The supervisor is the container's first
process, and the container stops when it exits. The keeper writes the last log
lines and exits too. Both are then `stopped`, with nothing running, and `down` or
`up --resume` deals with what is left. On a cloud host, the host shuts itself down
when both have exited (8.6).

Saved work on this path comes out of the instance as a bundle the supervisor makes.
It is the agent's data, read as data and never run (plan §3, 1.8).

## What this changes

The plan's steps now say these.

- **1.2 Image build.** Keelson's keeper image is built too, and its digest is in
  `keelson.lock`.
- **1.3 CLI lifecycle.** `up` makes the group and starts the keeper first. The
  restart test kills the keeper, and shows it comes back `locked` and that the next
  owner command unlocks it. `list` shows the four statuses, and the CLI stops an
  `unguarded` instance.
- **1.5 Broker.** It runs in the keeper. Credentials arrive over `exec`'s input.
- **1.6 Event log writer.** It runs in the keeper and reaches the store as above.
- **2.4 Idle timeout.** The keeper asks the supervisor to save and exit.
- **3.4 Egress.** The proxy runs in the keeper. A test shows the gateway address of
  the internal network reaches nothing on the host.
- **3.6 Hardening.** The supervisor runs as root as the container's first process;
  the agent is an unprivileged user and can't signal it. Neither container gets the
  Docker socket.
- **3.7 Prompt-free mode.** The heartbeat and the supervisor.
- **6.2 Budgets.** A budget across instances is counted from the state store.
- **7.4 Reproduce it.** The fingerprint's list.
- **9.2 Install and release.** The keeper image is published with each release.

## Still unverified

| What | Tested in |
|---|---|
| Labels and their filter survive a Docker restart, and `list` is right afterwards | 1.3 |
| Both containers come back after a Docker restart with `unless-stopped`, in an order that leaves the agent without a route until the keeper is ready | 1.3 |
| What Docker Desktop does to running containers across sleep and wake | 1.3 |
| The local store's directory mounts into the keeper on Docker Desktop | 1.6 |
| Credentials sent over `exec`'s input appear in no log, label or `inspect` output | 1.5 |
| The agent's user can't signal or replace the supervisor | 3.6 |
| The internal network's gateway address reaches no host service, on Linux and on Docker Desktop | 3.4 |
| One machine can host the group on AWS, and the interface needs no eighth call | 1.11 |

None of these blocks Phase 1: each is the first test of the step that builds the
part. If the restart or sleep behavior differs from the docs, the keeper's design
doesn't change, because it already assumes it can lose its memory at any time.
