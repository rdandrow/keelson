# Credentials

For each credential an instance needs: how it is issued, what it is limited to,
where it is kept, and how it ends. This is plan step 0.7, written on 2026-12-14.
The rule it serves is `CLAUDE.md`'s rule 4: the agent never holds a secret, and a
broker outside the instance adds credentials to the requests the policy allows (plan
D13, D17). The broker runs in the instance's keeper (`docs/architecture.md`). Step
numbers are the plan's (`docs/plans/keelson-v1.md`).

## How to read the evidence

- **Tested**: run on 2026-12-14 on macOS against a throwaway local broker, with
  GitHub CLI 2.105.0, Git 2.56.1 and Claude Code 2.1.332. **How the trials were run**
  describes them. No real credential was used: the broker forwarded without one to a
  public repository, or answered itself.
- **Docs**: the provider's documentation, with the page linked. Read on 2026-12-14.
- **Unverified**: not confirmed. Each names the step that tests it.

## Summary

| Credential | Issued as | Limited to | Kept | Ends |
|---|---|---|---|---|
| GitHub | A GitHub App user access token, from a device-code sign-in at each `up`. Decided 2026-12-14 (plan D13) | The project's one repository, and the app's permissions | In the keeper's memory | Expires after eight hours. The keeper forgets it at `down` |
| That sign-in's refresh token | Issued with the token above, one per instance | Renewing that instance's token | In the owner's credential store, on their machine | Deleted at `down`. Expires after six months |
| Model | An API key the owner creates (plan D18) | Its workspace, and that workspace's spend limit | In the keeper's memory. Keelson never stores it | The keeper forgets it at `down`. Only the owner can revoke it |
| Registry | The host's own registry sign-in | Whatever the owner gave it | With the container tool on the host. Keelson never reads it | Outside Keelson |

What the agent's container holds: a placeholder where each tool insists on a
credential, and nothing else. Step 1.5's test reads everything the agent can read
and finds no secret.

## 1. GitHub

### The credential

A GitHub App's **user access token**, obtained by the device flow. At each `up` the
owner opens GitHub's page and approves a code. There is one sign-in per instance,
not one per machine, and the next section says why.

**Docs:**

- No secret ships with Keelson. "The `client_secret` is not needed for the device
  flow" ([device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)).
  The app's client ID is public. The app must have the device flow turned on.
