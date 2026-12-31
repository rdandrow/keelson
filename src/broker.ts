// The credential broker (plan step 1.5, docs/credentials.md): what the keeper offers the
// agent's container in place of the services that need a credential. A request it knows
// goes on to the model's API or to GitHub with the owner's credential added, and whatever
// the instance sent in its place taken off. Every other request is refused: nothing here
// is a tunnel.
//
// What it offers until plan step 3.3 builds the table of named actions: the model's two
// requests, a Git fetch of the project's repository, and reading that repository through
// GitHub's API. A refusal isn't logged yet either (3.3).
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { CredentialName, Keeper } from "./keeper.ts";

// The keeper's name on the network it shares with the agent's container, and the port
// its broker answers on there.
export const KEEPER_HOST = "keeper";
export const BROKER_PORT = 8080;

// Where each service is under the broker's address. GitHub's API has no path of its own:
// `gh` sends its requests through a socket with GitHub's own name on them.
export const MODEL_PATH = "/model";
export const GITHUB_PATH = "/github";
const API_HOST = "api.github.com";

// What the instance holds where a tool insists on a credential. It is no secret, and the
// broker never sends it on.
export const PLACEHOLDER = "keelson-placeholder";

// In the agent's container: the socket `gh` talks to, which the relay passes on to the
// broker, and the directory of gh's settings that names it.
export const GH_SOCKET = "/run/keelson/gh.sock";
export const GH_CONFIG_DIR = "/opt/keelson/gh";

export const MODEL_DEFAULT = "https://api.anthropic.com";
export const GITHUB = "https://github.com";
export const GITHUB_API = "https://api.github.com";

export interface Repo {
  owner: string;
  name: string;
}

// What one keeper brokers. A part that is undefined is refused.
export interface BrokerConfig {
  // The project's repository, when it is on GitHub.
  repo: Repo | undefined;
  // Where each service is, with no "/" at its end.
  model: string | undefined;
  github: string | undefined;
  githubApi: string | undefined;
}

// A GitHub repository's address as the manifest's project.repo gives it.
export function parseRepo(url: string): Repo | undefined {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9_-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(url);
  if (m === null || /^\.+$/.test(m[2] as string)) return undefined;
  return { owner: m[1] as string, name: m[2] as string };
}

// An address to send requests on to, with no sign-in, query or fragment: https, or http
// for this container's own address, since a credential goes with each request. Plain
// letters, digits and . _ ~ - : / only, so it is sent to the host it reads as: no letter
// of another alphabet, no escape, nothing that isn't printed. The same
// rule as the manifest's schema has for agent.model.endpoint, held here too: the keeper
// is told its addresses by whoever starts it.
function origin(text: string | undefined): string | undefined {
  if (text === undefined || !/^(https:\/\/[A-Za-z0-9._-]+|http:\/\/(127\.0\.0\.1|localhost|\[::1\]))(:[0-9]+)?(\/[A-Za-z0-9._~\/:-]*)?$/.test(text) || !goesWhereItReads(text)) return undefined;
  return text.replace(/\/+$/, "");
}

// Whether an address can be sent to at all (a port there is), at the host written in it: a
// number such as 2130706433 is 127.0.0.1 to a machine. A pattern can't tell, so the
// manifest's check asks this as well.
export function goesWhereItReads(address: string): boolean {
  const host = /^https?:\/\/(\[[^\]]*\]|[^:/]*)/.exec(address)?.[1];
  return host !== undefined && URL.canParse(address) && new URL(address).hostname === host.toLowerCase();
}

// The names of the variables the CLI gives a keeper's container. None is a secret.
export const CONFIG_ENV = { repo: "KEELSON_REPO", model: "KEELSON_MODEL", github: "KEELSON_GITHUB", githubApi: "KEELSON_GITHUB_API" } as const;

export function readConfig(env: Record<string, string | undefined>): BrokerConfig {
  return {
    repo: parseRepo(env[CONFIG_ENV.repo] ?? ""),
    model: origin(env[CONFIG_ENV.model]),
    github: origin(env[CONFIG_ENV.github]),
    githubApi: origin(env[CONFIG_ENV.githubApi]),
  };
}

// The variables of a keeper's container, from the manifest: project.repo, and
// agent.model.endpoint, whose "default" is the provider's own API. `github` is where
// GitHub is, which only a test changes.
export function keeperEnv(projectRepo: string, modelEndpoint: string, github: { web: string; api: string } = { web: GITHUB, api: GITHUB_API }): Record<string, string> {
  return {
    [CONFIG_ENV.repo]: projectRepo,
    [CONFIG_ENV.model]: modelEndpoint === "default" ? MODEL_DEFAULT : modelEndpoint,
    [CONFIG_ENV.github]: github.web,
    [CONFIG_ENV.githubApi]: github.api,
  };
}

