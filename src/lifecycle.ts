// The life of an instance (plan steps 1.3, 1.4, 1.6 and 1.8): up, resume, list, attach, run
// and down. It decides what happens and in what order, and has it logged; the backend
// does it.
import { randomBytes } from "node:crypto";
import { COPIES, type Backend, type Group, type Labels, type PartState } from "./backend.ts";
import { GH_SOCKET, instanceEnv, keeperEnv } from "./broker.ts";
import { RELAY_COMMAND, TOOLBOX, WORKSPACE } from "./image.ts";
import type { Owner, Identity, LastOwner, SignIn, SignInRequest } from "./identity.ts";
import type { LifecycleAction } from "./event-log.ts";
import { EventWriter, missingMark, TAIL_BYTES, type NewEvent } from "./event-writer.ts";
import { EVENT_LOG, EVENTS_DIRECTORY, expired, KEEPER_COMMAND, NOT_REACHED, type Credential, type CredentialName, type Credentials, type KeeperStatus } from "./keeper.ts";
import { checkLock, instanceImages } from "./refresh.ts";
import { MANIFEST_FILE, sameRepo, type Rules } from "./rules.ts";
import { findWork, holdsWork, keepWork, readWork, restoreWork, savedWork, workPrefix, type LeftOut, type SavedWork } from "./saved-work.ts";
import { escapeText } from "./schema.ts";
import { endSessions, hasSessions, measureContext, openSession, readOutcome, restoreSessions, runLimits, runTask, savedContext, saveContext, saveSessions, sessionDirectory, sessionPrefix, SHELL, skipFirstStart, type Outcome } from "./session.ts";
import { validKey, type StateStore } from "./state-store.ts";
import { Failure, firstLine, type Tools } from "./tools.ts";

export interface Context {
  backend: Backend;
  identity: Identity;
  store: StateStore;
  lastOwner: LastOwner;
  tools: Tools;
  keelsonRoot: string;
  keelsonVersion: string;
  now(): Date;
  sleep(ms: number): Promise<void>;
  // Aborted when the owner interrupts the command.
  signal?: AbortSignal;
  // Where GitHub is, for a test's stand-in. Without it, GitHub's own addresses.
  github?: { web: string; api: string };
  // Reads the owner's model key where they keep it: for a keeper about to be unlocked, and
  // for nothing else. It can fail (a password manager that is locked), and looking at an
  // instance or removing one doesn't need it. Without it, the sign-in's credentials are all.
  modelKey?: () => Promise<Credential | null>;
}

export type Status = "running" | "locked" | "unguarded" | "paused" | "stopped";

export interface Instance {
  group: Group;
  status: Status;
  // For "locked": what the keeper needs from the owner.
  locked: CredentialName[];
  // For "unguarded": why its agent's container couldn't be stopped, if it couldn't.
  problem?: string;
  // Why its keeper can't write its event log, when it can't. Nothing new runs in it then.
  unlogged?: string;
  // The size of its starting context in tokens, if it was measured.
  context?: number;
}

// The branch an instance's work goes on.
export const workBranch = (id: string) => `keelson/${id}`;

// An instance's event log is under this, with nothing of another's.
export const eventsPrefix = ({ ownerId, project, instance }: Labels) => `${ownerId}/${project}/events/${instance}/`;

// The keeper can't have been given what was sent to it.
class NotReached extends Failure {}

// Puts an event in the instance's log. Its keeper writes it while it runs; the CLI does
// for an instance that has none running, so a log has one writer at a time.
async function record(labels: Labels, event: NewEvent, by: "keeper" | "store", ctx: Context): Promise<void> {
  const { instance, owner } = labels;
  if (by === "keeper") {
    const r = await ctx.backend.exec(instance, "keeper", [...KEEPER_COMMAND, "log"], JSON.stringify(event));
    if (r.stderr.includes("unknown command: log")) {
      throw new Failure(`${instance} was made by a Keelson that kept no event log, and this one can't run it. Its files can be copied out with docker cp keelson-${instance}-agent:${WORKSPACE} <directory>`);
    }
    if (r.code !== 0) {
      const why = `can't write to the event log of ${instance}: ${escapeText(firstLine(r.stderr || r.stdout))}`;
      // Docker's words for a container that isn't up, and for one that stopped just then
      // (the last from its source: not seen here).
      throw r.code === NOT_REACHED || /^(Error response from daemon: .*(not running|restarting|paused)|OCI runtime exec failed: )/i.test(r.stderr) ? new NotReached(why) : new Failure(why);
    }
    return;
  }
  const key = `${eventsPrefix(labels)}${EVENT_LOG}`;
  const end = {
    tail: async () => ((await ctx.store.get(key)) ?? Buffer.alloc(0)).subarray(-TAIL_BYTES),
    append: (bytes: Buffer) => ctx.store.append(key, bytes),
    missing: async () => String((await ctx.store.get(missingMark(key))) ?? "0") === "1",
    // Deleted, not written: a keeper with another user than this one makes its own.
    setMissing: async (missing: boolean) => (missing ? undefined : ctx.store.delete(missingMark(key))),
  };
  try {
    await new EventWriter({ instance, owner }, end, ctx.now).write([event]);
  } catch (e) {
    throw new Failure(`can't write to the event log of ${escapeText(instance)}: ${text(e)}`);
  }
}

