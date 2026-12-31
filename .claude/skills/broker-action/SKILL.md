---
name: broker-action
description: Add, change or remove a request the credential broker passes on (src/broker.ts) - a route to the model or to GitHub, which credential goes on it, a header it keeps or drops, a limit, or what the instance is given to reach it (instanceEnv, the gh relay, the model's address in managed settings). Use before editing src/broker.ts, docker/relay.c or the broker's part of src/keeper.ts, when a plan step says the broker "offers", "refuses" or "is limited to" something, and when a tool in an instance can't reach GitHub or the model.
---

The broker is where a credential meets a request the agent wrote. Everything the agent
controls arrives there: the method, the path, every header, the body. What goes on
carries the owner's credential, so a request that is read one way here and another way
by the service is the whole risk. These are the rules step 1.5 arrived at. Use it with
`kit-dev:work-step`; `image-change` for what goes into the image, and `instance-trial`
for the trial. Plan step 3.3 turns the routes into a table of named actions under a
policy, and adds to this skill what that takes (the action's name in the policy schema
and the event log, and a logged refusal).

## 1. What a route is

`route()` in `src/broker.ts` decides from the method, the `Host` header and the path as
sent. It returns where the request goes and which credential it gets, or a refusal.

- **Refuse by default.** A request matches a route exactly or is refused: no prefix
  match on a path whose tail isn't checked, no "anything under `/v1`". A new service is
  a new route, never a tunnel.
- **A credential goes only over `https://`**, or to the keeper's own loopback address,
  and to an address of plain letters only: one the owner reads as the host it is.
  `route()` may throw on what it can't make an address of; the handler refuses.
  Where the address is a project's choice (`agent.model.endpoint`), `up` tells the
  owner, whose credential it is.
- **The address a request goes on to comes from the keeper's settings, never from the
  request.** The request picks among routes; it doesn't supply a host, a scheme or a
  port.
- **Read the path once, as bytes, and refuse what a later reader could take
  otherwise**: an empty part, `.` or `..`, a part whose escapes hide a `/`, a `\` or a
  control character, an address in place of a path. `parts()` does it; a new route
  uses it and compares whole parts. Don't normalize and then compare: the service
  normalizes again, differently.
- **The project's repository is the keeper's, not the request's.** A GitHub route
  compares the owner and name in the path with the ones in the keeper's settings (case
  doesn't count, as on GitHub) and writes the keeper's own into the address it sends.
- **A write is its own decision.** Until 3.3 and 3.8 nothing is written through the
  broker. A route for a `POST` to GitHub is an outward action (`CLAUDE.md`, rule 5):
  it needs the policy to ask.
- **One credential a route, by name** (`model` or `github`). A route says how its
  service takes it (`x-api-key`, `Basic` with a fixed user name, `Bearer`).
- **A size limit a route.** The body is the agent's.
- **A route that reads sends no body on, and refuses a request that has one.** Node
  writes a `GET`'s body after its headers with no length, and the service reads it as
  the next request on the connection: one no route ever saw.

## 2. What goes on, and what comes back

- **Every credential the instance sent is taken off first**: `authorization`,
  `x-api-key`, `cookie`, `proxy-authorization`. A tool sends whatever it finds, the
  placeholder and a key from a shell's environment alike. A new service with another
  header for its credential adds it to `NOT_SENT_ON`.
- **A missing credential isn't an open door.** For a service that bills, no credential
  is a refusal. Only a request anyone may make (reading a public repository) goes on
  with none.
- **A credential that expired stops its own service only.** `keeper.credential()` says
  `"locked"`, and the answer names which, so `list` can.
- **An error never repeats what it was handling**: not a header, not the address, not
  the service's own message. The messages are Keelson's own words.
- **The answer's cookies are dropped**, and its body is passed on as it comes. It is
  untrusted content like anything else the agent reads.
- **An answer can point at an address no route takes.** GitHub gives a list's next page by
  the repository's number; `withPages()` rewrites it to the project's own name. For a new
  route read the real service's `Link` and `Location` headers. Widening a route to take
  such an address is the wrong fix: a number doesn't say whose repository it is.
- **A request whose sender went away is ended at the service**, which would go on billing.
- **Nothing is sent while the event log can't be written** (`CLAUDE.md`, rule 2).

## 3. What the instance is given

A tool reaches the broker by something set for it in the instance. None of it is a
secret, and losing it loses the route, not a credential.

| Tool | How | Where |
|---|---|---|
| Claude Code | `ANTHROPIC_BASE_URL` and a placeholder token, in the managed settings | `src/image.ts` (`image-change`) |
| Git | GitHub's address rewritten to the broker's, by variables | `instanceEnv` in `src/broker.ts` |
| `gh` | A settings directory naming the relay's socket, a placeholder token, and the repository | The image, and `instanceEnv` |

- **Try the tool itself before designing for it.** `gh` builds `https://` for every
  host but one, speaks GraphQL for `pr` and `issue`, and stops taking `origin` for a
  GitHub repository once Git rewrites its address. None of that is in its help.
- **Where a tool insists on a credential, it gets `PLACEHOLDER`.**
- **The relay (`docker/relay.c`) passes bytes and decides nothing.** A rule belongs in
  the broker.

## 4. Test it

1. **`src/broker.test.ts`, first.** For a new route: the request that goes on (what the
   stand-in was sent: path, credential, the headers that must be gone), and the list of
   near misses that are refused with nothing sent on. Add to that list every way you
   can write the same path (another case, an escape, a doubled slash, a trailing
   slash, `..`, one part more, one part fewer) and every method. Watch it fail first.
2. **`src/lifecycle.docker.test.ts`**, in the broker's test: from the agent's container,
   as its tool would send it, with the stand-ins in the keeper's container (`withModel`,
   `withGitHub`). Assert on what reached the stand-in, not on what the tool printed.
3. **The search for credentials** in that test covers a new credential: add its value,
   and each form the broker sends it in (the `Basic` form of a token is another string).
4. **Break it** (`kit-testing:review-tests`): drop the repository comparison, the
   method check, a header from `NOT_SENT_ON`, and watch a test fail for each.
5. **Trial it against the real service** (`instance-trial`) where the route can be
   reached without the owner's credential: a public repository shows GitHub accepts
   what the broker sends on. Say in the PR what only a real credential would show.

## 5. Make the other files agree

`docs/credentials.md` (**What the broker offers**, and **How the agent calls them**) has
the table of what is offered, and the evidence. `docs/threat-model.md` has a row for
what a route defends. `docs/manifest.md` tells a project's owner what works in an
instance. `git grep -n` the route's path and the service's name across `docs/`.