// The variables of the agent's container that send Git and `gh` to the broker. Claude
// Code's own are in the image's managed settings (src/image.ts), where a shell can't
// unset them. Git rewrites GitHub's address to the broker's; `gh` is given the socket by
// its settings, a token it insists on, and the repository, since the rewritten address
// of `origin` no longer looks like GitHub's to it.
export function instanceEnv(projectRepo: string): Record<string, string> {
  const repo = parseRepo(projectRepo);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.http://${KEEPER_HOST}:${BROKER_PORT}${GITHUB_PATH}/.insteadOf`,
    GIT_CONFIG_VALUE_0: `${GITHUB}/`,
    GH_CONFIG_DIR,
    GH_TOKEN: PLACEHOLDER,
    GH_NO_UPDATE_NOTIFIER: "1",
    ...(repo === undefined ? {} : { GH_REPO: `${repo.owner}/${repo.name}` }),
  };
}

type Refusal = { status: number; error: string };
export type Route = { to: URL; credential: CredentialName; scheme: "x-api-key" | "basic" | "bearer"; service: string; limit: number; pages?: Repo } | Refusal;

const refuse = (error: string, status = 403): Refusal => ({ status, error });

// A model request holds the whole conversation, images included; the provider takes 32 MB.
const MODEL_LIMIT = 48 * 1024 * 1024;
// What a fetch asks for: the commits it wants and those it has.
const GIT_LIMIT = 8 * 1024 * 1024;
// A request that only reads has next to nothing to say.
const READ_LIMIT = 64 * 1024;

// The path's parts, or undefined for one that could be read as another path further on:
// an empty part, "." or "..", or a part whose escapes hide a "/" or a control character.
function parts(path: string): string[] | undefined {
  if (!path.startsWith("/")) return undefined;
  const list = path.slice(1).split("/");
  for (const part of list) {
    let plain: string;
    try {
      plain = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (part === "" || plain === "." || plain === ".." || /[/\\\u0000-\u001f\u007f]/.test(plain)) return undefined;
  }
  return list;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Decides what a request is, from its method, its Host header and its path as sent. It
// returns where it goes and with which credential, or the refusal.
export function route(method: string, host: string | undefined, url: string, config: BrokerConfig): Route {
  const at = url.indexOf("?");
  const [path, query] = at === -1 ? [url, undefined] : [url.slice(0, at), url.slice(at + 1)];
  const api = host !== undefined && same(host.replace(/:[0-9]+$/, ""), API_HOST);
  const list = parts(path);
  if (list === undefined) return refuse("not a path the broker reads");
  const [first, ...rest] = list as [string, ...string[]];
  const search = query === undefined ? "" : `?${query}`;
  const untold = (what: string) => refuse(`this keeper wasn't told where ${what} is`, 503);

  if (api) {
    if (path === "/graphql") return refuse("GitHub's GraphQL API isn't offered. Use REST paths: gh api repos/{owner}/{repo}/...");
    const { repo } = config;
    if (first !== "repos" || rest.length < 2 || repo === undefined || !same(rest[0] as string, repo.owner) || !same(rest[1] as string, repo.name)) {
      return refuse("only the project's own repository is offered");
    }
    if (method !== "GET" && method !== "HEAD") return refuse("only reading is offered yet");
    if (config.githubApi === undefined) return untold("GitHub");
    const tail = rest.slice(2).map((part) => `/${part}`).join("");
    return { to: new URL(`${config.githubApi}/repos/${repo.owner}/${repo.name}${tail}${search}`), credential: "github", scheme: "bearer", service: "GitHub", limit: READ_LIMIT, pages: repo };
  }

  if (`/${first}` === MODEL_PATH) {
    const tail = `/${rest.join("/")}`;
    if (method !== "POST" || (tail !== "/v1/messages" && tail !== "/v1/messages/count_tokens")) return refuse("not a request the broker passes on to the model");
    if (config.model === undefined) return untold("the model");
    return { to: new URL(`${config.model}${tail}${search}`), credential: "model", scheme: "x-api-key", service: "the model", limit: MODEL_LIMIT };
  }

  if (`/${first}` === GITHUB_PATH) {
    const { repo } = config;
    const [owner, name, ...tail] = rest;
    if (repo === undefined || owner === undefined || name === undefined || !same(owner, repo.owner) || !(same(name, repo.name) || same(name, `${repo.name}.git`))) {
      return refuse("only the project's own repository is offered");
    }
    const what = tail.join("/");
    if (what === "git-receive-pack" || (what === "info/refs" && query === "service=git-receive-pack")) return refuse("pushing isn't offered yet (plan step 3.8)");
    const fetch = (method === "GET" && what === "info/refs" && query === "service=git-upload-pack") || (method === "POST" && what === "git-upload-pack" && query === undefined);
    if (!fetch) return refuse("not a request Git makes to fetch");
    if (config.github === undefined) return untold("GitHub");
    return { to: new URL(`${config.github}/${repo.owner}/${repo.name}/${what}${search}`), credential: "github", scheme: "basic", service: "GitHub", limit: GIT_LIMIT };
  }

  return refuse("the broker has no such request", 404);
}

// Headers that belong to one connection, or carry a credential of the instance's own.
const NOT_SENT_ON = new Set(["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "expect", "authorization", "x-api-key", "cookie"]);
const NOT_SENT_BACK = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "set-cookie"]);

function without(headers: IncomingHttpHeaders, names: Set<string>): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !names.has(name)));
}

