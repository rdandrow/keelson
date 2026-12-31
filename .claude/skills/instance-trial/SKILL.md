---
name: instance-trial
description: Try a change to how Keelson behaves in a real instance on Docker - bring one up from the sample project, exercise the change, record what it did, take it down and show nothing is left. Use before a PR that changes src/lifecycle.ts, src/docker-backend.ts, src/keeper.ts, src/refresh.ts, docker/, or anything an instance runs; when CLAUDE.md's "Trial a behavior change" step applies; and when a plan step says "a test shows" something about an instance.
---

`CLAUDE.md` (**Before opening a PR**, step 3) asks for a trial of every behavior change
against a real instance. A stand-in for Docker shows what Keelson asked for, not what
Docker did. Use this with `kit-dev:work-step`; for a change to an image, `image-change`
comes first.

## 1. Bring one up

Docker must be running. Work on a copy of the sample: `up --source` takes what is
committed, and the copy needs to be a repository of its own.

```sh
cp -R examples/sample <scratch>/trial && cd <scratch>/trial
# In keelson.yaml, change project.name to one of your own (trial-<topic>).
git init -q -b main && git add -A && git commit -qm trial
npm --prefix <keelson> run -s keelson -- build "$PWD/keelson.yaml" --source "$PWD" --platform linux/arm64
node <keelson>/scripts/dev-keelson.ts up keelson.yaml --source .
```

- `scripts/dev-keelson.ts` is the command with a stand-in for the owner's GitHub sign-in.
  The released command signs in through a real GitHub App (`github.app_client_id`), which
  a trial of the sign-in itself needs; any other trial uses the stand-in.
- **One session at a time on a Docker engine.** Another session's instances or Docker
  tests remove this one's images and containers, and the failures look like the change's.
- **It hands the instance your real model key, if your shell has one**
  (`KEELSON_MODEL_KEY_COMMAND` or `ANTHROPIC_API_KEY`), and a session then talks to the
  model and is billed. A trial that isn't about the real model runs with both unset
  (`env -u ANTHROPIC_API_KEY -u KEELSON_MODEL_KEY_COMMAND node ...`) and the stand-in
  below. One that is needs the owner's go-ahead first, with what it will cost.
- Build again after changing anything under `docker/`, `src/image.ts` or
  `src/keeper.ts`: the keeper runs the copy of `src/` in its image, and the lock file
  names that image. An `up` with an old one tries the old code.
- To try the thin image `up` builds, commit something after the build. To see setup run
  again, change a file in `image.setup_inputs`.

## 2. Exercise it

- **Look from inside, as the part it matters to**: `docker exec keelson-<id>-agent sh -c
  '...'`, or `-keeper`. What the agent must not reach is tried from the agent's
  container; that the keeper can reach it is shown too, or a broken network passes.
- **Try the refusal and the accepted case**, one right after the other.
- **Crash the keeper from inside**: `docker exec keelson-<id>-keeper sh -c 'kill -9 $(cat
  /proc/1/task/1/children)'`. Docker takes `docker kill` and `docker stop` for a
  deliberate stop and doesn't restart it, which is the way to get an `unguarded` one.
- **`attach` needs a terminal**, which a test and a tool call don't have. Run it under
  Python's `pty.fork()` (and don't call the script `pty.py`), or ask the owner to type
  `! node scripts/dev-keelson.ts attach <id>`.
- **A session needs a model, and `src/model-stub.test-helper.ts` stands in for one.** A
  session's requests go to the keeper's broker, by the image's managed settings, and the
  broker sends them on to the manifest's `agent.model.endpoint`. So the stand-in runs in
  the keeper's container, where only the broker reaches it: set `agent.model.endpoint` to
  `http://127.0.0.1:9100` in the trial's manifest before the build, copy the stand-in into
  the keeper, and start it with `docker exec -d <keeper> node /tmp/stub.ts 9100 <key>`.
  With a key named it answers only a request that carries that key and nothing else, so
  hand the instance the same one (`ANTHROPIC_API_KEY=<key>` on the `up`). `withModel` in
  `src/docker.test-helper.ts` does this, and `withGitHub` beside it starts a stand-in for
  GitHub that lists what reached it. A keeper that restarted has lost both. Then
  `keelson run <id> 'CALL Write {"file_path":"/workspace/x","content":"y"}'` tries one tool
  call, `LOOP` never stops, `SLOW` never answers, and `REMEMBER <word>` shows whether a
  later session has the earlier one's history.
