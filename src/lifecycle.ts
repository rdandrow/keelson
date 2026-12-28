// The life of an instance (plan steps 1.3, 1.4 and 1.6): up, resume, list, attach, run
// and down. It decides what happens and in what order, and has it logged; the backend
// does it.
import { randomBytes } from "node:crypto";
import type { Backend, Group, Labels, PartState } from "./backend.ts";
import { WORKSPACE } from "./image.ts";
import type { Identity } from "./identity.ts";
import type { LifecycleAction } from "./event-log.ts";
import { EventWriter, missingMark, TAIL_BYTES, type NewEvent } from "./event-writer.ts";
import { EVENT_LOG, EVENTS_DIRECTORY, expired, KEEPER_COMMAND, NOT_REACHED, type CredentialName, type Credentials, type KeeperStatus } from "./keeper.ts";
import { checkLock, instanceImages } from "./refresh.ts";
import type { Rules } from "./rules.ts";
import { escapeText } from "./schema.ts";
import { endSessions, measureContext, openSession, readOutcome, runLimits, runTask, savedContext, saveContext, saveSessions, sessionPrefix, SHELL, skipFirstStart, type Outcome } from "./session.ts";
import { validKey, type StateStore } from "./state-store.ts";
import { Failure, firstLine, type Tools } from "./tools.ts";

export interface Context {
  backend: Backend;
  identity: Identity;
  store: StateStore;
  tools: Tools;
  keelsonRoot: string;
  keelsonVersion: string;
  now(): Date;
  sleep(ms: number): Promise<void>;
  // Aborted when the owner interrupts the command.
  signal?: AbortSignal;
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

function interrupted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Failure("interrupted");
}