// GitHub's API gives a list's other pages by the repository's number, which no route can
// tell from another repository's. The list was the project's own, so its pages are asked
// for under the project's own name.
function withPages(headers: OutgoingHttpHeaders, { owner, name }: Repo): OutgoingHttpHeaders {
  const { link } = headers;
  if (typeof link !== "string") return headers;
  return { ...headers, link: link.replace(/<https:\/\/api\.github\.com\/repositories\/[0-9]+(?=[/?>])/g, `<${GITHUB_API}/repos/${owner}/${name}`) };
}

function credentialHeader(scheme: Exclude<Route, Refusal>["scheme"], value: string): OutgoingHttpHeaders {
  if (scheme === "x-api-key") return { "x-api-key": value };
  // Git's own way of handing GitHub a token: as the password of a fixed name.
  if (scheme === "basic") return { authorization: `Basic ${Buffer.from(`x-access-token:${value}`).toString("base64")}` };
  return { authorization: `Bearer ${value}` };
}

function answer(res: ServerResponse, status: number, body: object): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json" });
  res.end(`${JSON.stringify(body)}\n`);
}

// A model's answer can stay silent for minutes while it thinks.
const IDLE_MS = 10 * 60_000;

// Handles what the agent's container sends the broker.
export function brokerHandler(keeper: Keeper, config: BrokerConfig, idle = IDLE_MS): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    // The body is read to its end whatever the answer: leaving off would drop the
    // connection with no answer.
    const refused = (status: number, body: object) => {
      req.resume();
      answer(res, status, body);
    };
    if (keeper.status().unlogged !== undefined) return refused(503, { error: "the event log can't be written" });
    let r: Route;
    try {
      r = route(req.method ?? "", req.headers.host, req.url ?? "", config);
    } catch {
      return refused(503, { error: "the broker couldn't read this request's address" });
    }
    if (!("to" in r)) return refused(r.status, { error: r.error });
    const credential = keeper.credential(r.credential);
    if (credential === "locked") return refused(503, { error: "locked", locked: [r.credential] });
    // The owner's key pays for every model request, so there is none without it. GitHub
    // serves a public repository to anyone.
    if (credential === null && r.credential === "model") return refused(503, { error: "this instance was given no model key" });
    if (Number(req.headers["content-length"] ?? 0) > r.limit) return refused(413, { error: "larger than the broker passes on" });
    // Node sends a GET's body on as it came, with no length in front of it, and the
    // service would read it as a second request on the connection: one this broker
    // never saw.
    const reads = req.method === "GET" || req.method === "HEAD";
    if (reads && (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0)) {
      return refused(400, { error: "a request that only reads has no body" });
    }

    const headers = { ...without(req.headers, NOT_SENT_ON), ...(credential === null ? {} : credentialHeader(r.scheme, credential.value)) };
    const send = r.to.protocol === "https:" ? httpsRequest : httpRequest;
    const on = send(r.to, { method: req.method, headers, timeout: idle }, (from) => {
      const back = without(from.headers, NOT_SENT_BACK);
      res.writeHead(from.statusCode ?? 502, r.pages === undefined ? back : withPages(back, r.pages));
      from.pipe(res);
      from.on("error", () => res.destroy());
    });
    on.on("timeout", () => on.destroy(new Error("no answer in time")));
    // Never the error's own text: it can name the address, and nothing here may repeat a
    // header.
    on.on("error", () => answer(res, 502, { error: `${r.service} couldn't be reached` }));
    // The instance went away, and what it asked for would go on being billed; or the answer
    // is whole.
    res.on("close", () => on.destroy());
    if (reads) {
      req.resume();
      return void on.end();
    }
    let size = 0;
    const count = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= r.limit) return;
      // Once: what follows is read and dropped, and must not undo the answer.
      req.off("data", count);
      req.unpipe(on);
      on.destroy();
      refused(413, { error: "larger than the broker passes on" });
    };
    req.on("data", count);
    req.pipe(on);
  };
}