// The same for what has happened already: the command says so and goes on.
const note = (labels: Labels, event: NewEvent, by: "keeper" | "store", ctx: Context) => record(labels, event, by, ctx).catch(logged(ctx));

// The same for the end of something long: the keeper may have stopped, or be on its way
// back from a crash, since it began.
async function noteEnd(labels: Labels, event: NewEvent, ctx: Context): Promise<void> {
  try {
    for (let tries = 0; ; tries++) {
      const keeper = (await ctx.backend.list()).find((g) => g.labels.instance === labels.instance)?.parts.keeper;
      if (keeper !== "running" && keeper !== "restarting") return await note(labels, event, "store", ctx);
      try {
        return await record(labels, event, "keeper", ctx);
      } catch (e) {
        // Any other failure may have come after the keeper took it, and it would be logged
        // twice.
        if (!(e instanceof NotReached) || tries === 10) throw e;
      }
      await ctx.sleep(WAIT_MS);
    }
  } catch (e) {
    logged(ctx)(e);
  }
}

const failed = (action: LifecycleAction, e: unknown): NewEvent => ({ type: "lifecycle", action, status: "failed", reason: text(e) || "no reason was given" });

// Removes an instance and logs that, or that it couldn't be.
async function destroy(labels: Labels, ctx: Context, reason?: string): Promise<void> {
  const { instance: id } = labels;
  try {
    await ctx.backend.destroy(id);
  } catch (e) {
    // The keeper may be among what is left.
    const keeper = await ctx.backend.list().then((groups) => groups.find((g) => g.labels.instance === id)?.parts.keeper, () => undefined);
    await note(labels, failed("destroy", e), keeper === "running" ? "keeper" : "store", ctx);
    throw e;
  }
  await note(labels, { type: "lifecycle", action: "destroy", status: "ok", ...(reason === undefined ? {} : { reason }) }, "store", ctx);
}

// Signs the owner in: of the instance or the saved work that `of` is about, if it is given.
// Only then is it remembered who that was, for the commands on saved work: the wrong
// account would hide the owner's.
async function signIn(request: SignInRequest, of: Labels | undefined, ctx: Context): Promise<SignIn> {
  const signed = await ctx.identity.signIn(request, ctx.signal);
  if (of !== undefined) checkOwner(of, signed);
  remember(signed.owner, ctx);
  return signed;
}

const ownerOf = ({ owner, ownerId }: Labels): Owner => ({ login: owner, id: Number(ownerId) });

// Not worth failing most commands for: one that removes an instance may be what frees the disk.
function remember(owner: Owner, ctx: Context): void {
  try {
    ctx.lastOwner.write(owner);
  } catch (e) {
    logged(ctx)(e);
  }
}

// Signs the owner in for a keeper about to be unlocked, and returns what it is handed. The
// model key is read first: one that can't be read then costs the owner no sign-in, and
// none is kept that the keeper was never given.
async function signInToUse(request: SignInRequest, of: Labels | undefined, ctx: Context): Promise<{ signed: SignIn; credentials: Credentials }> {
  const model = await ctx.modelKey?.();
  const signed = await signIn(request, of, ctx);
  return { signed, credentials: model === undefined ? signed.credentials : { ...signed.credentials, model } };
}

function interrupted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Failure("interrupted");
}

