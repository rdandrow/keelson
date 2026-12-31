// Reads the files that set an instance's rules, the manifest and its lock file, from
// a project's base branch (plan §3: never from the branch an agent works on).
//
// Git runs on the owner's machine here, on the project's own repository as its host
// serves it: a bare repository made for the purpose, that nothing is checked out from
// and no hook or setting comes with. The files are read as data.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAuth } from "./git-auth.ts";
import { LOCK_FILE, validateLock, type Lock } from "./lock.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { escapeControls, escapeText } from "./schema.ts";
import { execIn, Failure, firstLine, type Exec, type Tools } from "./tools.ts";

export const MANIFEST_FILE = "keelson.yaml";

export interface Rules {
  manifest: Manifest;
  lock: Lock;
  // The base branch's commit, when the rules came from one.
  commit?: string;
}

// A repository's address with what doesn't change where it leads taken off.
export function sameRepo(a: string, b: string): boolean {
  const plain = (url: string) => url.replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
  return plain(a) === plain(b);
}

// `repo` is the project's repository as a manifest names it, and `url` where it is
// fetched from: the same, unless something stands in for GitHub.
// `token` is the owner's sign-in, which a private repository is read with.
export async function readRules(repo: string, keelsonVersion: string, tools: Tools, url = repo, token?: string): Promise<Rules> {
  const dir = mkdtempSync(join(tmpdir(), "keelson-rules-"));
  try {
    const plain = execIn(tools, dir);
    const auth = token === undefined ? {} : gitAuth(url, token);
    const exec: Exec = (command, args, options = {}) => plain(command, args, { ...options, env: { ...options.env, ...auth } });
    await git(exec, "make a temporary repository", ["init", "--quiet", "--bare", "."]);
    // The base branch is named in the manifest, and the manifest is read from the base
    // branch. So the default branch is read first, and if its manifest names another
    // branch, that one's manifest must agree.
    let branch = await defaultBranch(exec, url);
    let read = await readBranch(exec, url, branch, keelsonVersion);
    if (read.manifest.project.base_branch !== branch) {
      const named = read.manifest.project.base_branch;
      read = await readBranch(exec, url, named, keelsonVersion);
      if (read.manifest.project.base_branch !== named) {
        throw new Failure(
          `${escapeText(url)}: ${MANIFEST_FILE} on ${escapeText(branch)} names ${escapeText(named)} as the base branch, and the one there names ${escapeText(read.manifest.project.base_branch)}`,
        );
      }
      branch = named;
    }
    if (!sameRepo(read.manifest.project.repo, repo)) {
      throw new Failure(`${MANIFEST_FILE} at ${escapeText(repo)} is for another repository: ${escapeText(read.manifest.project.repo)}`);
    }
    tools.log(`rules: ${MANIFEST_FILE} and ${LOCK_FILE} from ${escapeText(branch)} at ${read.commit}`);
    return read;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const QUIET = { env: { GIT_TERMINAL_PROMPT: "0" } };

async function git(exec: Exec, what: string, args: readonly string[]): Promise<string> {
  const r = await exec("git", args, QUIET);
  if (r.code !== 0) throw new Failure(`can't ${what}: ${escapeText(firstLine(r.stderr))}`);
  return r.stdout;
}

async function defaultBranch(exec: Exec, url: string): Promise<string> {
  const out = await git(exec, `read ${escapeText(url)}`, ["ls-remote", "--symref", "--", url, "HEAD"]);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1];
  if (branch === undefined) throw new Failure(`${escapeText(url)} has no default branch`);
  return branch;
}

async function readBranch(exec: Exec, url: string, branch: string, keelsonVersion: string): Promise<Required<Rules>> {
  const where = `${escapeText(branch)} of ${escapeText(url)}`;
  await git(exec, `read ${where}`, ["fetch", "--quiet", "--depth", "1", "--no-tags", "--", url, `refs/heads/${branch}`]);
  const commit = (await git(exec, `read ${where}`, ["rev-parse", "FETCH_HEAD"])).trim();
  const file = (name: string) => git(exec, `read ${name} on ${where}`, ["cat-file", "blob", `${commit}:${name}`]);
  const manifest = validateManifest(await file(MANIFEST_FILE), keelsonVersion);
  if (!manifest.ok) throw new Failure(`${MANIFEST_FILE} on ${where} isn't valid: ${manifest.errors.map(escapeControls).join("; ")}`);
  const lock = validateLock(await file(LOCK_FILE));
  if (!lock.ok) throw new Failure(`${LOCK_FILE} on ${where} isn't valid: ${lock.errors.map(escapeControls).join("; ")}`);
  return { manifest: manifest.manifest, lock: lock.lock, commit };
}