- **Tell a refusal from another error.** A tool call can fail for a reason that has nothing
  to do with permission ("File has not been read yet"). Read `permission_denials`, which
  `run` prints as "refused".
- **What the broker passes on and refuses** is tried from the agent's container, as its
  tools would: `git ls-remote origin` and of another repository, a request on
  `/run/keelson/gh.sock` with `Host: api.github.com` (`gh api` where the image has `gh`),
  and `curl` or `node -e 'fetch(...)'` on `http://keeper:8080/...`. A stand-in shows what
  arrived and with which credential; that GitHub itself accepts it needs GitHub, so try
  a public repository as well. Then look for the credentials where the agent could read
  them, with the words given on the search's input and not as its arguments, which the
  search would find.
- **Read the instance's log**, in `$XDG_STATE_HOME/keelson/1/<project>/events/<id>/log.jsonl`:
  it has a line for each thing the trial did, and none holds a secret the trial planted.
  Claude Code's reports arrive up to a second late, or when its session ends. To see an
  instance whose log can't be written, put a line that isn't an event at its end.
- **Saved work:** `down` without `--discard`, then `list --saved` and `up --resume <id>
  keelson.yaml --source .`. Compare what `git status`, the branches, the stashes and the files' hashes
  say before and after. Try it on an instance killed with `docker kill` too, and end with
  `down --discard` for the old name as well as the new.
- **After a terminal goes away, look for what it left**: list the `claude` processes by
  `/proc/*/exe` in the agent's container. Docker doesn't end them.
- **Trials save conversations and logs in your own state directory.** Set `XDG_STATE_HOME` to a
  scratch directory for every command, or delete `~/.local/state/keelson/1/trial-*` after.
- **Interrupt it as a terminal does**: the signal goes to the whole process group
  (`kill -INT -<pgid>`), so Docker's own command gets it too.
- **A restart of Docker** stops everything on the machine, other projects' containers and
  builds included. Ask the owner first, look at `docker ps` and ask about builds (they
  don't show there), then:
  `KEELSON_RESTART_DOCKER="docker desktop restart" node --test --test-name-pattern="after Docker restarts" src/lifecycle.docker.test.ts`
- **Sleep and wake** is the owner's to do: bring an instance up, sleep the laptop for a
  few minutes, wake it, and record the states of both containers, their restart counts
  and start times (`docker inspect`) before running `list`, which changes what it
  finds. `pmset -g log` shows when a Mac slept and woke, and whether it did.

What you find goes in `src/lifecycle.docker.test.ts` as a test when a test can do it.
That file changes the sample's name and gives it a registry name of its own, so its
cleanup and `build.docker.test.ts`'s don't remove each other's images.

## 3. Record what it did

In the PR's test plan: the command, what was printed or found, and the Docker version
and platform. In `docs/architecture.md`, a statement that rested on docs becomes
**tested**, and its row leaves **Still unverified**. If Docker did something else than
the page says, the page changes, and so does each plan step that relied on it.

## 4. Take it down, and look for what is left

```sh
node <keelson>/scripts/dev-keelson.ts down --discard <id>
for what in "container ls -a" "network ls" "image ls" "volume ls"; do docker $what --filter label=keelson.instance; done
```

All four lists must be empty (run the loop through `bash`: `zsh` passes `$what` as one
word). A step that adds a kind of object to an instance adds it to `KINDS` in
`src/docker-backend.ts`, to `leftovers()` in the Docker test, and to that loop. Then
remove the trial's own images: `docker image ls 'keelson-local/trial-*'`, and the
keeper's tag that its build added.

Add to this skill what later steps give an instance to check: services (2.3), the cloud sweep (8.6).