// Makes an instance and returns its labels, with a removed one's saved work in it if that
// is given. Whatever a failure or an interrupt leaves half made is removed.
//
// `given` is the rules, or what reads them once the owner has signed in: a private
// repository's can't be read before. The sign-in is then for what `request` says, and
// the rules must say the same.
export async function up(given: Rules | RulesAfterSignIn, options: { sourceDir?: string; work?: SavedWork }, ctx: Context): Promise<Labels> {
  const { backend, identity, signal } = ctx;
  const { sourceDir, work } = options;
  const platform = await backend.platform();
  const early = "read" in given ? await signInToUse(given.request, work?.labels, ctx) : undefined;
  const rules = "read" in given ? await given.read(early?.credentials.github?.value) : given;
  const { manifest, lock } = rules;
  checkLock(manifest, lock, platform);
  if (work !== undefined && !sameRepo(manifest.project.repo, work.labels.repo)) {
    throw new Failure(`the saved work of ${work.labels.instance} is for ${escapeText(work.labels.repo)}, and this manifest for ${escapeText(manifest.project.repo)}`);
  }
  const githubApp = manifest.github?.app_client_id;
  const githubRepository = manifest.github?.repository_id;
  const request = { repo: manifest.project.repo, ...(githubApp === undefined ? {} : { clientId: githubApp }), ...(githubRepository === undefined ? {} : { repositoryId: githubRepository }) };
  if ("read" in given && !(sameRepo(request.repo, given.request.repo) && request.clientId === given.request.clientId && request.repositoryId === given.request.repositoryId)) {
    // The sign-in was limited by what the instance's labels said, which isn't the base branch's word.
    throw new Failure(`${MANIFEST_FILE} on the base branch names another repository or GitHub App than you signed in for. Run keelson up with the path of the checkout's ${MANIFEST_FILE}`);
  }
  const { signed, credentials } = early ?? (await signInToUse(request, work?.labels, ctx));
  interrupted(signal);

  const id = `${manifest.project.name}-${randomBytes(4).toString("hex")}`;
  // Set once there may be something of it.
  let made: Labels | undefined;
  try {
    const labels = {
      instance: id,
      owner: signed.owner.login,
      ownerId: String(signed.owner.id),
      project: manifest.project.name,
      repo: manifest.project.repo,
      created: ctx.now().toISOString(),
      version: ctx.keelsonVersion,
      runMaxTurns: String(manifest.limits.run.max_turns),
      runMaxTime: manifest.limits.run.max_time,
      githubApp: githubApp ?? "",
      githubRepository: githubRepository === undefined ? "" : String(githubRepository),
    };
    // The rules are the base branch's as it is now, and the code is what the work was
    // done on: a later base is the agent's to merge, not something to find changed.
    const from = work === undefined ? rules : { ...rules, commit: work.labels.commit };
    const token = signed.credentials.github?.value;
    const images = await instanceImages({ ...from, ...(sourceDir === undefined ? {} : { sourceDir }), platform, labels, keelsonRoot: ctx.keelsonRoot, ...(token === undefined ? {} : { token }) }, ctx.tools).catch((e: unknown) => {
      // One with submodules can't be moved to another commit, and a new build doesn't help.
      if (!(e instanceof Failure) || work === undefined || lock.source.commit === work.labels.commit) throw e;
      throw new Failure(`${e.message}. The saved work of ${work.labels.instance} started from ${work.labels.commit}, and keelson.lock is for ${lock.source.commit}. If that is why, check out a keelson.yaml and keelson.lock that were for that commit, and name them: keelson up --resume ${work.labels.instance} <manifest>`);
    });
    interrupted(signal);
    if (work !== undefined && images.commit !== work.labels.commit) {
      throw new Failure(`the saved work of ${work.labels.instance} started from ${work.labels.commit}, and ${escapeText(sourceDir ?? manifest.project.repo)} is at ${images.commit}. Check that commit out there first`);
    }
    made = { ...labels, commit: images.commit };
    const mount = { ...(await ctx.store.mount(eventsPrefix(made))), target: EVENTS_DIRECTORY };
    // The owner's key goes where the project says. It is the owner's to know, before the
    // keeper is handed it.
    const { endpoint } = manifest.agent.model;
    if (endpoint !== "default") ctx.tools.log(`model requests from this instance, with your model key, go to ${escapeText(endpoint)}: this project's keelson.yaml says so`);
    await backend.create({
      labels: made, image: images.image, keeper: images.keeper, cpu: manifest.limits.cpu, memory: manifest.limits.memory, mount,
      command: RELAY_COMMAND, env: instanceEnv(manifest.project.repo), keeperEnv: keeperEnv(manifest.project.repo, manifest.agent.model.endpoint, ctx.github),
    });
    interrupted(signal);
    await identity.keep(id, signed);
    // The keeper first: the agent's container never runs without one, nor before the log
    // has its first line.
    await startKeeper(id, credentials, ctx);
    const digest = images.image.slice(images.image.lastIndexOf("@") + 1);
    await record(made, { type: "lifecycle", action: "create", status: "ok", project: made.project, backend: "docker", image: digest, keelson: made.version }, "keeper", ctx);
    await backend.start(id, "agent");
    await record(made, { type: "lifecycle", action: "start", status: "ok" }, "keeper", ctx);
    interrupted(signal);
    await checkRelay(id, ctx);
    const r = await backend.exec(id, "agent", ["git", "-C", WORKSPACE, "switch", "--quiet", "--create", workBranch(id)]);
    if (r.code !== 0) throw new Failure(`can't create the work branch: ${escapeText(firstLine(r.stderr))}`);
    interrupted(signal);
    if (work !== undefined) {
      await restoreWork(work, id, workBranch(id), backend, ctx.store);
      await restoreSessions(work.labels, id, backend, ctx.store);
      await record(made, { type: "lifecycle", action: "restore_work", status: "ok", reason: `from ${work.labels.instance}` }, "keeper", ctx);
      interrupted(signal);
    }
    await firstContext(made, manifest.agent.context_budget_tokens, ctx);
    return made;
  } catch (e) {
    ctx.tools.log(`up didn't finish: removing what it made of ${id}`);
    try {
      // The image it was to start from may be there, with nothing to log about.
      if (made === undefined) await backend.destroy(id);
      else await destroy(made, ctx, `up didn't finish: ${text(e)}`);
      await identity.forget(id);
    } catch (left) {
      // The first problem is the one to fix; the second is what is left to clean up.
      throw new Failure(`${text(e)}\nkeelson: ${text(left)}. Run keelson down ${id}`);
    }
    throw e;
  }
}

