#!/usr/bin/env node
// The keeper: the process in the container beside each instance
// (docs/architecture.md). It holds the instance's credentials in memory only, so it
// comes back from any restart locked, and its broker (src/broker.ts, plan step 1.5)
// refuses until the owner's CLI hands them back.
//
// It also writes the instance's event log (plan step 1.6), on a directory of the state
// store that only it has. The step that gives it more work is 3.4 (the egress proxy).
import { rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { BROKER_PORT, brokerHandler, KEEPER_HOST, readConfig, type BrokerConfig } from "./broker.ts";
import { EventWriter, logFile, type NewEvent } from "./event-writer.ts";
import { readTelemetry } from "./telemetry.ts";
import { message } from "./tools.ts";
import pkg from "../package.json" with { type: "json" };

export const KEEPER_BANNER = `keelson keeper ${pkg.version}`;

export { BROKER_PORT, KEEPER_HOST };
// Where Claude Code reports each call and each model request, on the same network.
export const REPORT_PORT = 4318;

// Where the instance's own part of the store's event logs is in the keeper's container,
// and the log's name there.
export const EVENTS_DIRECTORY = "/var/lib/keelson/events";
export const EVENT_LOG = "log.jsonl";

// How the CLI runs the two commands below in the keeper's container.
export const KEEPER_COMMAND = ["node", "/opt/keelson/src/keeper.ts"] as const;

// The exit code of a command whose request never reached the keeper.
export const NOT_REACHED = 3;

// Reached only from inside the keeper's container, which the CLI enters with exec.
const CONTROL_SOCKET = "/tmp/keelson-keeper.sock";

export const CREDENTIALS = ["github", "model"] as const;
export type CredentialName = (typeof CREDENTIALS)[number];

export interface Credential {
  value: string;
  // When it stops working, in UTC. Absent for one that doesn't expire.
  expires_at?: string;
}

// Everything one sign-in gives an instance. A sign-in that gives none of a kind says
// so with null: leaving one out is a mistake, and the keeper refuses it.
export type Credentials = Record<CredentialName, Credential | null>;

export interface KeeperStatus {
  // The credentials the keeper lacks or holds expired. Empty when it is unlocked.
  locked: CredentialName[];
  // Why the event log can't be written, when it can't.
  unlogged?: string;
}

export class Keeper {
  #credentials: Credentials | undefined;
  readonly log: EventWriter;

  constructor(log: EventWriter) {
    this.log = log;
  }

  unlock(text: string): void {
    this.#credentials = parseCredentials(text);
    this.log.protect(CREDENTIALS.flatMap((name) => this.#credentials?.[name]?.value ?? []));
  }

  // One credential, for the broker to add to a request: null when the sign-in gave none
  // of its kind, and "locked" when the keeper holds none that works.
  credential(name: CredentialName, now = Date.now()): Credential | null | "locked" {
    if (this.#credentials === undefined || expired(this.#credentials, now).includes(name)) return "locked";
    return this.#credentials[name];
  }

  status(now = Date.now()): KeeperStatus {
    return {
      locked: this.#credentials === undefined ? [...CREDENTIALS] : expired(this.#credentials, now),
      ...(this.log.problem === undefined ? {} : { unlogged: this.log.problem }),
    };
  }
}

// Which of these no longer work.
export function expired(credentials: Credentials, now: number): CredentialName[] {
  return CREDENTIALS.filter((name) => {
    const until = credentials[name]?.expires_at;
    return until !== undefined && Date.parse(until) <= now;
  });
}

// Throws on anything that isn't a whole set of credentials. The message never repeats
// what was sent: it could be a secret.
export function parseCredentials(text: string): Credentials {
  const bad = (why: string) => new Error(`the credentials handed over aren't usable: ${why}`);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw bad("not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw bad("not an object");
  const given = data as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(CREDENTIALS as readonly string[]).includes(key))) throw bad("an unknown credential");
  for (const name of CREDENTIALS) {
    const c = given[name];
    if (c === null) continue;
    if (typeof c !== "object") throw bad(`${name} is missing, or isn't an object or null`);
    const { value, expires_at } = c as Record<string, unknown>;
    if (typeof value !== "string" || value === "") throw bad(`${name} has no value`);
    if (expires_at !== undefined && (typeof expires_at !== "string" || Number.isNaN(Date.parse(expires_at)))) {
      throw bad(`${name}'s expiry isn't a time`);
    }
  }
  return given as Credentials;
}

function answer(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(`${JSON.stringify(body)}\n`);
}

// What the agent's container can reach: the broker. A model request arrives whole, and
// can be tens of megabytes.
export function brokerServer(keeper: Keeper, config: BrokerConfig): Server {
  return limited(brokerHandler(keeper, config), 120_000);
}

// Where Claude Code's reports arrive from the agent's container. Whatever is sent here
// can only add lines, each marked as what it is. What it may make the keeper hold is
// limited, for all of them together too, since the agent's own memory limit isn't the
// keeper's.
export function reportServer(keeper: Keeper): Server {
  let held = 0;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || req.url !== "/v1/logs") return answer(res, 404, { error: "unknown request" });
    let own = 0;
    const hold = (bytes: number) => {
      if (held + bytes > REPORTS_HELD) return false;
      held += bytes;
      own += bytes;
      return true;
    };
    try {
      let events: NewEvent[];
      try {
        events = readTelemetry(await readBody(req, REPORT_LIMIT, hold));
      } catch {
        events = [{ type: "log_error", original_type: "tool_call", reason: "a report from the instance couldn't be read" }];
      }
      if (events.length > 0) await keeper.log.write(events);
    } catch {
      // The writer remembers what was lost. A 503 would be sent again, and logged twice.
      return answer(res, 500, { error: "the event log can't be written" });
    } finally {
      held -= own;
    }
    answer(res, 200, {});
  };
  return limited((req, res) => void handle(req, res));
}

// A server the agent's container can reach. A request that isn't whole in time is ended.
function limited(handle: (req: IncomingMessage, res: ServerResponse) => void, requestTimeout = 10_000): Server {
  const server = createServer({ requestTimeout, headersTimeout: 10_000, connectionsCheckingInterval: 2_000 }, handle);
  server.maxConnections = 64;
  return server;
}

const BODY_LIMIT = 64 * 1024;
// A report holds up to a few seconds of a session, with each shell command whole.
const REPORT_LIMIT = 4 * 1024 * 1024;
export const REPORTS_HELD = 3 * REPORT_LIMIT;

// `hold` says whether there is room for so many bytes more.
async function readBody(stream: AsyncIterable<Buffer | string>, limit = BODY_LIMIT, hold: (bytes: number) => boolean = () => true): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  let fits = true;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    fits &&= size <= limit && hold(bytes.length);
    if (fits) chunks.push(bytes);
    else chunks.length = 0;
  }
  // Read to its end all the same: leaving off would drop the connection, with no answer.
  if (!fits) throw new Error("what was sent is too large");
  return Buffer.concat(chunks).toString("utf8");
}

