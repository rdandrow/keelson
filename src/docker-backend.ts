// Instances on Docker (plan step 1.3). A group is separate Docker objects that carry
// the same labels, and the labels are the only record of it: there is no file of
// Keelson's own to go stale.
import { tmpdir } from "node:os";
import { COPIES, PARTS, type AnyPart, type Backend, type Group, type Labels, type Part, type PartState, type Spec } from "./backend.ts";
import { parsePlatform } from "./build.ts";
import { KEEPER_HOST } from "./keeper.ts";
import { escapeText } from "./schema.ts";
import { execIn, Failure, firstLine, type Tools } from "./tools.ts";

const INSTANCE_LABEL = "keelson.instance";
const PART_LABEL = "keelson.part";
const LABELS: Record<keyof Labels, string> = {
  instance: INSTANCE_LABEL,
  owner: "keelson.owner",
  ownerId: "keelson.owner_id",
  project: "keelson.project",
  repo: "keelson.repo",
  commit: "keelson.commit",
  created: "keelson.created",
  version: "keelson.version",
  runMaxTurns: "keelson.run_max_turns",
  runMaxTime: "keelson.run_max_time",
  githubApp: "keelson.github_app",
  githubRepository: "keelson.github_repository",
};

// `--label` arguments for every object of a group, the instance's own image included.
export function labelArgs(labels: Labels): string[] {
  return (Object.keys(LABELS) as (keyof Labels)[]).flatMap((key) => ["--label", `${LABELS[key]}=${labels[key]}`]);
}

const KEEPER_MEMORY = "512m";

const envArgs = (env: Record<string, string>) => Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);

const container = (id: string, part: AnyPart) => `keelson-${id}-${part}`;

// The agent and the keeper share "agent", the agent and the test environment's
// services share "services", and only the keeper is on "outside". The first two are
// internal: Docker gives them no route out. "outside" is the instance's own and not
// Docker's default network, so no other container can reach a keeper through it.
const NETWORKS = [
  { name: "agent", internal: true },
  { name: "services", internal: true },
  { name: "outside", internal: false },
] as const;
const network = (id: string, name: (typeof NETWORKS)[number]["name"]) => `keelson-${id}-${name}`;

// The kinds of object a group is made of, in the order they can be removed.
const KINDS = [
  { kind: "container", ls: ["container", "ls", "--all", "--quiet", "--no-trunc"], rm: ["container", "rm", "--force", "--volumes"] },
  { kind: "network", ls: ["network", "ls", "--quiet", "--no-trunc"], rm: ["network", "rm"] },
  { kind: "image", ls: ["image", "ls", "--quiet", "--no-trunc"], rm: ["image", "rm", "--force"] },
] as const;

const STATES: Record<string, PartState> = {
  created: "created",
  running: "running",
  restarting: "restarting",
  paused: "paused",
  exited: "stopped",
  dead: "stopped",
  removing: "stopped",
};

// What `docker <kind> inspect` says of an object that isn't there. Matched whole: a
// Docker that can't be reached also says "no such file or directory", or "no such host".
const GONE = /^(Error response from daemon: )?(no such (container|network|image|object): \S+|network \S+ not found)\s*$/i;

