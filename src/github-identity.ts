// The owner's sign-in to GitHub (plan step 1.5, docs/credentials.md): one for each
// instance, through the project's GitHub App, limited to the project's repository and
// checked to be. It is kept on the owner's machine with what renewing it takes, and
// renewed when its token has run out.
//
// The model key isn't part of what is kept: it is read again at every command
// (src/model-key.ts).
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseRepo } from "./broker.ts";
import { SignInAgain, type GitHub, type Token } from "./github.ts";
import type { Identity, Owner, SignIn } from "./identity.ts";
import type { Credential, Credentials } from "./keeper.ts";
import { escapeText } from "./schema.ts";
import type { SecretStore } from "./secret-store.ts";
import { Failure, message } from "./tools.ts";

export type GitHubIdentity = Required<Identity>;

// What is kept for an instance.
interface Kept {
  version: 1;
  owner: Owner;
  repo: string;
  repository_id: number;
  client_id: string;
  access: Required<Credential>;
  refresh: Required<Credential>;
  // The access token was renewed, and the instance's keeper hasn't been given it yet.
  owed?: true;
}

// A token this close to its end is renewed: a request in flight would outlive it.
const MARGIN_MS = 60_000;
const INDEX = "index.json";
const MOST_LASTING_MS = 7 * 3_600_000;
const REACH_TRIES = 3;
const REACH_WAIT_MS = 2000;

function readKept(text: string): Kept | undefined {
  try {
    const k = JSON.parse(text) as Partial<Kept> | null;
    const timed = (c: unknown): c is Required<Credential> => {
      const { value, expires_at } = (c ?? {}) as Partial<Credential>;
      return typeof value === "string" && value !== "" && typeof expires_at === "string" && !Number.isNaN(Date.parse(expires_at));
    };
    if (k === null || typeof k !== "object" || k.version !== 1 || typeof k.owner?.login !== "string" || !Number.isSafeInteger(k.owner.id)) return undefined;
    if (typeof k.repo !== "string" || !Number.isSafeInteger(k.repository_id) || typeof k.client_id !== "string" || !timed(k.access) || !timed(k.refresh)) return undefined;
    return k as Kept;
  } catch {
    return undefined;
  }
}