// The container's first process listens for `gh` within a moment of its start. An
// instance works without it, so one that doesn't is said and isn't fatal: it can't where
// the image's own user isn't root, until plan step 3.6 gives that process a user of its own.
async function checkRelay(id: string, ctx: Context): Promise<void> {
  for (let tries = 0; tries < 10; tries++) {
    if ((await ctx.backend.exec(id, "agent", [TOOLBOX, "sh", "-c", `[ -S ${GH_SOCKET} ]`, "keelson-relay"])).code === 0) return;
    await ctx.sleep(WAIT_MS);
  }
  ctx.tools.log(`gh can't reach GitHub from ${id}: nothing listens at ${GH_SOCKET}. docker logs keelson-${id}-agent says why`);
}

// Readies Claude Code for its first session and measures what one starts with. An
// instance works without the figure, so failing to get it is said and isn't fatal.
async function firstContext(labels: Labels, budget: number | undefined, ctx: Context): Promise<void> {
  const { instance: id } = labels;
  await skipFirstStart(id, ctx.backend);
  const tokens = await measureContext(id, ctx.backend);
  interrupted(ctx.signal);
  if (tokens === undefined) return ctx.tools.log("Claude Code didn't say how large a session's starting context is");
  ctx.tools.log(`a session starts with about ${tokens} tokens of context`);
  if (budget !== undefined && tokens > budget) ctx.tools.log(`that is over the manifest's agent.context_budget_tokens (${budget})`);
  await saveContext(labels, tokens, ctx.store).catch(logged(ctx));
}

// For something worth doing that isn't worth failing the command for.
const logged = (ctx: Context) => (e: unknown) => {
  if (!(e instanceof Failure)) throw e;
  ctx.tools.log(e.message);
};

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function startKeeper(id: string, credentials: Credentials, ctx: Context): Promise<void> {
  await ctx.backend.start(id, "keeper");
  await unlock(id, credentials, ctx);
}

// Asks a running keeper for its status, or returns undefined if it doesn't answer.
async function keeperStatus(id: string, ctx: Context): Promise<KeeperStatus | undefined> {
  const r = await ctx.backend.exec(id, "keeper", [...KEEPER_COMMAND, "status"]);
  if (r.code !== 0) return undefined;
  try {
    const { locked, unlogged } = JSON.parse(r.stdout) as KeeperStatus;
    return Array.isArray(locked) ? { locked, ...(unlogged === undefined ? {} : { unlogged }) } : undefined;
  } catch {
    return undefined;
  }
}

// What a keeper is handed: the sign-in, and the model key as it is now.
async function withModelKey(credentials: Credentials, ctx: Context): Promise<Credentials> {
  return ctx.modelKey === undefined ? credentials : { ...credentials, model: await ctx.modelKey() };
}

const TRIES = 50;
const WAIT_MS = 200;

// Hands a keeper its credentials, on its input and nowhere else, once it answers.
async function unlock(id: string, credentials: Credentials, ctx: Context): Promise<void> {
  for (let tries = 0; (await keeperStatus(id, ctx)) === undefined; tries++) {
    interrupted(ctx.signal);
    if (tries === TRIES) throw new Failure(`the keeper of ${id} doesn't answer`);
    await ctx.sleep(WAIT_MS);
  }
  const r = await ctx.backend.exec(id, "keeper", [...KEEPER_COMMAND, "unlock"], JSON.stringify(credentials));
  const status = r.code === 0 ? await keeperStatus(id, ctx) : undefined;
  if (status === undefined || status.locked.length > 0) {
    throw new Failure(`the keeper of ${id} is still locked after it was handed its credentials. Sign in again`);
  }
  if (status.unlogged !== undefined) throw new Failure(cantLog(id, status.unlogged));
  await ctx.identity.handed?.(id, credentials.github?.value);
}

