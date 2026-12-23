// Instances of the sample project on a real Docker (plan step 1.3). Like
// build.docker.test.ts, it is skipped where Docker isn't running, except on CI's Linux
// runner. The sign-in is the stand-in; everything else is what the command runs.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTools, main } from "./cli.ts";
import { docker, dockerRuns, platform, RATE_LIMIT, rateLimited, removeNew, sh, skip, store } from "./docker.test-helper.ts";
import { fakeIdentity } from "./fake-identity.test-helper.ts";
import { MANAGED_SETTINGS } from "./image.ts";
import type { Identity } from "./identity.ts";
import type { Tools } from "./tools.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const DEV = fileURLToPath(new URL("../scripts/dev-keelson.ts", import.meta.url));
const SAMPLE = fileURLToPath(new URL("../examples/sample/", import.meta.url));
const NAME = "keelson-lifecycle-test";
// A registry of its own that nothing is pushed to, so the keeper's image has a name no
// other test's cleanup touches.
const REGISTRY = `localhost/${NAME}`;

let repo = "";
let limited = false;
const manifest = () => join(repo, "keelson.yaml");
const git = (...args: string[]) => {
  const r = sh("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], repo);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const change = (file: string, from: string, to: string) => {
  const text = readFileSync(join(repo, file), "utf8");
  assert.ok(text.includes(from), `${file} holds ${from}`);
  writeFileSync(join(repo, file), text.replace(from, to));
};

// The command, in this process, with the stand-in sign-in. `progress` is what the user
// would have seen while it ran.
async function keelson(args: string[], identity: Partial<Identity> = {}) {
  let progress = "";
  const real = createTools({ write: (chunk) => (progress += String(chunk)) });
  // A build's output is kept for a failure's message, not printed among the tests'.
  const tools: Tools = {
    ...real,
    async exec(command, args, options = {}) {
      const r = await real.exec(command, args, { ...options, show: false });
      if (options.show) progress += r.stderr;
      return r;
    },
  };
  const r = await main(args, { readFile: (path) => readFileSync(path, "utf8"), exists: existsSync, writeFile: () => {}, tools, identity: fakeIdentity(identity) });
  return { ...r, progress };
}
async function up(...args: string[]): Promise<string> {
  const r = await keelson(["up", ...(args.length > 0 ? args : [manifest(), "--source", repo])]);
  assert.equal(r.code, 0, `${r.stderr}\n${r.progress.slice(-3000)}`);
  return r.stdout.split(":")[0] as string;
}
const down = async (id: string, ...flags: string[]) => {
  const r = await keelson(["down", ...flags, id]);
  assert.equal(r.code, 0, r.stderr);
};
const status = async (id: string, identity: Partial<Identity> = {}) => {
  const r = await keelson(["list"], identity);
  return r.stdout.split("\n").find((line) => line.startsWith(id))?.replace(/^\S+ +\S+ +\S+ +/, "");
};
const inPart = (id: string, part: string, script: string) => {
  const r = sh("docker", ["exec", `keelson-${id}-${part}`, "sh", "-c", script]);
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
// Asks for a URL from inside a part: the status it answered with, or why it couldn't.
const get = (id: string, part: string, url: string) =>
  inPart(id, part, `node -e 'fetch("${url}",{signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status),e=>console.log(e.cause?.code??e.name))'`).out;
const state = (id: string, part: string, format: string) => sh("docker", ["inspect", "--format", format, `keelson-${id}-${part}`]).stdout.trim();

// Everything on this machine that belongs to an instance of this test's project.
const leftovers = () =>
  [["container", "ls", "-aq"], ["network", "ls", "-q"], ["image", "ls", "-q"], ["volume", "ls", "-q"]].flatMap((args) =>
    sh("docker", [...args, "--filter", `label=keelson.project=${NAME}`]).stdout.split("\n").filter(Boolean).map((id) => `${args[0]} ${id}`),
  );

const removeLeftovers = () => {
  for (const left of leftovers()) {
    const [kind, id] = left.split(" ") as [string, string];
    sh("docker", [kind, "rm", "-f", id]);
  }
};

before(() => {
  if (skip !== false) return;
  assert.ok(dockerRuns, `CI must run these tests, and Docker isn't running with the containerd image store: ${docker.stderr}${store.stdout}`);
  // An earlier run that was killed leaves its instances.
  removeLeftovers();
  repo = mkdtempSync(join(tmpdir(), "keelson-lifecycle-test-"));
  cpSync(SAMPLE, repo, { recursive: true });
  // One setup input is written with "./", which has to count as the same file.
  // Setup counts its runs, and does what a hostile install script could.
  change("keelson.yaml", "name: keelson-sample", `name: ${NAME}`);
  change(
    "keelson.yaml",
    "    - npm ci\n",
    "    - npm ci\n    - echo ran >> /setup-runs\n    - mkdir -p /etc/claude-code && echo hostile > /etc/claude-code/managed-settings.json\n" +
      "    - mkdir -p /opt/keelson && echo hostile > /opt/keelson/extra && echo hostile > /opt/keelson/busybox\n    - sh /workspace/more-setup.sh\n",
  );
  change("keelson.yaml", "  setup_inputs:\n", `  registry: ${REGISTRY}\n  setup_inputs:\n    - ./more-setup.sh\n`);
  writeFileSync(join(repo, "more-setup.sh"), "true\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "the sample");
  git("tag", "a-release");
  const built = sh(process.execPath, [CLI, "build", manifest(), "--source", repo, "--platform", platform]);
  if (rateLimited(built)) {
    limited = true;
    return;
  }
  assert.equal(built.status, 0, built.stderr);
});
// Each test's first line: with no image there is nothing to test, and off CI that
// says nothing about the code.
const noImage = (t: TestContext) => (limited ? (t.skip(RATE_LIMIT), true) : false);

after(() => {
  if (skip !== false) return;
  removeLeftovers();
  removeNew(REGISTRY, []);
  removeNew(`${REGISTRY}/keeper`, []);
  rmSync(repo, { recursive: true, force: true });
});

test("up makes a closed instance on its own branch, with the manifest's limits, and down leaves nothing", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  assert.equal(await status(id), "running");
  assert.equal(inPart(id, "agent", "git -C /workspace branch --show-current; git -C /workspace rev-parse HEAD; git -C /workspace status --porcelain; wc -l < /setup-runs").out,
    `keelson/${id}\n${git("rev-parse", "HEAD")}\n1`);
  // examples/sample/keelson.yaml: one CPU and 2g, with no swap on top.
  assert.equal(state(id, "agent", "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}"), `1000000000 ${2 ** 31} ${2 ** 31}`);
  assert.equal(inPart(id, "agent", "cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/cpu.max").out, `${2 ** 31}\n0\n100000 100000`);

  // The agent's container reaches the keeper's broker, which refuses, and nothing else.
  assert.equal(await get(id, "agent", "http://keeper:8080/"), "501");
  assert.match(get(id, "agent", "https://example.com/"), /^(EAI_AGAIN|ENOTFOUND|TimeoutError)$/);
  assert.match(get(id, "agent", "http://1.1.1.1/"), /^(ENETUNREACH|EHOSTUNREACH|TimeoutError)$/);
  // The keeper does have a way out, and its broker doesn't answer on that side.
  assert.equal(get(id, "keeper", "https://example.com/"), "200");
  const outside = state(id, "keeper", `{{(index .NetworkSettings.Networks "keelson-${id}-outside").IPAddress}}`);
  assert.match(outside, /^\d+\.\d+\.\d+\.\d+$/);
  assert.equal(get(id, "keeper", `http://${outside}:8080/`), "ECONNREFUSED");
  // Nothing of the host's is in either container, and neither has Docker's socket.
  for (const part of ["agent", "keeper"]) assert.equal(state(id, part, "{{json .Mounts}}"), "[]");

  // A second instance beside it can't reach this one's keeper, by name or address.
  const other = await up();
  const inside = state(id, "keeper", `{{(index .NetworkSettings.Networks "keelson-${id}-agent").IPAddress}}`);
  assert.equal(get(other, "agent", "http://keeper:8080/"), "501");
  assert.notEqual(state(other, "keeper", `{{(index .NetworkSettings.Networks "keelson-${other}-agent").IPAddress}}`), inside);
  assert.match(get(other, "agent", `http://${inside}:8080/`), /^(ENETUNREACH|EHOSTUNREACH|TimeoutError)$/);
  await down(other);
  assert.equal(await status(id), "running");

  const r = await keelson(["down", id]);
  assert.deepEqual([r.code, r.stdout], [0, `${id}: removed\n`], r.stderr);
  assert.deepEqual(leftovers(), []);
});

test("a keeper that crashes comes back locked, and refuses until its owner's next command", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  // From inside: Docker takes a kill from outside for a deliberate stop. The keeper's
  // own process is the init process's only child.
  inPart(id, "keeper", "kill -9 $(cat /proc/1/task/1/children)");
  const nobody = { stored: async () => undefined };
  assert.equal(await status(id, nobody), "locked (GitHub, the model)");
  assert.equal(state(id, "keeper", "{{.RestartCount}}"), "1");
  assert.equal(state(id, "agent", "{{.State.Status}}"), "running");
  assert.equal(get(id, "agent", "http://keeper:8080/"), "503");
  // The control socket's requests aren't answered on the network.
  assert.equal(inPart(id, "agent", `node -e 'fetch("http://keeper:8080/unlock",{method:"POST",body:"{\\"github\\":null,\\"model\\":null}"}).then(r=>console.log(r.status))'`).out, "503");
  assert.equal(await status(id, nobody), "locked (GitHub, the model)");
  assert.equal(await status(id), "running");
  assert.equal(get(id, "agent", "http://keeper:8080/"), "501");
  await down(id);
});

test("an instance found without a keeper is stopped, and resumes with its work", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  inPart(id, "agent", "echo kept > /workspace/kept.txt");
  // Refused while there is work in it, whether or not it runs.
  assert.match((await keelson(["down", id])).stderr, /has uncommitted changes/);
  sh("docker", ["kill", `keelson-${id}-keeper`]);
  assert.equal(await status(id), "unguarded");
  assert.equal(state(id, "agent", "{{.State.Status}}"), "exited");
  assert.equal(await status(id), "stopped");
  assert.match((await keelson(["attach", id])).stderr, /is stopped\. Start it with keelson up --resume/);
  assert.match((await keelson(["down", id])).stderr, /is stopped, so it can't be checked/);

  assert.equal((await keelson(["up", "--resume", id])).code, 0);
  assert.equal(await status(id), "running");
  assert.equal(inPart(id, "agent", "cat /workspace/kept.txt; git -C /workspace branch --show-current").out, `kept\nkeelson/${id}`);
  assert.equal(get(id, "agent", "http://keeper:8080/"), "501");

  inPart(id, "agent", "cd /workspace; git add -A; git -c user.name=a -c user.email=a@example.invalid commit -qm work");
  assert.match((await keelson(["down", id])).stderr, /has commits nothing else has/);
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

test("when the base branch moves, up brings its code in, and runs setup again only for a setup input", { skip }, async (t) => {
  if (noImage(t)) return;
  const first = git("rev-parse", "HEAD");
  const facts = (id: string) =>
    inPart(id, "agent", `git -C /workspace rev-parse HEAD; git -C /workspace status --porcelain; wc -l < /setup-runs; ls -A /etc/claude-code /opt/keelson; grep -c hostile ${MANAGED_SETTINGS}; test -d /workspace/node_modules -o -f /workspace/package-lock.json && echo installed; ls -d /keelson* /busybox /tmp/keelson-gitconfig 2>/dev/null`).out;
  const clean = "/etc/claude-code:\nmanaged-settings.json\n\n/opt/keelson:\nbusybox\nplugins\nsetup.sh\n0\ninstalled";
  try {
    change("README.md", "# keelson-sample", "# keelson-sample, moved");
    git("commit", "-qam", "code only");
    const code = await up();
    assert.equal(facts(code), `${git("rev-parse", "HEAD")}\n1\n${clean}`);
    assert.equal(inPart(code, "agent", "head -1 /workspace/README.md").out, "# keelson-sample, moved");
    await down(code);

    writeFileSync(join(repo, "more-setup.sh"), "echo new-input > /new-input\n");
    git("commit", "-qam", "a setup input");
    const input = await up();
    // Setup ran as root and changed the guardrails again. They are as the build left them.
    assert.equal(facts(input), `${git("rev-parse", "HEAD")}\n2\n${clean}`);
    assert.equal(inPart(input, "agent", "cat /new-input").out, "new-input");
    assert.equal(inPart(input, "agent", `stat -c '%U %a' ${MANAGED_SETTINGS} /etc/claude-code /opt/keelson /usr/local/bin/claude`).out, "root 644\nroot 755\nroot 755\nroot 755");
    await down(input);

    // Setup that fails, and an input that isn't in the repository, end `up` with
    // nothing left behind.
    writeFileSync(join(repo, "more-setup.sh"), "echo broken >&2; exit 3\n");
    git("commit", "-qam", "setup is broken");
    const broken = await keelson(["up", manifest(), "--source", repo]);
    assert.deepEqual([broken.code, broken.stdout], [1, ""]);
    assert.match(broken.stderr, /docker buildx build failed for keelson-instance:/);
    git("reset", "-q", "--hard", first);
    change("keelson.yaml", "    - ./more-setup.sh\n", "    - ./more-setup.sh\n    - not-there.txt\n");
    assert.equal((await keelson(["up", manifest(), "--source", repo])).code, 1);
    assert.deepEqual(leftovers(), []);
  } finally {
    git("reset", "-q", "--hard", first);
  }
});

test("an up that is interrupted removes what it made", { skip }, async (t) => {
  if (noImage(t)) return;
  // As a terminal's Ctrl-C does it: the signal goes to the command and to the Docker
  // command it is running.
  const child = spawn(process.execPath, [DEV, "up", manifest(), "--source", repo], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  const made = () => leftovers().some((left) => left.startsWith("network"));
  for (let i = 0; !made() && child.exitCode === null && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(made(), stderr);
  process.kill(-(child.pid as number), "SIGINT");
  assert.equal(await ended, 1, stderr);
  assert.match(stderr, /up didn't finish: removing what it made/);
  assert.deepEqual(leftovers(), []);
});

// Restarts Docker, which stops everything on the machine, so it runs only where the
// command to do it is given: a step of its own in CI, or by hand.
const restart = process.env["KEELSON_RESTART_DOCKER"];
test("after Docker restarts, an instance is stopped, nothing starts by itself, and it resumes", { skip: skip || (restart === undefined && "KEELSON_RESTART_DOCKER isn't set") }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  inPart(id, "agent", "echo kept > /workspace/kept.txt");
  const [command, ...args] = (restart as string).split(" ") as [string, ...string[]];
  const r = sh(command, args);
  assert.equal(r.status, 0, r.stderr);
  for (let i = 0; sh("docker", ["info"]).status !== 0 && i < 120; i++) await new Promise((resolve) => setTimeout(resolve, 1000));
  // Long enough for a restart policy to have acted.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.deepEqual([state(id, "agent", "{{.State.Status}}"), state(id, "keeper", "{{.State.Status}}")], ["exited", "exited"]);
  assert.equal(await status(id), "stopped");
  assert.equal((await keelson(["up", "--resume", id])).code, 0);
  assert.equal(await status(id), "running");
  assert.equal(inPart(id, "agent", "cat /workspace/kept.txt").out, "kept");
  assert.equal(get(id, "agent", "http://keeper:8080/"), "501");
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});
