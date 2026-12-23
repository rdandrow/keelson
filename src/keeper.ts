#!/usr/bin/env node
// The keeper: the process in the container beside each instance
// (docs/architecture.md). It holds the instance's credentials in memory only, so it
// comes back from any restart locked, and its broker refuses until the owner's CLI
// hands them back.
//
// So far it does only that (plan step 1.3). The steps that give it work are 1.5 (the
// broker's endpoints), 1.6 (the event log writer) and 3.4 (the egress proxy).
import { rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import pkg from "../package.json" with { type: "json" };

export const KEEPER_BANNER = `keelson keeper ${pkg.version}`;

// The keeper's name on the network it shares with the agent's container, and the port
// its broker answers on there.
export const KEEPER_HOST = "keeper";
export const BROKER_PORT = 8080;

// How the CLI runs the two commands below in the keeper's container.
export const KEEPER_COMMAND = ["node", "/opt/keelson/src/keeper.ts"] as const;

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
}

export class Keeper {
  #credentials: Credentials | undefined;

  unlock(text: string): void {
    this.#credentials = parseCredentials(text);
  }

  status(now = Date.now()): KeeperStatus {
    return { locked: this.#credentials === undefined ? [...CREDENTIALS] : expired(this.#credentials, now) };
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

// What the agent's container can reach. It refuses everything: with a reason that
// says whether the owner has to act.
export function brokerServer(keeper: Keeper): Server {
  return createServer((_req, res) => {
    const { locked } = keeper.status();
    if (locked.length > 0) answer(res, 503, { error: "locked", locked });
    else answer(res, 501, { error: "the broker has no endpoints until plan step 1.5" });
  });
}

const BODY_LIMIT = 64 * 1024;

async function readBody(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > BODY_LIMIT) throw new Error("the credentials handed over are too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// What the CLI reaches, through the socket.
export function controlServer(keeper: Keeper): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/unlock") {
      try {
        keeper.unlock(await readBody(req));
      } catch (e) {
        return answer(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    } else if (req.method !== "GET" || req.url !== "/status") {
      return answer(res, 404, { error: "unknown request" });
    }
    answer(res, 200, keeper.status());
  };
  return createServer((req, res) => void handle(req, res));
}

function ask(method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: CONTROL_SOCKET, method, path, timeout: 5000 }, (res) => {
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

function serve(): void {
  const keeper = new Keeper();
  // The container's files outlive the process, so a restart finds the old socket.
  rmSync(CONTROL_SOCKET, { force: true });
  // Listening on the name, not on every address, keeps the broker off the network that
  // leads outside. The control socket comes second: a keeper that answers the CLI is
  // one whose broker is already up.
  brokerServer(keeper).listen(BROKER_PORT, KEEPER_HOST, () => {
    controlServer(keeper).listen(CONTROL_SOCKET, () => console.log(KEEPER_BANNER));
  });
  // Exit with success when asked to stop, so the restart policy (on-failure) leaves a
  // keeper that was stopped on purpose stopped.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
}

if (import.meta.main) {
  const [command] = process.argv.slice(2);
  if (command === "--version") console.log(KEEPER_BANNER);
  else if (command === undefined) serve();
  else if (command === "status" || command === "unlock") {
    try {
      const r = command === "status" ? await ask("GET", "/status") : await ask("POST", "/unlock", await readBody(process.stdin));
      process.stdout.write(r.text);
      if (r.status !== 200) process.exitCode = 1;
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    }
  } else {
    console.error(`unknown command: ${command}`);
    process.exitCode = 2;
  }
}