// A terminal session has no limit: the token is renewed when under an hour of it is left.
const ATTACH_LASTING_MS = 3_600_000;

const cantLog = (id: string, why: string) => `the event log of ${id} can't be written, so nothing new runs in it: ${escapeText(why)}`;

const ended = (agent: PartState) => agent === "stopped" || agent === "created" || agent === "missing";

// Every instance there is anything of, as the backend has it now. An agent's container
// found without a running keeper is stopped here, so every command that looks at
// instances does it (docs/architecture.md, "What notices a dead keeper").
async function inspect(ctx: Context): Promise<Instance[]> {
  const asOf = ctx.now().getTime();
  let groups = await ctx.backend.list();
  await ctx.identity.sweep?.(groups.map((g) => g.labels.instance), asOf);
  // A keeper that crashed is back within a moment.
  const restarting = () => groups.some((g) => g.parts.keeper === "restarting");
  for (let tries = 0; restarting() && tries < 10; tries++) {
    await ctx.sleep(WAIT_MS);
    groups = await ctx.backend.list();
  }
  const instances: Instance[] = [];
  for (const group of groups) {
    const { agent, keeper } = group.parts;
    const id = group.labels.instance;
    if (ended(agent)) {
      instances.push({ group, status: "stopped", locked: [] });
    } else if (keeper !== "running") {
      const instance: Instance = { group, status: "unguarded", locked: [] };
      try {
        await ctx.backend.stop(id, "agent");
        instance.group = { ...group, parts: { ...group.parts, agent: "stopped" } };
        await note(group.labels, { type: "lifecycle", action: "stop", status: "ok", reason: "its keeper wasn't running" }, "store", ctx);
      } catch (e) {
        // The commands on this instance say so. The others still work.
        if (!(e instanceof Failure)) throw e;
        // It may have ended by itself, or been removed by another command.
        const now = (await ctx.backend.list()).find((g) => g.labels.instance === id);
        if (now === undefined) continue;
        instance.group = now;
        if (!ended(now.parts.agent)) {
          instance.problem = `${id} has no running keeper, and its agent's container couldn't be stopped: ${e.message}. Run keelson list to try again`;
          ctx.tools.log(instance.problem);
        }
      }
      instances.push(instance);
    } else if (agent === "paused") {
      instances.push({ group, status: "paused", locked: [] });
    } else {
      // One that doesn't answer holds nothing anyone can use.
      const { locked, unlogged }: KeeperStatus = (await keeperStatus(id, ctx)) ?? { locked: ["github", "model"] };
      instances.push({ group, status: locked.length > 0 ? "locked" : "running", locked, ...(unlogged === undefined ? {} : { unlogged }) });
    }
  }
  return instances;
}

// Lists every instance, handing a locked one its credentials back when this machine
// holds them.
export async function list(ctx: Context): Promise<Instance[]> {
  const instances = await inspect(ctx);
  for (const instance of instances) {
    // Labels that aren't Keelson's own can name nothing in the store.
    const context = await savedContext(instance.group.labels, ctx.store).catch(() => undefined);
    if (context !== undefined) instance.context = context;
    if (instance.unlogged !== undefined) {
      ctx.tools.log(cantLog(instance.group.labels.instance, instance.unlogged));
      continue;
    }
    if (instance.status !== "locked") continue;
    const { instance: id } = instance.group.labels;
    try {
      // A store that can't be read is one instance's trouble too.
      const credentials = await ctx.identity.stored(id);
      if (credentials === undefined) continue;
      await unlock(id, await withModelKey(credentials, ctx), ctx);
      instance.status = "running";
      instance.locked = [];
    } catch (e) {
      // It is shown as locked, and the others are still listed.
      if (!(e instanceof Failure)) throw e;
      ctx.tools.log(e.message);
    }
  }
  return instances;
}

export class NoInstance extends Failure {}

async function find(id: string, ctx: Context): Promise<Instance> {
  const instance = (await inspect(ctx)).find((i) => i.group.labels.instance === id);
  if (instance === undefined) throw new NoInstance(`there is no instance ${escapeText(id)}. keelson list shows them`);
  return instance;
}