// Makes an instance and returns its labels. Whatever a failure or an interrupt leaves
// half made is removed.
export async function up(rules: Rules, options: { sourceDir?: string }, ctx: Context): Promise<Labels> {
  const { backend, identity, signal } = ctx;
  const { manifest, lock } = rules;
  const platform = await backend.platform();
  checkLock(manifest, lock, platform);
  const signIn = await identity.signIn(manifest.project.repo, signal);
  interrupted(signal);

  const id = `${manifest.project.name}-${randomBytes(4).toString("hex")}`;
  // Set once there may be something of it.
  let made: Labels | undefined;
  try {
    const labels = {
      instance: id,
      owner: signIn.owner.login,
      ownerId: String(signIn.owner.id),
      project: manifest.project.name,
      repo: manifest.project.repo,
      created: ctx.now().toISOString(),
      version: ctx.keelsonVersion,
      runMaxTurns: String(manifest.limits.run.max_turns),
      runMaxTime: manifest.limits.run.max_time,
    };
    const images = await instanceImages({ ...rules, ...options, platform, labels, keelsonRoot: ctx.keelsonRoot }, ctx.tools);
    interrupted(signal);
    made = { ...labels, commit: images.commit };
    const mount = { ...(await ctx.store.mount(eventsPrefix(made))), target: EVENTS_DIRECTORY };
    await backend.create({ labels: made, image: images.image, keeper: images.keeper, cpu: manifest.limits.cpu, memory: manifest.limits.memory, mount });
    interrupted(signal);
    await identity.keep(id, signIn);
    // The keeper first: the agent's container never runs without one, nor before the log
    // has its first line.
    await startKeeper(id, signIn.credentials, ctx);
    const digest = images.image.slice(images.image.lastIndexOf("@") + 1);
    await record(made, { type: "lifecycle", action: "create", status: "ok", project: made.project, backend: "docker", image: digest, keelson: made.version }, "keeper", ctx);
    await backend.start(id, "agent");
    await record(made, { type: "lifecycle", action: "start", status: "ok" }, "keeper", ctx);
    interrupted(signal);
    const r = await backend.exec(id, "agent", ["git", "-C", WORKSPACE, "switch", "--quiet", "--create", workBranch(id)]);
    if (r.code !== 0) throw new Failure(`can't create the work branch: ${escapeText(firstLine(r.stderr))}`);
    interrupted(signal);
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
}

const cantLog = (id: string, why: string) => `the event log of ${id} can't be written, so nothing new runs in it: ${escapeText(why)}`;

const ended = (agent: PartState) => agent === "stopped" || agent === "created" || agent === "missing";

// Every instance there is anything of, as the backend has it now. An agent's container
// found without a running keeper is stopped here, so every command that looks at
// instances does it (docs/architecture.md, "What notices a dead keeper").
async function inspect(ctx: Context): Promise<Instance[]> {
  let groups = await ctx.backend.list();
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
    const credentials = await ctx.identity.stored(id);
    if (credentials === undefined) continue;
    try {
      await unlock(id, credentials, ctx);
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

class NoInstance extends Failure {}

async function find(id: string, ctx: Context): Promise<Instance> {
  const instance = (await inspect(ctx)).find((i) => i.group.labels.instance === id);
  if (instance === undefined) throw new NoInstance(`there is no instance ${escapeText(id)}. keelson list shows them`);
  return instance;
}

// The instance's credentials, for its owner only: from this machine's store, or by
// signing in again as the account that made it. Ones that expired still prove who the
// owner is, which is all `down` needs; to use the instance, the owner signs in again.
// `renewed` says they did.
async function authorize({ group }: Instance, ctx: Context, use = true): Promise<{ credentials: Credentials; renewed: boolean }> {
  const { instance: id, owner, ownerId, repo } = group.labels;
  const stored = await ctx.identity.stored(id);
  if (stored !== undefined && !(use && expired(stored, ctx.now().getTime()).length > 0)) return { credentials: stored, renewed: false };
  const signIn = await ctx.identity.signIn(repo, ctx.signal);
  if (String(signIn.owner.id) !== ownerId) {
    throw new Failure(`${id} belongs to ${escapeText(owner)}, and you signed in as ${escapeText(signIn.owner.login)}`);
  }
  await ctx.identity.keep(id, signIn);
  return { credentials: signIn.credentials, renewed: true };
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
async function usable(id: string, ctx: Context): Promise<Instance> {
  const instance = await find(id, ctx);
  const again = `Start it with keelson up --resume ${id}`;
  if (instance.problem !== undefined) throw new Failure(instance.problem);
  if (instance.status === "unguarded") throw new Failure(`${id} had no running keeper, so it was stopped. ${again}`);
  if (instance.status === "stopped" || instance.status === "paused") throw new Failure(`${id} is ${instance.status}. ${again}`);
  if (instance.unlogged !== undefined) throw new Failure(cantLog(id, instance.unlogged));
  const { credentials, renewed } = await authorize(instance, ctx);
  // A keeper that isn't locked keeps what it has, which can be newer than this
  // machine's copy: the owner may have signed in from another one.
  if (instance.status === "locked" || renewed) await unlock(id, credentials, ctx);
  return instance;
}

// Opens the owner's terminal in the instance, on its latest conversation, a new one or a
// shell. Returns the exit code of what ran.
export async function attach(id: string, options: { shell: boolean; fresh: boolean }, ctx: Context): Promise<number> {
  const { group } = await usable(id, ctx);
  const code = await ctx.backend.attach(id, "agent", options.shell ? SHELL : openSession(options.fresh));
  await saveSessions(group.labels, ctx.backend, ctx.store).catch(logged(ctx));
  return code;
}

// Runs one task with nobody watching, and returns when it has ended.
export async function run(id: string, task: string, options: { resume: boolean }, ctx: Context): Promise<Outcome> {
  const { group } = await usable(id, ctx);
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

// Removes an instance. Until saved work exists (plan step 1.8), one that holds work
// nothing else has is removed only when the owner says to discard it.
export async function down(id: string, options: { discard: boolean }, ctx: Context): Promise<void> {
  const instance = await find(id, ctx).catch(async (e: unknown) => {
    // One removed behind Keelson's back leaves its sign-in. The same is seen when the
    // instance runs on another Docker engine, so only the owner can say it is gone.
    if (!(e instanceof NoInstance)) throw e;
    if (!options.discard) throw new Failure(`${e.message}. If it was removed without Keelson, keelson down --discard ${escapeText(id)} deletes its sign-in from this machine`);
    await ctx.identity.forget(id);
    // Whose it was, and so where they are, went with its labels.
    throw new Failure(`${e.message}. Any sign-in this machine held for it is deleted. Conversations saved from it stay in ${escapeText(ctx.store.place)}, in a directory named ${escapeText(id)}`);
  });
  await authorize(instance, ctx, false);
  const { labels, parts } = instance.group;
  const discardSaved = async () => {
    const prefix = sessionPrefix(labels);
    if (validKey(prefix.slice(0, -1))) await ctx.store.delete(prefix);
  };
  if (options.discard) {
    // The conversations go with it (plan D30), and first: once the instance is gone
    // nothing says where they are. Labels that aren't Keelson's own name none.
    await discardSaved();
  } else {
    if (instance.problem !== undefined) throw new Failure(instance.problem);
    const check = async () => {
      const why = await unsaved(instance, ctx);
      if (why !== undefined) throw new Failure(`${id} ${why}. Keelson can't save work yet (plan step 1.8): run keelson down --discard ${id} to delete it`);
    };
    await check();
    if (!neverRan(parts.agent)) {
      await ctx.backend.exec(id, "agent", endSessions());
      // A session a closed terminal left can have written since. Nothing does now.
      await check();
      await saveSessions(labels, ctx.backend, ctx.store);
    }
  }
  await destroy(labels, ctx);
  // After it, so a removal that failed can be tried again.
  await ctx.identity.forget(id);
  // Again: an attach or a run that was ending in another terminal may have saved since.
  // If this fails, its message says what is left where.
  if (options.discard) await discardSaved();
}

const neverRan = (agent: PartState) => agent === "created" || agent === "missing";

// Why removing the instance could lose work, or undefined when it can't. Git runs in
// the instance, on the agent's repository, and what it prints is the agent's word: this
// guards against a mistake, not against the agent.
async function unsaved({ group, status }: Instance, ctx: Context): Promise<string | undefined> {
  const { instance: id, commit } = group.labels;
  if (neverRan(group.parts.agent)) return undefined;
  if (status === "stopped" || status === "unguarded" || status === "paused") return `is ${status === "paused" ? status : "stopped"}, so it can't be checked for unsaved work (keelson up --resume starts it)`;
  const git = (...args: string[]) => ctx.backend.exec(id, "agent", ["git", "-C", WORKSPACE, ...args]);
  const changes = await git("status", "--porcelain");
  const commits = await git("rev-list", "--count", "HEAD", "--all", "--not", commit);
  if (changes.code !== 0 || commits.code !== 0) return "can't be checked for unsaved work";
  const found = [
    ...(changes.stdout.trim() === "" ? [] : ["uncommitted changes"]),
    ...(commits.stdout.trim() === "0" ? [] : ["commits nothing else has"]),
  ];
  return found.length === 0 ? undefined : `has ${found.join(" and ")}`;
}