// What the CLI reaches, through the socket.
export function controlServer(keeper: Keeper): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/unlock") {
      try {
        keeper.unlock(await readBody(req));
      } catch (e) {
        return answer(res, 400, { error: message(e) });
      }
    } else if (req.method === "POST" && req.url === "/log") {
      try {
        await keeper.log.write([JSON.parse(await readBody(req)) as NewEvent]);
      } catch (e) {
        return answer(res, 400, { error: message(e) });
      }
    } else if (req.method !== "GET" || req.url !== "/status") {
      return answer(res, 404, { error: "unknown request" });
    } else {
      // Finds a log that can't be read or added to before anything is lost.
      await keeper.log.check().catch(() => {});
    }
    answer(res, 200, keeper.status());
  };
  return createServer((req, res) => void handle(req, res));
}

function ask(method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: CONTROL_SOCKET, method, path, timeout: path === "/log" ? 30_000 : 5000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("the keeper didn't answer")));
    req.on("error", reject);
    req.end(body);
  });
}

// Takes nothing new, and writes what was given: for less long than the ten seconds that
// Docker waits before it kills.
export async function finish(keeper: Keeper, servers: readonly Server[], within = 8000): Promise<void> {
  // One that was never listening is closed too.
  const closed = servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())));
  const late = new AbortController();
  const done = Promise.all(closed).then(() => keeper.log.settled());
  await Promise.race([done, wait(within, undefined, { signal: late.signal }).catch(() => {})]);
  late.abort();
  await keeper.log.abandon();
}

function serve(): void {
  const { KEELSON_INSTANCE: instance = "", KEELSON_OWNER: owner = "" } = process.env;
  const keeper = new Keeper(new EventWriter({ instance, owner }, logFile(join(EVENTS_DIRECTORY, EVENT_LOG))));
  // The container's files outlive the process, so a restart finds the old socket.
  rmSync(CONTROL_SOCKET, { force: true });
  // Listening on the name, not on every address, keeps the broker off the network that
  // leads outside. The control socket comes second: a keeper that answers the CLI is
  // one whose other servers are already up.
  const [reports, control] = [reportServer(keeper), controlServer(keeper)];
  brokerServer(keeper, readConfig(process.env)).listen(BROKER_PORT, KEEPER_HOST, () => {
    reports.listen(REPORT_PORT, KEEPER_HOST, () => {
      control.listen(CONTROL_SOCKET, () => console.log(KEEPER_BANNER));
    });
  });
  // Exit with success when asked to stop, so the restart policy (on-failure) leaves a
  // keeper that was stopped on purpose stopped.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void finish(keeper, [control, reports]).then(() => process.exit(0)));
}

if (import.meta.main) {
  const [command] = process.argv.slice(2);
  if (command === "--version") console.log(KEEPER_BANNER);
  else if (command === undefined) serve();
  else if (command === "status" || command === "unlock" || command === "log") {
    try {
      const r = command === "status" ? await ask("GET", "/status") : await ask("POST", `/${command}`, await readBody(process.stdin));
      process.stdout.write(r.text);
      if (r.status !== 200) process.exitCode = 1;
    } catch (e) {
      console.error(message(e));
      process.exitCode = ["ENOENT", "ECONNREFUSED"].includes((e as NodeJS.ErrnoException).code ?? "") ? NOT_REACHED : 1;
    }
  } else {
    console.error(`unknown command: ${command}`);
    process.exitCode = 2;
  }
}