// The instance's credentials, for its owner only: from this machine's store, or by
// signing in again as the account that made it. Ones that expired still prove who the
// owner is, which is all `down` needs; to use the instance, the owner signs in again.
// `renewed` says they did.
// `lasting` is how long the GitHub token must still be good for.
// The model key is with them when the keeper is about to be handed them, and only then.
async function authorize({ group, status }: Instance, ctx: Context, use = true, lasting = 0): Promise<{ credentials: Credentials; renewed: boolean }> {
  const { instance: id } = group.labels;
  const stored = await ctx.identity.stored(id, use ? { lasting } : { proof: true });
  if (stored !== undefined && !(use && expired(stored, ctx.now().getTime()).length > 0)) {
    // What `down` saves is looked for under who used Keelson last.
    remember(ownerOf(group.labels), ctx);
    const renewed = ctx.identity.renewed?.(id) ?? false;
    return { credentials: use && (renewed || status !== "running") ? await withModelKey(stored, ctx) : stored, renewed };
  }
  const request = signInFor(group.labels);
  const { signed, credentials } = use ? await signInToUse(request, group.labels, ctx) : await signIn(request, group.labels, ctx).then((s) => ({ signed: s, credentials: s.credentials }));
  await ctx.identity.keep(id, signed);
  return { credentials, renewed: true };
}

export interface RulesAfterSignIn {
  request: SignInRequest;
  // `token` is the sign-in's, when it gave one.
  read(token: string | undefined): Promise<Rules>;
}

// What signing in again for an instance takes, from its labels. They are anyone's to
// write who can reach Docker, so only the manifest's own shapes are taken.
export function signInFor({ repo, githubApp, githubRepository }: Labels): SignInRequest {
  const repositoryId = /^[1-9][0-9]{0,15}$/.test(githubRepository) ? Number(githubRepository) : undefined;
  return {
    repo,
    ...(/^Iv[0-9A-Za-z.]{10,40}$/.test(githubApp) ? { clientId: githubApp } : {}),
    ...(repositoryId !== undefined && Number.isSafeInteger(repositoryId) ? { repositoryId } : {}),
  };
}

function checkOwner({ instance, owner, ownerId }: Labels, { owner: signed }: SignIn): void {
  if (String(signed.id) !== ownerId) throw new Failure(`${instance} belongs to ${escapeText(owner)}, and you signed in as ${escapeText(signed.login)}`);
}

// Starts a stopped or paused instance again, with every file in it as it was.
export async function resume(id: string, ctx: Context): Promise<void> {
  const instance = await find(id, ctx);
  const { group, status } = instance;
  if (instance.problem !== undefined) throw new Failure(instance.problem);
  if (status === "running" || status === "locked") throw new Failure(`${id} is already running`);
  if (group.parts.agent !== "stopped" && status !== "unguarded" && status !== "paused") throw new Failure(`${id} was never finished. Remove it with keelson down ${id}`);
  if (group.parts.keeper === "missing") throw new Failure(`${id} has lost its keeper and can't be started safely. Remove it with keelson down ${id}`);
  const { credentials } = await authorize(instance, ctx);
  try {
    // Docker won't start a paused container. Stopping one works, and a keeper that is
    // started again is handed its credentials again in any case.
    if (status === "paused") await ctx.backend.stop(id, "agent");
    if (group.parts.keeper === "paused") await ctx.backend.stop(id, "keeper");
    await startKeeper(id, credentials, ctx);
    await ctx.backend.start(id, "agent");
    interrupted(ctx.signal);
    await record(group.labels, { type: "lifecycle", action: "resume", status: "ok" }, "keeper", ctx);
  } catch (e) {
    // Nothing half started is left running, and nothing is removed: the owner's work
    // is in it.
    for (const part of ["agent", "keeper"] as const) await ctx.backend.stop(id, part).catch(() => {});
    await note(group.labels, failed("resume", e), "store", ctx);
    throw e;
  }
}

// An instance its owner can use now, unlocked if it has to be.
async function usable(id: string, ctx: Context, lasting: (labels: Labels) => number): Promise<Instance> {
  const instance = await find(id, ctx);
  const again = `Start it with keelson up --resume ${id}`;
  if (instance.problem !== undefined) throw new Failure(instance.problem);
  if (instance.status === "unguarded") throw new Failure(`${id} had no running keeper, so it was stopped. ${again}`);
  if (instance.status === "stopped" || instance.status === "paused") throw new Failure(`${id} is ${instance.status}. ${again}`);
  if (instance.unlogged !== undefined) throw new Failure(cantLog(id, instance.unlogged));
  const { credentials, renewed } = await authorize(instance, ctx, true, lasting(instance.group.labels));
  // A keeper that isn't locked keeps what it has, which can be newer than this
  // machine's copy: the owner may have signed in from another one.
  if (instance.status === "locked" || renewed) await unlock(id, credentials, ctx);
  return instance;
}

// Opens the owner's terminal in the instance, on its latest conversation, a new one or a
// shell. Returns the exit code of what ran.
export async function attach(id: string, options: { shell: boolean; fresh: boolean }, ctx: Context): Promise<number> {
  const { group } = await usable(id, ctx, () => ATTACH_LASTING_MS);
  const code = await ctx.backend.attach(id, "agent", options.shell ? SHELL : openSession(options.fresh));
  await saveSessions(group.labels, ctx.backend, ctx.store).catch(logged(ctx));
  return code;
}

