// Work that outlives its instance (plan step 1.8): what is read out of one before it is
// removed, how it is kept, and how it goes into another. The Git part is in
// docker/save-work.sh and docker/restore-work.sh. What they print is the agent's word: it
// is read as data, and nothing of it runs on the owner's machine.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { COPIES, type Backend, type Labels } from "./backend.ts";
import { TOOLBOX, WORKSPACE } from "./image.ts";
import { escapeText } from "./schema.ts";
import type { StateStore } from "./state-store.ts";
import { Failure } from "./tools.ts";

// What is kept beside the bundle.
export interface SavedWork {
  v: 0;
  // The removed instance's, which are nowhere else now.
  labels: Labels;
  branch: string;
  saved: string;
  // Whether files, or what was staged, differ from the latest commit.
  changed: boolean;
  // How many commits its branches and tags have that the base doesn't, how many stashes
  // there were, and how many commits led to by nothing.
  commits: number;
  stashes: number;
  lost: number;
  // The lines of save-work.sh that restore-work.sh reads.
  lines: string[];
}

// What of the instance isn't kept.
export interface LeftOut {
  // Names Git ignores, as many as were listed, and how many there are.
  ignored: string[];
  ignoredCount: number;
  // Second worktrees with nothing in them but commits, which are kept.
  worktrees: string[];
  // A merge, a rebase or the like was going on.
  unfinished: boolean;
}

export const workPrefix = ({ ownerId, project, instance }: Labels) => `${ownerId}/${project}/work/${instance}/`;
const RECORD = "work.json";
const BUNDLE = "work.bundle";
// It passes through this process as text, as conversations do.
const MOST_BYTES = 256 * 2 ** 20;
const TOO_LARGE = 77;

const file = (name: string) => readFileSync(new URL(`../docker/${name}`, import.meta.url), "utf8");
const script = (name: string, ...args: string[]) => [TOOLBOX, "sh", "-c", `${file("own-git.sh")}${file(name)}`, `keelson-${name.replace(/\.sh$/, "")}`, ...args];

// The line of a script's errors that says what was wrong. Git can warn before it.
const problem = (stderr: string) => {
  const lines = stderr.trim().split("\n");
  return escapeText((lines.find((line) => /^(keelson|fatal|error): /.test(line)) ?? lines[0] ?? "").replace(/^keelson: /, ""));
};

const HASH = "[0-9a-f]{40}";
// A name Git accepts holds no space or control character. One that isn't UTF-8 has come
// out as U+FFFD, and would go back as another name.
const NAME = "refs/(?:heads|tags)/[^\\s\\uFFFD]+";
const KEPT = new RegExp(`^(?:(?:files|index|stash|lost) ${HASH}|ref ${HASH} ${NAME}|head (?:${HASH}|${NAME}))$`);

export function parseWork(stdout: string): Omit<SavedWork, "v" | "labels" | "branch" | "saved"> & { bundle: Buffer; left: LeftOut } {
  const unreadable = (what: string) => new Failure(`its work couldn't be read whole: ${what}`);
  const lines: string[] = [];
  const left: LeftOut = { ignored: [], ignoredCount: 0, worktrees: [], unfinished: false };
  let changed = false;
  let commits: number | undefined;
  let bundle: Buffer | undefined;
  for (const line of stdout.split("\n")) {
    const at = line.indexOf(" ");
    const [kind, value] = at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)];
    if (kind === "") continue;
    if (kind === "bundle" && value !== "" && /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0) bundle = Buffer.from(value, "base64");
    else if (kind === "commits" && /^\d+$/.test(value)) commits = Number(value);
    else if (kind === "ignored" && /^\d+$/.test(value)) left.ignoredCount = Number(value);
    else if (kind === "left") left.ignored.push(value);
    else if (kind === "worktree" && value !== "") left.worktrees.push(value);
    else if (line === "changed") changed = true;
    else if (line === "unfinished") left.unfinished = true;
    else if (KEPT.test(line)) lines.push(line);
    else throw unreadable(escapeText(line.slice(0, 200)));
  }
  const count = (kind: string) => lines.filter((line) => line.startsWith(`${kind} `)).length;
  if (bundle === undefined || commits === undefined || count("files") !== 1 || count("head") !== 1) throw unreadable("part of it is missing");
  return { changed, commits, stashes: count("stash"), lost: count("lost"), lines, bundle, left };
}