- The token is short-lived. "The user access token expires after eight hours, and the
  refresh token expires after six months"
  ([refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
- It can be limited to one repository when it is issued. The request that
  exchanges the device code accepts `repository_id`, "The ID of a single repository that the user access token
  can access"
  ([generating a user access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)).
  The same description goes on: "If the GitHub App or user cannot access the
  repository, this will be ignored." A wrong ID, or an app not installed on the
  repository, gives a token with **no** repository limit and no error. So `up`
  checks the limit after signing in (see **Its life**).
- It works for Git over HTTPS. "If you want your app to use an installation or user
  access token to authenticate for HTTP-based Git access, you should request the
  "Contents" repository permission"
  ([choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)).
- It acts as the owner, and can do no more than the owner and the app both can: "A
  GitHub App user access token only has permissions that both the user and the app
  have" (same page).

**The app's permissions**, all on the repository
([permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)):

| Permission | Level | For |
|---|---|---|
| Contents | Read and write | Cloning, and pushing the work branch |
| Pull requests | Read and write | Opening a PR, reading reviews |
| Issues | Read | Reading issues. Write is added with step 5.3 |
| Actions | Read | Workflow runs and their logs |
| Checks | Read | Check results on a commit |
| Workflows | **Not requested** | See below |

Leaving out **Workflows** makes GitHub itself refuse a push that changes a file
under `.github/workflows`: "If your app specifically needs to access or edit Actions
files in the `.github/workflows` directory, request the "Workflows" repository
permission" (same page). That is a second check on the protected paths of step 3.8,
enforced by the provider. **Unverified:** the refusal itself; 3.8 tests it.

**Why not the alternatives.** An installation token (one hour, also limited to one
repository) is made from the app's private key, a long-lived secret that would sit on
every owner's machine. A fine-grained personal token is made by hand, can't be created
or revoked through the API, and can't read check results: the docs list "Using
fine-grained personal access token to call the Checks API" among its gaps
([personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).
The token `gh` already holds on the host is usually far broader than one repository.

### One sign-in per instance

A single stored sign-in can't serve two instances. **Docs:** "Once you use a refresh
token, that refresh token and the old user access token will no longer work"
([refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
A second `up` that refreshed a shared sign-in would cut off the first instance. The
same page's refresh request also has no `repository_id`, so a shared sign-in couldn't
be limited to one project either. It does work without a secret: `client_secret` is
"Required unless the user access token was generated using the device flow".

So each `up` signs in for itself (decided 2026-12-14). What that buys: each
instance's token is its own, limited to its project's repository, and unaffected by
any other instance. That is what `CLAUDE.md`'s rule 4 asks for. What it costs: the
owner approves a code in a browser at every `up`.

### Its life

1. **`up`**: the device flow, with `repository_id` set to the project's repository.
   The CLI then checks that the token reaches the project's repository and no other,
   since GitHub drops the limit silently when it can't apply it (above). If the
   check fails or can't be made, `up` stops and removes what it made (`CLAUDE.md`'s
   rule 2). The check lists what the token reaches (`GET /user/installations`, then each
   installation's repositories, every page, counted against the total GitHub gives)
   and passes only when the list is the project's repository alone
   (`src/github.ts`, `src/github-identity.ts`). **Unverified:** that the list follows
   the token's limit. The docs describe it as what the user can reach and don't
   mention the limit; if it doesn't follow it, the check refuses every token of an
   app installed on two repositories, which the trial against a real app shows. The
   repository's number comes from GitHub, asked without a token, or for a private
   repository from the manifest's `github.repository_id`, which is then checked to be
   `project.repo`'s with the new token. The CLI calls `GET /user` with the new token to learn the owner
   (`docs/architecture.md`), hands the access token to the keeper, and keeps both
   tokens in the owner's credential store under the instance's ID (the keychain, or
   a file only the owner can read: plan D36). It is never a file inside a repo.
2. **While the instance runs**: an owner command that finds the token close to
   expiring refreshes it, stores the new refresh token in place of the old one,
   runs the same check on the new access token, and hands it to the keeper only if
   it passes. "Close" is what the command needs: a minute for most, an hour for a
   terminal session, and a run's own `limits.run.max_time` (seven hours at most),
   since nothing renews a token while a session runs. A renewed token that reaches
   more than the project's repository is never used, and its value is kept nowhere: the instance stays `locked` (GitHub) until the owner signs in again
   for it, with a new device code. Two commands must not refresh one instance
   at once, since the loser's refresh token is already dead; the CLI takes a lock per
   instance. A headless run longer than eight hours with nobody running a command
   loses GitHub access when the token expires. The broker refuses, the refusal is
   logged, and the rest of the instance keeps working.
3. **`down`, and every other way an instance ends**: the keeper exits, and the CLI
   deletes the instance's refresh token. That includes a failed `up`, a sweep (8.6),
   and an instance removed behind Keelson's back: `down --discard` on its name deletes
   the token (1.3). They are also found without being told: each kept sign-in says
   which Docker engine its instance is on (the engine's own ID), and every command
   that lists instances deletes the ones whose instance is gone from the engine in
   use. One kept since the instances were listed is left, and a store that fails
   stops no command.
   The access token stays valid at GitHub until its eight hours are up (see
   **Residual risks**).

**Limits on signing in. Docs:**

- GitHub's page on OAuth apps says "When a user submits the verification code on
  the browser, there is a rate limit of 50 submissions in an hour per application"
  ([device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#rate-limits-for-the-device-flow)).
  The GitHub App page on the device flow has no such sentence. **Unverified:**
  whether it applies to a GitHub App. If it does, everyone using one app shares it,
  so one app serves about fifty `up`s an hour, which is one more reason for a team
  to register its own app.
- For OAuth apps, "There is a limit of ten tokens that are issued per
  user/application/scope combination", past which GitHub revokes one, and "a rate
  limit of ten tokens created per hour"
  ([token expiration](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation)).
  The page's heading names OAuth apps. **Unverified:** whether it applies to a
  GitHub App's user tokens. If it does, an owner's eleventh running instance ends
  the token of one of the first ten, and that instance loses GitHub until its owner
  signs in for it again. Step 1.5 tests it.

**A second machine** has no refresh token for an instance started elsewhere. The
owner signs in again there for that instance, which gives that machine its own
token for the same repository.

The broker's table still refuses any request for another repository. The token's own
limit is a second check behind it, and the CLI checks it after every renewal (above).
**Unverified:** that a renewed token keeps the limit, since the refresh request has
no `repository_id`. A keeper that restarts is unlocked with a renewed token, so this
matters from an instance's first minutes, not only after eight hours. If it doesn't
keep it, every renewal becomes a new sign-in: the owner approves a code after each
keeper restart and every eight hours. Install the app on chosen repositories only
either way.

### What the broker offers

The broker's GitHub endpoint is a table of named actions, not a tunnel. A request
that matches no row is refused and logged. Every row is limited to the project's
repository, whatever the request says.

| Action | Request | Default policy |
|---|---|---|
| `github.clone` | Git fetch over HTTPS (`info/refs`, `git-upload-pack`) | Allow |
| `github.push` | Git push of the instance's own branch, through the quarantine repo (3.8) | Allow |
| `github.pr.read` | `GET` on pull requests, their reviews and comments | Allow |
| `github.pr.open` | `POST /repos/{owner}/{repo}/pulls` | Ask |
| `github.issue.read` | `GET` on issues and their comments | Allow |
| `github.ci.read` | `GET` on Actions runs, jobs and logs, and on check runs | Allow |
| `github.issue.file` | `POST /repos/{owner}/{repo}/issues` | Ask (5.3, after V1) |
| Anything else, merging included | | Refuse |

Step 3.1 writes these names into the policy file's schema, and 3.3 builds the table.

A `GET` or `HEAD` that has a body is refused, and none is sent on with one: sent on, the
body would be read by GitHub as a second request, which the broker never saw.

**What step 1.5 built of it** (`src/broker.ts`). Until 3.3 the broker knows three kinds
of GitHub request, all for the project's repository and no other, whatever the request
names: a Git fetch (`info/refs` and `git-upload-pack`), and a `GET` or `HEAD` on
`/repos/<owner>/<repo>` and below. That is wider than the rows above (it reads any part
of the repository the token can), and narrower in that nothing is written: a push, a
`POST` and `/graphql` are refused. A refusal isn't logged yet, and there is no policy to
ask. With no GitHub token (the stand-in sign-in gives none) a request for the project's
repository goes on with no credential, which serves a public one.

**Tested against GitHub (1.5):** the `Link` header of a list names its other pages as
`https://api.github.com/repositories/<number>/...`, which the broker refuses, since a
number doesn't say whose repository it is. So the broker rewrites those addresses in the
answer to the project's own `/repos/<owner>/<repo>/...`, and `gh api --paginate` and a long
`gh run list` follow them.
Responses are untrusted content like any other the agent reads: an issue's text can
carry instructions (`docs/threat-model.md`).

### How the agent calls them

**Tested: `gh` works through a broker on a Unix socket.** With `http_unix_socket` set
in its config, `gh` 2.105.0 sent every request to the socket as plain HTTP, with
`Host: api.github.com` and its token in `Authorization`. The broker dropped that
header and forwarded the request, and `gh api repos/<owner>/<repo>`, `gh run list` and
a check-runs query returned real results. So the instance's `gh` can hold a
placeholder token, and the broker supplies the real one.

Three things the trial showed that the design has to respect:

- **`gh pr` and `gh issue` use GraphQL.** `gh pr list` and `gh issue view` each sent
  `POST /graphql`. A GraphQL request names its action in its body, in a query
  language, so the route table above can't read it. **In V1 the broker refuses
  `/graphql`.** The agent uses `gh api` with REST paths, `gh run`, and two small
  Keelson commands for what `gh` only does through GraphQL: opening a PR and reading
  one. Step 3.3 builds the read command, and 3.8 the one that opens a PR. Step 3.3 may add a reader for GraphQL queries if the event log shows the
  refusals cost much.
- **`gh` wants a token to be set**, even one the broker ignores. The trial set a
  placeholder. Not tried: `gh` with none.
- **A socket's path is limited to about 100 characters.** A longer one failed with
  "invalid argument". The socket lives at a short, fixed path in the agent's
  container, where a relay passes it on to the keeper's address. The supervisor
  runs the relay once 3.6 adds it (`docs/architecture.md`, **Network**).

**Tested in an instance (1.5).** The socket is `/run/keelson/gh.sock`, and the relay
(`docker/relay.c`) is the agent's container's first process. A request sent to the
socket with `Host: api.github.com` reached the keeper's broker and, for the project's
repository, went on with the owner's token as `Authorization: Bearer`; one for another
repository, a `POST` and `/graphql` were refused there. The instance's `gh` is pointed
at the socket by a settings directory in the image (`GH_CONFIG_DIR`), holds the
placeholder as `GH_TOKEN`, and is told the repository in `GH_REPO`: Git shows `origin`
with the broker's address in place of GitHub's, which `gh` doesn't take for a GitHub
repository.

**Tested: a custom host is not a route.** With `GH_HOST` set to the broker's address,
`gh` asked for `https://<host>/api/v3/...` and failed against a plain HTTP listener.
**Docs:** `gh`'s source builds `https://` for every host except the literal
`github.localhost`
([host.go](https://github.com/cli/cli/blob/trunk/internal/ghinstance/host.go)).

**Tested: Git works through a broker on a TCP port.** With
`url.<broker>.insteadOf` set to `https://github.com/`, `git ls-remote` of a public
repository went to the broker as `GET /<owner>/<repo>/info/refs` and
`POST .../git-upload-pack`, and returned the real head commit. **Docs:** "Any URL
that starts with this value will be rewritten to start, instead, with <base>"
([git-config](https://git-scm.com/docs/git-config)). Git has no setting for a Unix
socket in its documentation, so Git uses the keeper's TCP address and `gh` uses a
socket. Not tried: a push, which goes to the quarantine repo and not to this endpoint
(3.8).

**Tested in an instance (1.5).** The rewrite is set in the agent's container's
environment (`GIT_CONFIG_COUNT` and the two variables it counts), so it holds for every
user and needs no file. `git ls-remote` of the project's repository went to
`http://keeper:8080/github/<owner>/<repo>/info/refs` as plain HTTP, and the broker sent
it on with the owner's token as the password of `x-access-token`. Another repository,
and a push, got a 403 from the broker.

**Docs: the GitHub MCP server is not offered in V1.** It takes a personal token in
its environment and "HTTPS is required and enforced: non-HTTPS hosts are refused ...
(the only exception is a loopback host such as `http://localhost`)"
([github-mcp-server](https://github.com/github/github-mcp-server)). It could reach
the broker only through a relay on the instance's loopback address, and its tools go
well past the table above. The hosted server is a different host entirely, with its
own sign-in. So the manifest's `github` entry under `agent.mcp` means Keelson's own
small set of tools, backed by the table. **Unverified:** whether the upstream server
would work through a loopback relay; nothing in V1 depends on it.

**The project's repository** is an `https://github.com/<owner>/<repo>` URL in V1.
Step 1.5 narrows the manifest's `project.repo` to that form, through the
`contract-change` skill. Other hosts and SSH URLs have no broker endpoint.

## 2. The model

### The credential

An Anthropic API key (plan D18). The provider doesn't let a program make one:
"You create API keys in the Claude Console. The Admin API can only read, rename, and
change the status of existing keys"
([Admin API](https://platform.claude.com/docs/en/manage-claude/admin-api)). So Keelson
can't issue a key per instance. The owner creates one, and the broker is what keeps
it out of the instance.

**Recommended setup, docs:** a workspace made for Keelson, with its own key and a
monthly limit. "A key scoped to a workspace can only access resources within that
workspace", and "Spend limits: Cap monthly spending for a workspace"
([workspaces](https://platform.claude.com/docs/en/manage-claude/workspaces)). That
limit is the provider's, and it holds even if Keelson's own spending limit (3.7)
fails.

**Keelson never stores the key.** The owner names a command that prints it, or an
environment variable that holds it, and the CLI reads it at `up` and whenever it
unlocks a keeper, and at no other time: a command that fails (a locked password manager)
stops neither `down` nor `list`, which shows an instance it can't unlock as locked. The key
isn't part of the sign-in that is kept for the instance. It belongs to the owner's own configuration, not the manifest, and
is read from the environment of the command (plan D34, `src/model-key.ts`):

- `KEELSON_MODEL_KEY_COMMAND`: a command, run by `sh`, that prints the key. A password
  manager's command line, or the operating system's keychain tool. It comes first, and
  when it fails nothing else is tried.
- `ANTHROPIC_API_KEY`: the key itself, read when no command is named.

Where the key is sent is the manifest's `agent.model.endpoint`: the provider's own API,
or a gateway's address. The address is the project's choice and the key is the owner's,
so `up` names an address that isn't the provider's own before the keeper is handed the
key, and the manifest takes one only over `https://`, to the host that is written in it. Asking the owner to agree to it,
or keeping the addresses an owner accepts in their own settings, is open (part 2).

### How Claude Code reaches the broker

**Tested.** With `ANTHROPIC_BASE_URL` set to a plain HTTP address with a path prefix,
and `ANTHROPIC_API_KEY` set to a placeholder, Claude Code 2.1.332 sent
`POST <base>/v1/messages?beta=true` with the placeholder in `x-api-key`. The broker
replaces that header. Plain HTTP was accepted for a loopback address. **Tested in an
instance (1.4):** an attached session ignored both variables in its environment and took
them from a settings file's `env` (`docs/runtime-claude-code.md`, section 6).

**Tested in an instance (1.5).** The image's managed settings set `ANTHROPIC_BASE_URL` to
`http://keeper:8080/model` and `ANTHROPIC_AUTH_TOKEN` to the placeholder. Claude Code
accepted plain HTTP to the keeper's name, in a headless run and in a terminal session,
so no relay on the loopback address is needed. A token and not an API key, because a
terminal session asks before it uses a key it finds. The request arrived as
`POST /model/v1/messages?beta=true` with the placeholder in `Authorization: Bearer`; the
broker takes that header and `x-api-key` off and puts the owner's key in `x-api-key`. A
shell that sets another `ANTHROPIC_BASE_URL` changes nothing: the managed settings win.

**Tested, and the reason the instance must hold no sign-in.** With no API key set,
the same command sent the machine's Claude subscription sign-in, as
`Authorization: Bearer`, to the address in `ANTHROPIC_BASE_URL`. Claude Code sends
whatever credential it has to wherever that variable points. In an instance there is
no sign-in to send: the image contains none, and 1.5's test checks that a request
from the instance carries the placeholder and nothing else.

**Tested.** A `401` from the broker was retried: eleven requests in about three
minutes before a headless run gave up with "Failed to authenticate". A refusal that
should stop the agent quickly needs a different answer than `401`. Step 3.3 picks it
and tests how long Claude Code takes to stop.

**Docs** ([gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol)):
the paths are "`/v1/messages`, `/v1/messages/count_tokens` (optional)", with the
`anthropic-beta` and `anthropic-version` headers passed on. A gateway may reject the
`HEAD /api/hello` probe. The broker forwards those two paths and nothing else (built in
1.5; 3.3 adds the answer to a refusal that stops Claude Code quickly, and logs it).

### Usage

**Docs.** Each response carries `usage` with `input_tokens`, `output_tokens`,
`cache_creation_input_tokens` and `cache_read_input_tokens`, and "Total input tokens
in a request is the summation of `input_tokens`, `cache_creation_input_tokens`, and
`cache_read_input_tokens`"
([messages](https://platform.claude.com/docs/en/api/messages/create)). In a stream,
`message_start` carries the first figures and `message_delta` the rest, and "The
token counts shown in the `usage` field of the `message_delta` event are
*cumulative*" ([streaming](https://platform.claude.com/docs/en/build-with-claude/streaming)).
A `message_delta` may carry only `output_tokens`. So the broker starts from
`message_start`'s figures, replaces each field the last `message_delta` reports, and
doesn't add events up. Step 3.7 tests a stream whose last event has output tokens
only: reading that event alone would count none of the input. These map onto the event log's `usage` fields with `source: "broker"`
(`docs/event-log.md`). Step 3.7 builds it.

## 3. The registry

The instance never needs a registry credential. Images are pulled by the backend, on
the host, before the instance exists.

| Where | How | Evidence |
|---|---|---|
| A laptop | The container tool's own sign-in (`docker login`). Keelson asks the backend to pull and never reads the credential | Design |
| CI | For GitHub's registry, the workflow's `GITHUB_TOKEN`. For Amazon's, a role assumed through OIDC: "You won't need to duplicate your cloud credentials as long-lived GitHub secrets" ([OpenID Connect](https://docs.github.com/en/actions/concepts/security/openid-connect)) | Docs |
| A cloud host | Amazon's registry, through the host's role. A token "is valid for 12 hours", and a pull-only policy exists ([registry authentication](https://docs.aws.amazon.com/AmazonECR/latest/userguide/registry_auth.html)) | Docs |

**Docs: GitHub's registry accepts only the oldest kind of token outside CI.** "GitHub
Packages only supports authentication using a personal access token (classic)"
([container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)).
Neither the app token above nor a fine-grained token can pull from it. On a laptop
that is the owner's own `docker login` and stays outside Keelson. A cloud host would
have to store such a token, so the AWS backend uses Amazon's registry (8.2).

**Tested (2026-12-15, step 1.2):** `keelson build --push` pushed a project's image and
its keeper's to a registry run on the loopback address, with `docker push` and no
credential of Keelson's, and both were then pulled by the digests in `keelson.lock`.
The keeper's image is pushed beside the project's, as `<image.registry>/keeper`.
**Unverified:** that a hosted registry accepts that second name without being set up
for it (Amazon's needs each repository created first); 7.2 tests it.

**The build clones the project's repository with no credential when it can.** When the
repository can't be read without one, `keelson build` signs the builder in by device code
(plan D39), limited to that repository like any sign-in, and gives the token to the
clone as a build secret (`GIT_AUTH_TOKEN.github.com`), which no layer, argument or
label of the image holds. The token is kept nowhere. `up` gives the instance's own
sign-in to the fetch of the base branch the same way, and to Git when it reads the
rules, in variables of the command and in no argument (`src/git-auth.ts`). Git runs
for Keelson with none of the user's or the machine's Git settings, and no program to
ask (no credential helper, no rewritten address, no `GIT_ASKPASS`), so a repository
Git can read is one the build's clone can, and a private one is read with Keelson's
sign-in or not at all. A proxy set in Git's settings is therefore not used: set it in
the environment (`HTTPS_PROXY`). A `~/.netrc` is still read by Git's HTTP library.
**Unverified** until the trial against a private repository: that the builder's clone
takes a user access token this way. `keelson build --source` still builds from a
checkout with no sign-in.

## What this changes

The plan's steps now say these.

- **1.2 Image build.** Pushing and pulling use the host's registry sign-in. Keelson
  takes no registry credential.
- **1.3 CLI lifecycle.** `up` includes a sign-in, behind one function that tests
  replace with a fake (`docs/architecture.md`). From 1.5 a real `up` can't run
  unattended, and a test covers an `up` whose sign-in is abandoned.
- **1.5 Broker.** The sign-in at `up`, the owner's credential store, and the lock
  around a refresh; the model key
  from a command or variable; the broker limited to the project's repository; the
  instance's placeholders, and the socket relay for `gh`. Tests: a token whose
  repository limit didn't apply stops `up`, and a renewed one is refused; no secret readable in the instance; a request from the
  instance carries only the placeholder; plain HTTP to the keeper works, or the
  relay is used. It narrows `project.repo`.
- **3.1 Policy file.** The action names in the table are the policy's vocabulary for
  GitHub.
- **3.3 Enforcement.** The GitHub route table, `/graphql` refused, the two model
  paths, and an answer to a refused model request that stops Claude Code quickly.
- **3.8 Ship.** The app has no Workflows permission, and a test shows GitHub refuses
  a push that changes a workflow file even when Keelson's own check is turned off.
- **7.5 Credentials per user.** Each member signs in as themselves at `up`, so each
  instance's token is its owner's.
- **8.2 Thin host image**, **8.5 Broker on AWS.** Images come from Amazon's
  registry through the host's role. The owner's CLI still supplies and renews the
  GitHub token and the model key.

## Residual risks

Accepted for V1, and listed in `docs/threat-model.md`.

- **The model key is long-lived.** The provider offers nothing shorter. It sits in
  the keeper's memory while an instance runs. The workspace's spend limit bounds what
  a stolen key can cost.
- **A GitHub token outlives `down` by up to eight hours.** Keelson doesn't revoke it
  at `down`. The app's own revocation endpoint needs its client secret, which
  Keelson doesn't have. GitHub's endpoint for revoking credentials (`POST
  /credentials/revoke`) needs no secret and accepts both a GitHub App's user tokens
  (`ghu_`) and its refresh tokens (`ghr_`), but it is "intended to revoke
  credentials the caller does not own", "Credential owners will be notified of the
  revocation", and it is "limited to only 60 unauthenticated requests per hour";
  a request that is authenticated gets a `403`
  ([revoke](https://docs.github.com/en/rest/credentials/revoke)). A notice at every
  `down` would teach owners to ignore it, so that endpoint is kept for a token that
  may have leaked. **Unverified:** how the owner is notified. The token never entered the instance.
- **The model key falls short of `CLAUDE.md`'s rule 4 as written.** The rule says a
  credential is issued for each instance, scoped to it, and expires with it. The
  GitHub token is issued and scoped per instance, and expires up to eight hours
  after it. The model key can't be any of those: the provider issues none per
  instance. The rule's other half holds in full: nothing is in an image, a manifest,
  a lock file, a log or memory, and nothing enters the instance. Whether to reword
  the rule is the owner's call (**Left for the owner**).
- **An owner who can use Docker can read a keeper's memory.** The owner is trusted
  (`docs/threat-model.md`), and they are the owner's own credentials.
- **A kept sign-in can outlive its instance** in two cases. The list that says which
  engine each kept sign-in's instance is on can be left unreadable (a write a power
  cut ended): it is started again empty, and the sign-ins it listed are then deleted
  by `down` only, not when their instance is removed without Keelson. And a session
  with no keyring can't delete what an earlier session put in the keyring. Either
  way what is left is a refresh token on the owner's own machine, which GitHub ends
  after six months unused.

## Still unverified

| What | Tested in |
|---|---|
| A refreshed token keeps the one-repository limit set at sign-in (the refresh request has no such parameter) | 1.5 |
| Whether the device flow's limit of 50 code submissions an hour, documented for OAuth apps, applies to a GitHub App | 1.5 |
| Two device-code sign-ins by one owner give two tokens that both stay valid, and whether an eleventh ends an earlier one (a ten-token limit is documented for OAuth apps) | 1.5 |
| `repository_id` is honored on the device flow as documented, and a request for another repository is refused by GitHub | 1.5 |
| How the CLI tells that a new token is limited to one repository, since GitHub ignores `repository_id` without an error when it can't apply it | 1.5 |
| The list of repositories a token reaches follows the token's one-repository limit, so the check in `src/github-identity.ts` passes a limited token and refuses an unlimited one | 1.5 |
| BuildKit's `GIT_AUTH_TOKEN.github.com` secret lets a build's `ADD` of a private repository use a user access token, and Git takes it as the password of `x-access-token` | 1.5 |
| A user access token pushes over HTTPS, and is refused for a workflow file without the Workflows permission | 3.8 |
| `secret-tool` keeps, returns and clears a sign-in as `src/secret-store.ts` asks it to (written from its manual page; no machine here has it) | 1.5 |
| `gh` with no token set at all | Not needed: the instance sets the placeholder |
| The agent's user can't replace the relay's socket | 3.6 |
| Which answer to a refused model request stops Claude Code quickly | 3.3 |
| The upstream GitHub MCP server through a loopback relay | Not needed in V1 |
| A GitHub App token against GitHub's registry (the docs name only the classic token) | Not needed in V1 |

Shown since, by step 1.5's first part: plain HTTP to the keeper's name is accepted by
Claude Code and by Git, and a request reaches the keeper through the socket relay in the
agent's container (above). The rows marked 1.5 are its second part's, which built the
sign-in against a stand-in for GitHub: each is answered by a trial against a real
GitHub App.

None blocks Phase 1. If a renewed token loses its limit, the CLI's check refuses
it, and the owner signs in again after every keeper restart and every eight hours;
1.5 says so in its PR if that is what the test shows, and stops and asks if the
cost is too high. If a second sign-in kills the first, one owner can run one instance at a
time until the design changes, and 1.5 stops and asks.

## Decided since

- **A private repository's number is the manifest's `github.repository_id`**
  (2026-12-30, plan D38): GitHub gives it only to someone signed in, and the sign-in
  is limited by it.
- **`keelson build` signs in when the repository can't be read without it**
  (2026-12-30, plan D39), and keeps nothing.
- **`up <URL>` on a private repository asks for the manifest's path** (2026-12-30,
  plan D40), which names the app. `up --resume` of a removed instance signs in from
  what its labels say, then reads the rules, which must name the same app and number.
- **`down --discard` removes a group with no owner, with no sign-in** (2026-12-30,
  plan D41). Proposed by this step and open to the owner's word: see the plan.

- **A sign-in is kept in the operating system's keychain, or in a file only the owner
  can read where no keychain answers** (2026-12-30, plan D36). A keychain can answer
  at a desk and refuse over SSH, so a sign-in it doesn't take goes to a file, with a
  line that says so, and a sign-in is looked for in both and deleted from both. What
  stays possible: a session with no keyring at all can't delete what an earlier one
  put in the keyring, and that entry stays until its refresh token runs out. **Tested by hand** on
  macOS 26: `security` took a sign-in on its input (its interactive mode, so the value
  is in no argument), gave it back, replaced it and deleted it. It failed on a line a
  little over 4,000 characters, and had kept something all the same, so nothing longer
  than 2,000 bytes is given to any store.
- **The app's client ID is the manifest's `github.app_client_id`** (2026-12-30, plan D37).
- **The model key is read from the command's environment** (2026-12-30, plan D34):
  `KEELSON_MODEL_KEY_COMMAND`, or `ANTHROPIC_API_KEY`.
- **Step 1.5 lands in two parts** (2026-12-30). The first built the broker, the
  instance's side of it and the model key, tested with stand-ins for the model and for
  GitHub. The second builds the GitHub sign-in, and tests it against a GitHub App.
- **Each team registers its own GitHub App** (2026-12-28, plan D31), so its permissions
  are under the team's control and it depends on nobody else. Step 1.5 says where the
  app's client ID is given, and 1.10's quickstart covers registering one.

## Left for the owner

- **Rule 4's wording**, for the model key. A suggested addition: "Where a provider
  issues nothing per instance, the credential is limited to the instance by the
  broker, and gone from the broker at teardown."
- **The terms question in plan D18** goes to Anthropic. Step 1.5 is built without the
  answer, and the first public release (9.2) needs it, or the fallback D18 names.

## How the trials were run

A throwaway broker, about fifty lines of Node, listened on a Unix socket and a TCP
port. It logged each request with credentials cut to a few characters, removed the
`Authorization` header, and forwarded GitHub paths over HTTPS with no credential to
a public repository. Paths for the model were answered with a `401` and never
forwarded. `gh` ran with its own empty config directory and a placeholder token, Git
with no credential helper, and Claude Code in a scratch repository with only project
settings loaded.

What the trials don't show: anything with a real credential, a push, a container, or
a second machine. Requests without a credential to GitHub's GraphQL endpoint are
refused by GitHub, so the trial shows that `gh pr list` reached the broker, not that
it would have worked.

One trial did something unplanned. The run with no API key was meant to show Claude
Code refusing to start. It sent the machine's own subscription sign-in to the local
broker instead. That request stayed on the loopback address, the broker logged only
a short prefix and the length, and the log was deleted afterwards. It is the second
tested finding under **The model**.