export function dockerBackend(tools: Tools): Backend {
  const run = execIn(tools, tmpdir());
  // A Docker command that has to succeed, and what it printed.
  const docker = async (what: string, args: readonly string[]) => {
    const r = await run("docker", args);
    if (r.code !== 0) throw new Failure(`can't ${what}: ${escapeText(firstLine(r.stderr || r.stdout))}`);
    return r.stdout.trim();
  };
  const idsOf = async (ls: readonly string[], filter: string) => {
    const out = await docker("list the instance's parts", [...ls, "--filter", `label=${filter}`]);
    return [...new Set(out.split("\n").filter(Boolean))];
  };

  const destroy = async (id: string) => {
    const left: string[] = [];
    for (const { kind, ls, rm } of KINDS) {
      const ids = await idsOf(ls, `${INSTANCE_LABEL}=${id}`);
      if (ids.length === 0) continue;
      const r = await run("docker", [...rm, ...ids]);
      const still = await idsOf(ls, `${INSTANCE_LABEL}=${id}`);
      if (still.length > 0) left.push(`${still.length} ${kind}(s) (${escapeText(firstLine(r.stderr))})`);
    }
    if (left.length > 0) throw new Failure(`couldn't remove all of ${id}: ${left.join(", ")}`);
  };

  const create = async (spec: Spec) => {
    const { instance: id } = spec.labels;
    const labels = labelArgs(spec.labels);
    for (const { name, internal } of NETWORKS) {
      await docker(`make the instance's ${name} network`, ["network", "create", ...(internal ? ["--internal"] : []), ...labels, network(id, name)]);
    }
    // An init process is each container's first, so the signals that stop it work, and
    // a crash of the keeper's own process ends its container with a failure.
    await docker("make the keeper", [
      "container", "create", "--pull", "never", "--init", "--name", container(id, "keeper"), ...labels, "--label", `${PART_LABEL}=keeper`,
      // Restarted after a crash. Not after it exits with success, a stop, or a
      // restart of Docker (docs/architecture.md, "After a crash, a restart or a sleep").
      "--restart", "on-failure", "--network", network(id, "outside"),
      // Who its log is about: it can't read its own labels.
      "--env", `KEELSON_INSTANCE=${id}`, "--env", `KEELSON_OWNER=${spec.labels.owner}`, ...envArgs(spec.keeperEnv),
      // What the agent sends it is held in its memory. One that uses this up is ended, and
      // restarted locked.
      "--memory", KEEPER_MEMORY, "--memory-swap", KEEPER_MEMORY,
      ...(spec.mount.user === undefined ? [] : ["--user", spec.mount.user]),
      // The value is a line of CSV, and a path can hold a comma or a quote.
      "--mount", `type=bind,"source=${spec.mount.source.replaceAll('"', '""')}",target=${spec.mount.target}`,
      spec.keeper,
    ]);
    await docker("connect the keeper", ["network", "connect", "--alias", KEEPER_HOST, network(id, "agent"), container(id, "keeper")]);
    // Commands are run in it. Its first process is Keelson's, and the base image's own
    // entrypoint isn't run.
    await docker("make the agent's container", [
      "container", "create", "--pull", "never", "--init", "--name", container(id, "agent"), ...labels, "--label", `${PART_LABEL}=agent`,
      "--restart", "no", "--network", network(id, "agent"),
      // With no swap allowance of its own, a container gets as much again as swap.
      "--cpus", String(spec.cpu), "--memory", spec.memory, "--memory-swap", spec.memory,
      ...envArgs(spec.env), "--entrypoint", spec.command[0] as string, spec.image, ...spec.command.slice(1),
    ]);
    await docker("connect the agent's container", ["network", "connect", network(id, "services"), container(id, "agent")]);
  };

  const closeCopy = async (id: string) => {
    const r = await run("docker", ["container", "rm", "--force", "--volumes", container(id, "copy")]);
    if (r.code !== 0 && !GONE.test(r.stderr)) throw new Failure(`can't remove the copy of the instance's files: ${escapeText(firstLine(r.stderr))}`);
  };

  return {
    async platform() {
      const out = await docker("reach Docker", ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"]);
      const platform = parsePlatform(out);
      if (platform === undefined) throw new Failure(`Docker here runs ${escapeText(out)}, and Keelson's images are for linux/amd64 and linux/arm64`);
      return platform;
    },
    async engine() {
      const id = (await docker("reach Docker", ["info", "--format", "{{.ID}}"])).trim();
      if (!/^[A-Za-z0-9:._-]{1,128}$/.test(id)) throw new Failure("Docker didn't say which engine this is");
      return `docker:${id}`;
    },
    async create(spec) {
      try {
        await create(spec);
      } catch (e) {
        await destroy(spec.labels.instance);
        throw e;
      }
    },
    async start(id, part) {
      await docker(`start the ${part}`, ["container", "start", container(id, part)]);
    },
    async stop(id, part) {
      await docker(`stop the ${part}`, ["container", "stop", container(id, part)]);
    },
    destroy,
    exec: (id, part, command, input) =>
      run("docker", ["container", "exec", ...(input === undefined ? [] : ["--interactive"]), container(id, part), ...command], input === undefined ? {} : { input }),
    async attach(id, part, command) {
      // Docker refuses to make a terminal when the user's input isn't one.
      const flags = process.stdin.isTTY ? ["--interactive", "--tty"] : ["--interactive"];
      const r = await run("docker", ["container", "exec", ...flags, container(id, part), ...command], { interactive: true });
      return r.code;
    },
    async openCopy(id) {
      await closeCopy(id);
      const agent = container(id, "agent");
      const [image, memory, ...labels] = (
        await docker("read the agent's container", ["container", "inspect", "--format", `{{.Image}}\n{{.HostConfig.Memory}}{{range $k, $v := .Config.Labels}}\n{{$k}}={{$v}}{{end}}`, agent])
      ).split("\n") as [string, string, ...string[]];
      await docker("make a container for the copy", [
        "container", "create", "--pull", "never", "--init", "--name", container(id, "copy"),
        // The group's, so that whatever removes the group removes this one too.
        ...labels.filter((label) => label.startsWith("keelson.") && !label.startsWith(`${PART_LABEL}=`)).flatMap((label) => ["--label", label]),
        "--label", `${PART_LABEL}=copy`,
        // The files keep their owners, and root reads another's only with this right.
        "--network", "none", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges",
        "--memory", memory, "--memory-swap", memory, "--workdir", COPIES,
        "--entrypoint", "sleep", image, "infinity",
      ]);
      await docker("start the container for the copy", ["container", "start", container(id, "copy")]);
    },
    async copy(id, path) {
      // From one container to the other, never into a file of this machine's.
      const from = { command: "docker", args: ["container", "cp", `${container(id, "agent")}:${path}`, "-"] };
      const r = await run("docker", ["container", "cp", "-", `${container(id, "copy")}:${COPIES}`], { from });
      if (r.code === 0) return true;
      if (/^Error response from daemon: Could not find the file /.test(r.stderr)) return false;
      throw new Failure(`can't copy ${escapeText(path)} out of the instance: ${escapeText(firstLine(r.stderr))}`);
    },
    closeCopy,
    async list() {
      const groups = new Map<string, Group>();
      for (const { kind, ls } of KINDS) {
        const ids = await idsOf(ls, INSTANCE_LABEL);
        if (ids.length === 0) continue;
        // One of them can be gone by now, and inspect then fails but still prints the
        // rest. Any other failure isn't taken for "there is nothing".
        const r = await run("docker", [kind, "inspect", ...ids]);
        const wrong = r.stderr.split("\n").find((line) => line.trim() !== "" && !GONE.test(line));
        if (r.code !== 0 && (wrong !== undefined || r.stderr.trim() === "")) {
          throw new Failure(`can't read the instances: ${escapeText(wrong ?? `docker ${kind} inspect failed`)}`);
        }
        for (const object of parseInspect(r.stdout, kind)) {
          const id = object.labels[INSTANCE_LABEL];
          if (id === undefined) continue;
          let group = groups.get(id);
          if (group === undefined) {
            const labels = Object.fromEntries(Object.entries(LABELS).map(([key, label]) => [key, object.labels[label] ?? ""]));
            group = { labels: labels as unknown as Labels, parts: { agent: "missing", keeper: "missing" } };
            groups.set(id, group);
          }
          const part = PARTS.find((p) => p === object.labels[PART_LABEL]);
          if (kind === "container" && part !== undefined) {
            // A state this Keelson doesn't know isn't taken for "running", nor for a
            // stopped agent: "paused" is treated as neither.
            group.parts[part] = STATES[object.state] ?? "paused";
          }
        }
      }
      return [...groups.values()].sort((a, b) => (a.labels.created < b.labels.created ? -1 : 1));
    },
  };
}

interface Inspected {
  labels: Record<string, string>;
  state: string;
}

function parseInspect(text: string, kind: string): Inspected[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Failure(`Docker's description of a ${kind} can't be read`);
  }
  return (data as { Config?: { Labels?: Record<string, string> | null }; Labels?: Record<string, string> | null; State?: { Status?: string } }[]).map((o) => ({
    // A network's labels are at the top; a container's and an image's are in Config.
    labels: o.Config?.Labels ?? o.Labels ?? {},
    state: o.State?.Status ?? "",
  }));
}
