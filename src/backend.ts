// The backend interface (docs/architecture.md, seam 5): everything that creates or
// touches an instance goes through it. Docker is the first implementation
// (docker-backend.ts) and AWS the second (plan Phase 8). `expose` joins it with the
// preview URL (2.2), and service parts with the test environment (2.1).
import type { Platform } from "./lock.ts";

// An instance is a group: the agent's container, the keeper beside it, and their
// networks.
export const PARTS = ["agent", "keeper"] as const;
export type Part = (typeof PARTS)[number];

// A part made for one command: from the instance's own image, with no network, to read
// what is copied out of the agent's container with programs the agent never touched.
export type AnyPart = Part | "copy";
// Where that part has what was copied.
export const COPIES = "/keelson-copy";

// "stopped" has run and ended; "created" never ran.
export type PartState = "created" | "running" | "restarting" | "paused" | "stopped" | "missing";

// What is written on every object of a group, and what `list` reads back. Never a
// secret: anyone who can list containers can read a label.
export interface Labels {
  instance: string;
  owner: string;
  // The account's numeric ID: a login can be renamed, so access checks use this.
  ownerId: string;
  project: string;
  // The manifest's project.repo, which can't hold a credential.
  repo: string;
  // The commit of the base branch the instance started from.
  commit: string;
  // When `up` ran, in UTC.
  created: string;
  version: string;
  // The manifest's limits.run, as written there: later commands have no manifest.
  runMaxTurns: string;
  runMaxTime: string;
  // The manifest's github.app_client_id, or "" when it names none: what signing in
  // again for the instance takes. It is public.
  githubApp: string;
  // Its github.repository_id, or "" when it gives none.
  githubRepository: string;
}

export interface Spec {
  labels: Labels;
  // Each image as a reference that names a digest, never a tag alone.
  image: string;
  keeper: string;
  cpu: number;
  // A size as the manifest writes it: "4g", "512m".
  memory: string;
  // The agent's container's first process, which never ends, and the variables every
  // command in it starts with. No secret is among them: anyone who can list containers
  // can read both.
  command: readonly string[];
  env: Record<string, string>;
  // What the keeper's broker serves, as the variables src/broker.ts reads.
  keeperEnv: Record<string, string>;
  // The keeper's one directory of this machine, from the state store. Nothing of the
  // machine's is ever put into the agent's container.
  mount: { source: string; target: string; user?: string };
}

export interface Group {
  labels: Labels;
  parts: Record<Part, PartState>;
}

export interface Backend {
  // The platform images run on here.
  platform(): Promise<Platform>;
  // A name for this backend and the engine behind it, which no other one has: a sign-in
  // kept for an instance says which it is on.
  engine(): Promise<string>;
  // Makes the whole group, stopped. On any failure it removes what it made.
  create(spec: Spec): Promise<void>;
  start(id: string, part: Part): Promise<void>;
  stop(id: string, part: Part): Promise<void>;
  // Removes the group and the instance's own image. Rejects, naming what is left, if
  // anything is.
  destroy(id: string): Promise<void>;
  // Runs a command in one part. `input` goes to its standard input.
  exec(id: string, part: AnyPart, command: readonly string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  // Runs a command in one part on the user's own terminal, and returns its exit code.
  attach(id: string, part: Part, command: readonly string[]): Promise<number>;
  // Makes the "copy" part, running, in place of one an earlier command left.
  openCopy(id: string): Promise<void>;
  // Copies a file or directory of the agent's container, running or not, into COPIES
  // under its own name. False when there is none.
  copy(id: string, path: string): Promise<boolean>;
  closeCopy(id: string): Promise<void>;
  // Every group there is anything left of.
  list(): Promise<Group[]>;
}