// Runs one task with nobody watching, and returns when it has ended.
export async function run(id: string, task: string, options: { resume: boolean }, ctx: Context): Promise<Outcome> {
  // The GitHub token should outlast the run, which nothing renews it during.
  const { group } = await usable(id, ctx, (labels) => runLimits(labels).maxSeconds * 1000);
  const limits = runLimits(group.labels);
  // Docker's command ends at an interrupt, and what it started in the instance doesn't.
  let ending: Promise<unknown> | undefined;
  const end = () => (ending ??= ctx.backend.exec(id, "agent", endSessions()));
  interrupted(ctx.signal);
  ctx.signal?.addEventListener("abort", end, { once: true });
  const started = ctx.now().getTime();
  const r = await ctx.backend.exec(id, "agent", runTask(limits, options.resume), task);
  ctx.signal?.removeEventListener("abort", end);
  await ending;
  const outcome = readOutcome(r, (ctx.now().getTime() - started) / 1000, limits);
  const event = runEvent(outcome, ctx.signal?.aborted === true);
  if (event !== undefined) await noteEnd(group.labels, event, ctx);
  await saveSessions(group.labels, ctx.backend, ctx.store).catch(logged(ctx));
  interrupted(ctx.signal);
  return outcome;
}

// How a run ended, for the log. One that never began has no line. What it says is by
// Keelson: the agent's own words stay out.
function runEvent(outcome: Outcome, interrupt: boolean): NewEvent | undefined {
  const finished = (status: "ok" | "failed" | "stopped_at_limit", reason?: string): NewEvent => ({
    type: "outcome", kind: "run_finished", status, ...(reason === undefined ? {} : { reason }), ...(outcome.kind === "ended" && outcome.session !== undefined ? { session: outcome.session } : {}),
  });
  if (outcome.kind === "busy" || outcome.kind === "no-conversation") return undefined;
  if (interrupt) return finished("failed", "its owner interrupted it");
  switch (outcome.kind) {
    case "time":
      return finished("stopped_at_limit", "limits.run.max_time");
    case "stopped":
      return finished("failed", "it was ended before it finished");
    case "failed":
      return finished("failed", "Claude Code didn't report a result");
    case "ended":
      return outcome.turns ? finished("stopped_at_limit", "limits.run.max_turns") : finished(outcome.ok ? "ok" : "failed");
  }
}

// Removes an instance, once its work and conversations are saved. Returns what was saved,
// or undefined when there was nothing to save.
export async function down(id: string, options: { discard: boolean }, ctx: Context): Promise<SavedWork | undefined> {
  let instance: Instance;
  try {
    instance = await find(id, ctx);
  } catch (e) {
    if (!(e instanceof NoInstance)) throw e;
    await downSaved(id, options.discard, e, ctx);
    return undefined;
  }
  const { labels } = instance.group;
  // A group with no owner (something else's object with Keelson's label, or one whose
  // other labels were lost) is no one's to sign in for, and no one's work to save: who
  // can reach Docker can remove it anyway.
  if (labels.ownerId === "") {
    if (!options.discard) throw new Failure(`${id} has no owner, so there is no one to save its work for. keelson down --discard ${id} removes it, and what is in it`);
    await destroy(labels, ctx);
    await ctx.identity.forget(id);
    return undefined;
  }
  await authorize(instance, ctx, false);
  let saved: SavedWork | undefined;
  if (options.discard) {
    // What was saved goes with it (plan D30), and first, so that a failure can be tried
    // again.
    await discardSaved(labels, ctx);
  } else {
    if (instance.problem !== undefined) throw new Failure(instance.problem);
    // Saved work is looked for under this owner, so not knowing them would lose it.
    try {
      ctx.lastOwner.write(ownerOf(labels));
    } catch (e) {
      throw new Failure(`${id} isn't removed, since its saved work couldn't be found again: ${text(e)}`);
    }
    saved = await save(instance, ctx);
  }
  await destroy(labels, ctx);
  // After it, so a removal that failed can be tried again.
  await ctx.identity.forget(id);
  // Again: an attach or a run that was ending in another terminal may have saved since.
  // If this fails, its message says what is left where.
  if (options.discard) await discardSaved(labels, ctx);
  return saved;
}