export function gitHubIdentity(options: {
  github: GitHub;
  store: SecretStore;
  // Where the list of kept sign-ins and the locks are. Nothing in it is a secret.
  directory: string;
  now: () => number;
  // Waits between two tries. A test's doesn't.
  sleep?: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
  modelKey: () => Promise<Credential | undefined>;
  // A name for the backend and engine in use, which an instance of another never has.
  engine: () => Promise<string>;
}): GitHubIdentity {
  const { github, store, directory, now, log } = options;
  const pause = options.sleep ?? ((ms: number) => wait(ms));
  // What each sign-in of this command needs kept, which a SignIn doesn't carry.
  const made = new WeakMap<SignIn, Omit<Kept, "owner" | "access">>();
  // One renewal at a time for an instance, in this process and across them.
  const queues = new Map<string, Promise<unknown>>();
  const renewedHere = new Set<string>();

  async function locked<T>(name: string, act: () => Promise<T>): Promise<T> {
    const before = queues.get(name) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => withFile(name, act));
    queues.set(name, mine);
    try {
      return await mine;
    } finally {
      if (queues.get(name) === mine) queues.delete(name);
    }
  }

  async function withFile<T>(name: string, act: () => Promise<T>): Promise<T> {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${name}.lock`);
    const mine = `${process.pid} ${randomBytes(8).toString("hex")}`;
    for (let tries = 0; ; tries++) {
      try {
        closeSync(openSync(path, "wx", 0o600));
        writeFileSync(path, mine);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Failure(`can't take the lock on the sign-in of ${name}: ${escapeText(message(e))}`);
        // Its holder is gone, or has had far longer than a renewal takes.
        if (!holderRuns(path) || tries >= 600) rmSync(path, { force: true });
        else await wait(100);
      }
    }
    try {
      return await act();
    } finally {
      // Not another command's, which took it from this one for being slow.
      let held: string | undefined;
      try {
        held = readFileSync(path, "utf8");
      } catch {
        held = undefined;
      }
      if (held === mine) rmSync(path, { force: true });
    }
  }

  function holderRuns(path: string): boolean {
    let pid: number;
    try {
      pid = Number(readFileSync(path, "utf8").split(" ")[0]);
    } catch {
      return false;
    }
    // Just made, and not yet written to.
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try {
      return process.kill(pid, 0);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  // Which instance each kept sign-in is for, where that instance is, and when it was kept.
  type Index = Record<string, { engine: string; at: number }>;

  // A list that can't be read as one (a write a power cut ended) is an empty one, and is
  // written again as that. What is lost: the sign-ins it listed are no longer deleted
  // when their instance is removed without Keelson (docs/credentials.md, "Residual
  // risks"). `down` still deletes its own.
  let restart = false;
  function readIndex(): Index {
    const path = join(directory, INDEX);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Failure(`can't read the list of sign-ins, ${escapeText(path)}: ${escapeText(message(e))}`);
    }
    try {
      const index = JSON.parse(text) as unknown;
      if (typeof index === "object" && index !== null && !Array.isArray(index)) return index as Index;
    } catch {
      // As below.
    }
    log(`the list of sign-ins, ${escapeText(path)}, couldn't be read as one, and is started again`);
    restart = true;
    return {};
  }

  const changeIndex = (change: (index: Index) => void) =>
    locked("index", async () => {
      const index = readIndex();
      change(index);
      const path = join(directory, INDEX);
      try {
        writeFileSync(`${path}.next`, `${JSON.stringify(index)}\n`, { mode: 0o600 });
        renameSync(`${path}.next`, path);
      } catch (e) {
        throw new Failure(`can't write the list of sign-ins, ${escapeText(path)}: ${escapeText(message(e))}`);
      }
    });

  // Why a token isn't one for this repository alone, or undefined when it is.
  function tooWide(reach: readonly number[], kept: Pick<Kept, "repo" | "repository_id" | "client_id">): string | undefined {
    const repo = parseRepo(kept.repo);
    const name = repo === undefined ? kept.repo : `${repo.owner}/${repo.name}`;
    if (reach.length === 1 && reach[0] === kept.repository_id) return undefined;
    if (reach.length === 0) return `the sign-in reaches no repository. Install the GitHub App ${kept.client_id} on ${name}, and sign in again`;
    if (reach.length === 1) return `the sign-in reaches another repository than ${name}`;
    return `the sign-in reaches ${reach.length} repositories, and must reach ${name} alone. GitHub didn't limit it: check that the GitHub App ${kept.client_id} is installed on ${name}`;
  }

  const expiredAt = (c: Required<Credential>, at: number) => Date.parse(c.expires_at) - at;

  // The access token as one that has run out, so that nothing uses it and the owner is
  // asked to sign in again.
  const spent = (access: Required<Credential>): Required<Credential> => ({ value: access.value, expires_at: new Date(Math.min(Date.parse(access.expires_at), now())).toISOString() });

  async function renew(instance: string, margin: number): Promise<Required<Credential> | undefined> {
    const text = await store.get(instance);
    const kept = text === undefined ? undefined : readKept(text);
    if (kept === undefined) return undefined;
    // Another command renewed it while this one waited.
    if (expiredAt(kept.access, now()) > margin) return kept.access;
    // One that is still good is used as it is when it can't be renewed.
    const asIs = () => (expiredAt(kept.access, now()) > MARGIN_MS ? kept.access : spent(kept.access));
    if (expiredAt(kept.refresh, now()) <= 0) return asIs();
    let token: Token;
    try {
      token = await github.refresh(kept.client_id, kept.refresh.value);
    } catch (e) {
      if (!(e instanceof SignInAgain)) log(`the GitHub sign-in of ${instance} wasn't renewed: ${message(e)}`);
      // GitHub's refusal ends the old token too. Anything else may have left it alone.
      return e instanceof SignInAgain ? spent(kept.access) : asIs();
    }
    // The old refresh token is dead from here on, so the new one is kept at once,
    // whatever follows: an interrupt, or a command that stops waiting for this one.
    await store.set(instance, JSON.stringify({ ...kept, access: spent(kept.access), refresh: token.refresh } satisfies Kept));
    // What it reaches is asked more than once: the old token is dead, so an answer that
    // didn't come would cost the owner a new sign-in.
    let why: string | undefined;
    for (let tries = 1; ; tries++) {
      try {
        why = tooWide(await github.reach(token.access.value), kept);
        break;
      } catch (e) {
        why = message(e);
        if (tries === REACH_TRIES) break;
        log(`asking GitHub again what the renewed sign-in of ${instance} reaches: ${why}`);
        await pause(REACH_WAIT_MS);
      }
    }
    // A token that reaches too much goes nowhere: not to the keeper, and not into the
    // store. Only its refresh token is kept, since the old one is dead.
    const access = why === undefined ? token.access : spent(kept.access);
    // A command that stopped waiting may have renewed again: then this one's token is
    // dead, and what that command kept stands.
    const since = await store.get(instance).then((text) => (text === undefined ? undefined : readKept(text)));
    if (since?.refresh.value !== token.refresh.value) {
      if (since === undefined) return undefined;
      return expiredAt(since.access, now()) > MARGIN_MS ? since.access : spent(since.access);
    }
    await store.set(instance, JSON.stringify({ ...kept, access, refresh: token.refresh, ...(why === undefined ? { owed: true } : {}) } satisfies Kept));
    if (why !== undefined) log(`the renewed GitHub sign-in of ${instance} isn't used: ${why}`);
    else renewedHere.add(instance);
    return access;
  }

  return {
    async signIn({ repo: url, clientId, repositoryId, githubOnly }, signal) {
      if (clientId === undefined) throw new Failure("this project's keelson.yaml names no GitHub App to sign in through. Add github.app_client_id (docs/manifest.md)");
      const repo = parseRepo(url);
      if (repo === undefined) throw new Failure(`${escapeText(url)} isn't a repository on GitHub`);
      const name = `${repo.owner}/${repo.name}`;
      // The limit is set by the repository's number. GitHub gives a private repository's
      // only to someone signed in, so the manifest gives that one.
      let id = repositoryId;
      if (id === undefined) {
        const found = await github.repository(repo);
        if (found === undefined) {
          throw new Failure(`GitHub shows no repository ${name} to someone who hasn't signed in. If it is private, add its number to keelson.yaml as github.repository_id: gh api repos/${name} --jq .id prints it`);
        }
        id = found.id;
      }
      const code = await github.requestCode(clientId);
      log(`To sign in to GitHub for ${name}, open ${code.verificationUri} and enter the code ${code.userCode}`);
      const token = await github.waitForToken(clientId, code, id, signal);
      const owner = await github.user(token.access.value);
      if (repositoryId !== undefined) {
        // The manifest's number may be another repository's, which the token is then limited to.
        const found = await github.repository(repo, token.access.value);
        if (found === undefined) throw new Failure(`GitHub shows your account no repository ${name}`);
        if (found.id !== repositoryId) throw new Failure(`github.repository_id in keelson.yaml is ${repositoryId}, and ${name} is number ${found.id} on GitHub`);
      }
      const kept = { version: 1 as const, repo: url, repository_id: id, client_id: clientId, refresh: token.refresh };
      const why = tooWide(await github.reach(token.access.value), kept);
      if (why !== undefined) throw new Failure(why);
      const signed: SignIn = { owner, credentials: { github: token.access, model: githubOnly === true ? null : ((await options.modelKey()) ?? null) } };
      made.set(signed, kept);
      return signed;
    },

    async keep(instance, signIn) {
      const kept = made.get(signIn);
      const access = signIn.credentials.github;
      if (kept === undefined || access === null || access.expires_at === undefined) throw new Failure(`what was to be kept for ${instance} isn't a sign-in this command made`);
      await store.set(instance, JSON.stringify({ ...kept, owner: signIn.owner, access: { value: access.value, expires_at: access.expires_at } } satisfies Kept));
      const engine = await options.engine();
      await changeIndex((index) => void (index[instance] = { engine, at: now() }));
    },

    async stored(instance, need = {}): Promise<Credentials | undefined> {
      const text = await store.get(instance);
      const kept = text === undefined ? undefined : readKept(text);
      if (kept === undefined) return undefined;
      if (need.proof === true) return { github: kept.access, model: null };
      // A renewal by an earlier command that never reached the keeper.
      if (kept.owed === true) renewedHere.add(instance);
      // No more than a token's life allows: one just renewed has under eight hours.
      const margin = Math.min(Math.max(need.lasting ?? 0, MARGIN_MS), MOST_LASTING_MS);
      const github = expiredAt(kept.access, now()) > margin ? kept.access : await locked(instance, () => renew(instance, margin));
      if (github === undefined) return undefined;
      return { github, model: (await options.modelKey()) ?? null };
    },

    renewed: (instance) => renewedHere.has(instance),

    async handed(instance, token) {
      if (!renewedHere.has(instance)) return;
      await locked(instance, async () => {
        const text = await store.get(instance);
        const kept = text === undefined ? undefined : readKept(text);
        // Another command renewed it since: the keeper has an older one, and the newer
        // is still owed.
        if (kept?.owed === true && kept.access.value !== token) return;
        renewedHere.delete(instance);
        if (kept?.owed !== true) return;
        const { owed: _, ...rest } = kept;
        await store.set(instance, JSON.stringify(rest satisfies Kept));
      });
    },

    async forget(instance) {
      await store.delete(instance);
      await changeIndex((index) => void delete index[instance]);
    },

    async sweep(present, asOf) {
      try {
        const engine = await options.engine();
        const index = readIndex();
        if (restart) await changeIndex(() => (restart = false));
        const gone = Object.entries(index).filter(([id, at]) => at?.engine === engine && typeof at.at === "number" && at.at < asOf && !present.includes(id));
        for (const [id] of gone) {
          await store.delete(id);
          await changeIndex((index) => void delete index[id]);
        }
      } catch (e) {
        log(`sign-ins of removed instances weren't looked for: ${escapeText(message(e))}`);
      }
    },
  };
}