// Reads the work in the agent's container through the "copy" part, which has to be open.
export async function readWork(labels: Labels, backend: Backend): Promise<ReturnType<typeof parseWork>> {
  const { instance: id, commit } = labels;
  if (!(await backend.copy(id, WORKSPACE))) throw new Failure(`it has no ${WORKSPACE}`);
  const r = await backend.exec(id, "copy", script("save-work.sh", commit, String(MOST_BYTES), `${COPIES}/${basename(WORKSPACE)}`));
  // Set this way and not by "reflog expire --all", the limit leaves the stashes alone.
  if (r.code === TOO_LARGE) throw new Failure(`it is over ${MOST_BYTES / 2 ** 20} MB, which is more than Keelson saves. Delete or ignore what needn't be kept. What was ever committed or stashed counts too, until no ref leads to it and this has run there, which deletes every commit that no ref leads to: git -c gc.reflogExpire=now -c gc.reflogExpireUnreachable=now gc --prune=now`);
  if (r.code !== 0) throw new Failure(problem(r.stderr) || `Git ended with code ${r.code}`);
  return parseWork(r.stdout);
}

export const holdsWork = (work: Pick<SavedWork, "changed" | "commits" | "stashes" | "lost">) => work.changed || work.commits + work.stashes + work.lost > 0;

// The record is written last: without it there is no saved work.
export async function keepWork(record: SavedWork, bundle: Buffer, store: StateStore): Promise<void> {
  const prefix = workPrefix(record.labels);
  await store.put(`${prefix}${BUNDLE}`, bundle);
  await store.put(`${prefix}${RECORD}`, Buffer.from(`${JSON.stringify(record)}\n`));
}

function readRecord(key: string, bytes: Buffer | undefined): SavedWork {
  const broken = new Failure(`${escapeText(key)} in the state store can't be read`);
  let record: SavedWork;
  try {
    record = JSON.parse(String(bytes)) as SavedWork;
  } catch {
    throw broken;
  }
  if (record?.v !== 0 || typeof record.branch !== "string" || !Array.isArray(record.lines) || !record.lines.every((line) => typeof line === "string" && KEPT.test(line)) || !/^[0-9a-f]{40}$/.test(record.labels?.commit ?? "") || `${workPrefix(record.labels)}${RECORD}` !== key) throw broken;
  return record;
}

// Every instance of an owner's whose work is saved, the latest last. One that can't be
// read is told to `skipped`, and the others are still listed.
export async function savedWork(ownerId: string, store: StateStore, skipped: (e: Failure) => void): Promise<SavedWork[]> {
  const records: SavedWork[] = [];
  for (const key of await store.list(`${ownerId}/`)) {
    if (!/^[^/]+\/[^/]+\/work\/[^/]+\/work\.json$/.test(key)) continue;
    try {
      records.push(readRecord(key, await store.get(key)));
    } catch (e) {
      if (!(e instanceof Failure)) throw e;
      skipped(e);
    }
  }
  return records.sort((a, b) => (a.saved < b.saved ? -1 : 1));
}

export async function findWork(id: string, ownerId: string, store: StateStore): Promise<SavedWork | undefined> {
  const key = (await store.list(`${ownerId}/`)).find((k) => k.split("/").slice(2).join("/") === `work/${id}/${RECORD}`);
  return key === undefined ? undefined : readRecord(key, await store.get(key));
}

// Puts saved work into a new instance, started from the same commit, on its own work
// branch.
export async function restoreWork(work: SavedWork, to: string, branch: string, backend: Backend, store: StateStore): Promise<void> {
  const bundle = await store.get(`${workPrefix(work.labels)}${BUNDLE}`);
  if (bundle === undefined) throw new Failure(`the saved work of ${escapeText(work.labels.instance)} has no bundle in the state store`);
  const r = await backend.exec(to, "agent", script("restore-work.sh", work.labels.commit, branch, work.branch), `${work.lines.join("\n")}\n\n${bundle.toString("base64")}\n`);
  if (r.code !== 0) throw new Failure(`can't put the saved work of ${escapeText(work.labels.instance)} into ${to}: ${problem(r.stderr)}`);
}