// `down` on an instance that isn't there. One removed behind Keelson's back leaves its
// sign-in. The same is seen when the instance runs on another Docker engine, so only the
// owner can say it is gone.
async function downSaved(id: string, discard: boolean, missing: NoInstance, ctx: Context): Promise<void> {
  const owner = ctx.lastOwner.read();
  // Of this instance, whichever project it was of.
  const kept = owner === undefined ? [] : (await ctx.store.list(`${owner.id}/`)).filter((key) => /^(work|sessions)$/.test(key.split("/")[2] ?? "") && key.split("/")[3] === id);
  if (!discard) {
    const discarding = `keelson down --discard ${escapeText(id)} deletes`;
    if (kept.some((key) => key.split("/")[2] === "work")) throw new Failure(`${id} is removed already, and its work is saved: keelson up --resume ${id} brings it back, and ${discarding} it`);
    throw new Failure(`${missing.message}. If it was removed without Keelson, ${discarding} its sign-in from this machine`);
  }
  await ctx.identity.forget(id);
  for (const prefix of new Set(kept.map((key) => `${key.split("/").slice(0, 4).join("/")}/`))) await ctx.store.delete(prefix);
  if (kept.length === 0) throw new Failure(`${missing.message}, and nothing of it is saved. Any sign-in this machine held for it is deleted`);
}

// Labels that aren't Keelson's own name nothing in the store.
async function discardSaved(labels: Labels, ctx: Context): Promise<void> {
  for (const prefix of [workPrefix(labels), sessionPrefix(labels)]) if (validKey(prefix.slice(0, -1))) await ctx.store.delete(prefix);
}

const neverRan = (agent: PartState) => agent === "created" || agent === "missing";

// Saves what an instance holds. It is stopped first, so that nothing changes a file while
// they are read, and what is read is a copy in a container of its own: it works the same
// for an instance that died, and no program the agent could have changed takes part.
async function save({ group }: Instance, ctx: Context): Promise<SavedWork | undefined> {
  const { backend, store, tools } = ctx;
  const { labels, parts } = group;
  const { instance: id } = labels;
  if (parts.agent === "missing") tools.log(`the container ${id} worked in is gone, so there is nothing to save`);
  if (neverRan(parts.agent)) return undefined;
  let stopped = parts.agent === "stopped";
  tools.log(`saving the work in ${id}: a large checkout takes a while`);
  try {
    // A session that is asked to end writes what it has.
    if (parts.agent === "running") await backend.exec(id, "agent", endSessions());
    if (!stopped) await backend.stop(id, "agent");
    stopped = true;
    await backend.openCopy(id);
    try {
      const directory = await sessionDirectory(id, backend);
      if (await backend.copy(id, directory)) await saveSessions(labels, backend, store, { part: "copy", path: `${COPIES}/${directory.split("/").at(-1)}` });
      const { bundle, left, ...work } = await readWork(labels, backend);
      sayLeft(left, ctx);
      if (!holdsWork(work) && !(await hasSessions(labels, store))) {
        // A removal that failed may have saved work that has been undone since.
        await store.delete(workPrefix(labels));
        return undefined;
      }
      const saved: SavedWork = { v: 0, labels, branch: workBranch(id), saved: ctx.now().toISOString(), ...work };
      await keepWork(saved, bundle, store);
      await noteEnd(labels, { type: "lifecycle", action: "save_work", status: "ok" }, ctx);
      return saved;
    } finally {
      await backend.closeCopy(id).catch(logged(ctx));
    }
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    await noteEnd(labels, failed("save_work", e), ctx);
    throw new Failure(`can't save the work in ${id}, so it isn't removed: ${e.message}. ${stopped ? `It is stopped: keelson up --resume ${id} starts it again, and` : "Try again, or"} keelson down --discard ${id} deletes it with its work`);
  }
}

// Told before anything is removed. The names are the agent's.
function sayLeft({ ignored, ignoredCount, worktrees, unfinished }: LeftOut, ctx: Context): void {
  const SHOWN = 10;
  if (ignoredCount > 0) {
    const more = ignoredCount - Math.min(ignored.length, SHOWN);
    ctx.tools.log(`not saved, because Git ignores it: ${ignored.slice(0, SHOWN).map(escapeText).join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
  }
  if (worktrees.length > 0) ctx.tools.log(`not saved, though its commits are: the worktree ${worktrees.map(escapeText).join(", ")}`);
  if (unfinished) ctx.tools.log("a merge or a rebase was going on: its files are saved as they were, and the merge or rebase itself isn't");
}

// The owner's removed instances whose work is saved.
export async function listSaved(ctx: Context): Promise<SavedWork[]> {
  const owner = ctx.lastOwner.read();
  return owner === undefined ? [] : savedWork(String(owner.id), ctx.store, logged(ctx));
}

// One of them.
export async function savedInstance(id: string, ctx: Context): Promise<SavedWork | undefined> {
  const owner = ctx.lastOwner.read();
  return owner === undefined ? undefined : findWork(id, String(owner.id), ctx.store);
}
