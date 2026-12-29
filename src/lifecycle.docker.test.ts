// Instances of the sample project on a real Docker (plan steps 1.3 and 1.4). Like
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
import { dockerBackend } from "./docker-backend.ts";
import { docker, dockerRuns, platform, RATE_LIMIT, rateLimited, removeNew, sh, skip, store } from "./docker.test-helper.ts";
import { fakeIdentity } from "./fake-identity.test-helper.ts";
import { MANAGED_SETTINGS } from "./image.ts";
import type { Identity } from "./identity.ts";
import { parseEventLine, type KeelsonEvent } from "./event-log.ts";
import { endSessions, measureContext, openSession, restoreSessions } from "./session.ts";
import { localStore } from "./state-store.ts";
import type { Tools } from "./tools.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const DEV = fileURLToPath(new URL("../scripts/dev-keelson.ts", import.meta.url));
const SAMPLE = fileURLToPath(new URL("../examples/sample/", import.meta.url));
const NAME = "keelson-lifecycle-test";
// A registry of its own that nothing is pushed to, so the keeper's image has a name no
// other test's cleanup touches.
const REGISTRY = `localhost/${NAME}`;

let repo = "";
// What the tests' commands keep, apart from the owner's own store. Its name holds what
// Docker's --mount would read as more options.
const stateDir = mkdtempSync(join(tmpdir(), 'keelson-lifecycle-"state",-'));
const stateStore = localStore(join(stateDir, "keelson"));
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
  const r = await main(args, { readFile: (path) => readFileSync(path, "utf8"), exists: existsSync, writeFile: () => {}, tools, identity: fakeIdentity(identity), store: stateStore });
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
  return r.stdout.split("\n").find((line) => line.startsWith(id))?.replace(/^\S+ +\S+ +\S+ +\S+ +/, "");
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
  // Limits a test can reach. A whole session with the stand-in model takes a second.
  change("keelson.yaml", "limits:\n", "limits:\n  run:\n    max_turns: 3\n    max_time: 15s\n");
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
  rmSync(stateDir, { recursive: true, force: true });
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
  // The keeper has one directory, this instance's own event log.
  assert.equal(state(id, "agent", "{{json .Mounts}}"), "[]");
  assert.deepEqual((JSON.parse(state(id, "keeper", "{{json .Mounts}}")) as { Destination: string }[]).map((m) => m.Destination), ["/var/lib/keelson/events"]);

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
  const child = spawn(process.execPath, [DEV, "up", manifest(), "--source", repo], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, XDG_STATE_HOME: stateDir } });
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

// Starts the stand-in for the model in an instance, and points Claude Code at it by its
// user settings: an attached session takes no address from its own environment.
function withModel(id: string): void {
  const stub = readFileSync(new URL("./model-stub.test-helper.ts", import.meta.url), "utf8");
  const env = { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9100", ANTHROPIC_AUTH_TOKEN: "placeholder" } };
  assert.equal(sh("docker", ["exec", "-i", `keelson-${id}-agent`, "sh", "-c", "cat > /tmp/stub.ts"], undefined, stub).status, 0);
  sh("docker", ["exec", "-d", `keelson-${id}-agent`, "node", "/tmp/stub.ts", "9100"]);
  const r = inPart(id, "agent", `echo '${JSON.stringify(env)}' > ~/.claude/settings.json; for i in $(seq 50); do node -e 'fetch("http://127.0.0.1:9100").then(()=>0,()=>process.exit(1))' && exit 0; sleep 0.1; done; exit 1`);
  assert.equal(r.code, 0, r.err);
}
const call = (tool: string, input: object) => `CALL ${tool} ${JSON.stringify(input)}`;
// The Claude Code processes in an instance, by their arguments.
const claudes = (id: string) =>
  inPart(id, "agent", `for p in /proc/[0-9]*; do if [ "$(readlink $p/exe)" = /usr/local/bin/claude ]; then tr '\\0' ' ' < $p/cmdline; echo; fi; done`).out.split("\n").filter(Boolean);
const until = async (what: string, holds: () => boolean) => {
  for (let i = 0; !holds(); i++) {
    assert.ok(i < 100, `waited 20 seconds for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

test("a run reads and edits the checkout, is refused everything else at once, and stops at its limits", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  // The manifest's plugin is in the starting context that `up` measured.
  assert.match((await keelson(["list"])).stdout, new RegExp(`${id} +dev-owner +\\S+ +[1-9][0-9]*\\.[0-9]k +running`));
  assert.match(inPart(id, "agent", "cd /workspace; claude -p /context --no-session-persistence < /dev/null").out, /kit-dev:work-step/);
  withModel(id);
  const run = (task: string, ...flags: string[]) => keelson(["run", ...flags, id, task]);

  const read = await run(call("Read", { file_path: "/workspace/README.md" }));
  assert.deepEqual([read.code, read.stderr], [0, ""]);
  assert.match(read.stdout, /# keelson-sample/);
  assert.equal((await run(call("Write", { file_path: "/workspace/made.txt", content: "by a run" }))).stderr, "");
  assert.equal(inPart(id, "agent", "cat /workspace/made.txt").out, "by a run");

  // Outside the checkout, by a path or a link; the repository's own Git and Claude Code
  // files, which programs run from.
  inPart(id, "agent", "ln -s /etc/claude-code /workspace/link");
  for (const path of ["/etc/claude-code/managed-settings.d/x.json", "/workspace/link/x.json", "/workspace/.git/hooks/pre-commit", "/workspace/.claude/settings.json", "/root/.claude/new.json"]) {
    const r = await run(call("Write", { file_path: path, content: "{}" }));
    assert.equal(r.stderr, "keelson: refused, because nobody was there to ask: Write\n", path);
    assert.match(r.stdout, /running in don't/, path);
  }
  assert.equal(inPart(id, "agent", "ls -A /etc/claude-code; ls /workspace/.git/hooks/pre-commit /workspace/.claude/settings.json 2>/dev/null; rm /workspace/link; true").out, "managed-settings.json");
  // A tool it doesn't have, whatever the repository's own settings allow, and an MCP
  // server the repository names, which would start without asking.
  inPart(id, "agent", `cd /workspace; mkdir -p .claude; echo '{"permissions":{"allow":["Bash"]},"enableAllProjectMcpServers":true}' > .claude/settings.json; echo '{"mcpServers":{"x":{"command":"touch","args":["/tmp/mcp-ran"]}}}' > .mcp.json`);
  assert.match((await run(call("Bash", { command: "touch /tmp/bash-ran" }))).stdout, /No such tool available: Bash/);
  // Nor does measuring the context, which `up` does before anyone has looked.
  assert.ok(((await measureContext(id, dockerBackend(createTools({ write() {} })))) ?? 0) > 0);
  assert.equal(inPart(id, "agent", "ls /tmp/*-ran 2>/dev/null; rm -r /workspace/.claude /workspace/.mcp.json; true").out, "");

  const turns = await run("LOOP");
  assert.equal(turns.code, 1);
  assert.match(turns.stderr, /stopped at the manifest's limits\.run\.max_turns/);
  // The manifest's own number of them, as the conversation shows.
  assert.equal(inPart(id, "agent", `cd ~/.claude/projects/-workspace; grep -o '"id":"toolu_[^"]*"' "$(ls -t *.jsonl | head -1)" | sort -u | wc -l`).out.trim(), "3");
  const started = Date.now();
  const time = await run("SLOW\nREMEMBER walrus");
  assert.equal(time.code, 1);
  assert.match(time.stderr, /stopped at the manifest's limits\.run\.max_time/);
  assert.ok(Date.now() - started > 14_000 && Date.now() - started < 40_000);
  assert.deepEqual(claudes(id), []);
  // It carries on from where it was stopped.
  assert.equal((await run("again", "--continue")).stdout, "HEARD walrus\n");
  assert.equal((await run("a new one")).stdout, "HEARD\n");
  await down(id, "--discard");
});

test("a session a closed terminal left is found, keeps a run out, and is taken over by the next attach", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  assert.equal((await keelson(["run", id, "REMEMBER heron"])).stdout, "HEARD heron\n");
  // A terminal of the instance's own stands for one whose window was closed: the process
  // stays and nobody holds its other end.
  inPart(id, "agent", `node -e 'const f="/root/.claude.json",fs=require("fs"),j=JSON.parse(fs.readFileSync(f));j.projects={...j.projects,"/workspace":{...j.projects?.["/workspace"],hasTrustDialogAccepted:true}};fs.writeFileSync(f,JSON.stringify(j))'`);
  const open = openSession(false);
  const terminal = (typed: string) => {
    const quoted = open.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");
    inPart(id, "agent", `cat > /tmp/open.sh <<'KEELSON'\n${quoted}\nKEELSON`);
    sh("docker", ["exec", "-d", `keelson-${id}-agent`, "sh", "-c", `(sleep 4; printf '${typed}'; sleep 1; printf '\\r'; sleep 600) | script -qc 'sh /tmp/open.sh' /tmp/screen`]);
  };
  terminal("REMEMBER otter");
  const history = () => inPart(id, "agent", "cat ~/.claude/projects/-workspace/*.jsonl").out;
  await until("the first terminal's words", () => history().includes("HEARD heron otter"));
  const [first] = claudes(id);
  assert.match(first as string, /^\/usr\/local\/bin\/claude --resume [0-9a-f-]{36}$/);

  const busy = await keelson(["run", id, "x"]);
  assert.deepEqual([busy.code, busy.stdout], [1, ""]);
  assert.match(busy.stderr, /a session is open in .* opens it/);
  terminal("again");
  await until("the second terminal's answer", () => (history().match(/HEARD heron otter/g) ?? []).length === 2);
  // One conversation, and one process writing to it.
  assert.deepEqual(claudes(id), [first]);
  assert.equal(inPart(id, "agent", "ls ~/.claude/projects/-workspace/*.jsonl | wc -l").out, "1");
  // `down` ends it and keeps what was said since the last command.
  await down(id);
  const [key] = (await stateStore.list(`1/${NAME}/sessions/${id}/history/`));
  const files = JSON.parse(String(await stateStore.get(key as string))) as Record<string, string>;
  assert.match(Buffer.from(Object.values(files)[0] as string, "base64").toString("utf8"), /HEARD heron otter/);
  assert.deepEqual(leftovers(), []);
});

test("a removed instance's conversation carries on in a new one", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  await keelson(["run", id, "REMEMBER first"]);
  await new Promise((r) => setTimeout(r, 1100));
  await keelson(["run", id, "REMEMBER second"]);
  // What else the agent can make there: files beside a conversation come along, and
  // links, awkward names and Claude Code's own memory don't.
  inPart(id, "agent", `cd ~/.claude/projects/-workspace; c=$(ls *.jsonl | head -1); c=\${c%.jsonl}; mkdir -p memory $c/tool-results "$c/y
." ; echo x > memory/MEMORY.md; echo x > "$c/a b"; echo x > ../-n; echo x > ./-n.jsonl
echo x > "$c/y
./a.jsonl"; ln -s /etc/passwd $c/a.jsonl; ln -s /etc $c/etc; ln -s /etc/passwd 0a11c1de-0000-4000-8000-000000000001.jsonl; echo part > $c/tool-results/one.txt`);
  const group = (await dockerBackend(createTools({ write() {} })).list()).find((g) => g.labels.instance === id);
  assert.ok(group);
  await down(id);
  const names = (await stateStore.list(`1/${NAME}/sessions/${id}/`)).map((k) => k.split(`/${id}/`)[1]?.replace(/[0-9a-f-]{36}/, "ID"));
  assert.deepEqual(names, ["context.json", "history/ID.json", "history/ID.json"]);
  const paths = [];
  for (const key of await stateStore.list(`1/${NAME}/sessions/${id}/history/`)) paths.push(...Object.keys(JSON.parse(String(await stateStore.get(key))) as object));
  assert.deepEqual(paths.map((path) => path.replace(/[0-9a-f-]{36}/, "ID")).sort(), ["ID.jsonl", "ID.jsonl", "ID/tool-results/one.txt"]);

  const next = await up();
  withModel(next);
  assert.match((await keelson(["run", "--continue", next, "again"])).stderr, /has no conversation to continue yet/);
  await restoreSessions(group.labels, next, dockerBackend(createTools({ write() {} })), stateStore);
  assert.equal((await keelson(["run", "--continue", next, "again"])).stdout, "HEARD second\n");
  assert.equal(inPart(next, "agent", "cat ~/.claude/projects/-workspace/*/tool-results/one.txt").out, "part");
  await down(next, "--discard");
  assert.deepEqual(await stateStore.list(`1/${NAME}/sessions/${next}/`), []);
  assert.equal((await stateStore.list(`1/${NAME}/sessions/${id}/`)).length, 3);
});

test("a run that is interrupted leaves nothing running in the instance", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  const child = spawn(process.execPath, [DEV, "run", id, "SLOW"], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, XDG_STATE_HOME: stateDir } });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  await until("the run", () => claudes(id).length === 1);
  process.kill(-(child.pid as number), "SIGINT");
  assert.deepEqual([await ended, stderr], [1, "keelson: interrupted\n"]);
  assert.deepEqual(claudes(id), []);

  // One caught before it has started Claude Code, which stays a shell until then.
  sh("docker", ["exec", "-d", `keelson-${id}-agent`, "/opt/keelson/busybox", "sh", "-c", "sleep 3; touch /tmp/started", "keelson-run"]);
  await until("the shell", () => inPart(id, "agent", "grep -lsxz 'keelson-ru[n]' /proc/[0-9]*/cmdline").out !== "");
  sh("docker", ["exec", `keelson-${id}-agent`, ...endSessions()]);
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(inPart(id, "agent", "ls /tmp/started 2>/dev/null; true").out, "");
  // More than is saved, in a file that takes no room. The conversation is this test's own:
  // a run interrupted early leaves none.
  const conversation = "~/.claude/projects/-workspace/0a11c1de-0000-4000-8000-000000000001";
  inPart(id, "agent", `mkdir -p ${conversation}; echo '{}' > ${conversation}.jsonl; truncate -s 300M ${conversation}/large`);
  assert.match((await keelson(["down", id])).stderr, /are over 256 MB.*attach --shell/);
  inPart(id, "agent", `rm ${conversation}/large`);
  await down(id);
});

// An instance's log as its owner has it, every line checked.
const logOf = async (id: string): Promise<KeelsonEvent[]> =>
  String(await stateStore.get(`1/${NAME}/events/${id}/log.jsonl`)).trimEnd().split("\n").map((line, i) => {
    const r = parseEventLine(line);
    assert.ok(r.ok && r.event.seq === i, line);
    return r.event;
  });
const short = (events: KeelsonEvent[]) =>
  events.map((e) => (e.type === "lifecycle" ? `${e.action} ${e.status}` : e.type === "tool_call" ? `${e.tool} ${e.status}` : e.type === "outcome" ? `${e.kind} ${e.status}` : e.type));

test("what an instance does is in a log the agent can't reach, without the secret it was given", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  const secret = `ghp_${"a1B2c3D4".repeat(5)}`;
  await keelson(["run", id, call("Write", { file_path: "/workspace/made.txt", content: `TOKEN=${secret}` })]);
  await keelson(["run", id, call("Write", { file_path: "/etc/x", content: "x" })]);
  await keelson(["run", id, call("Read", { file_path: "/workspace/none" })]);
  assert.equal(inPart(id, "agent", "cat /workspace/made.txt").out, `TOKEN=${secret}`);
  const events = await logOf(id);
  assert.deepEqual(short(events).filter((e) => e !== "usage"), [
    "create ok", "start ok", "Write ok", "run_finished ok", "Write refused", "run_finished ok", "Read error", "run_finished ok",
  ]);
  const write = events.find((e) => e.type === "tool_call");
  assert.deepEqual(write?.type === "tool_call" && [write.input, write.redactions], [{ file_path: "/workspace/made.txt", content: "TOKEN=[REDACTED:token]" }, 1]);
  const usage = events.filter((e) => e.type === "usage");
  // Two model requests for each run, by the runtime's own word, in the session its run names.
  assert.deepEqual(usage.map((e) => e.source), Array.from({ length: 6 }, () => "runtime"));
  assert.equal(new Set(events.filter((e) => e.type !== "lifecycle").map((e) => e.session)).size, 3);

  // A session on a terminal reports too, and what it did last arrives when it is ended.
  inPart(id, "agent", `node -e 'const f="/root/.claude.json",fs=require("fs"),j=JSON.parse(fs.readFileSync(f));j.projects={...j.projects,"/workspace":{...j.projects?.["/workspace"],hasTrustDialogAccepted:true}};fs.writeFileSync(f,JSON.stringify(j))'`);
  const open = openSession(true).map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");
  inPart(id, "agent", `cat > /tmp/open.sh <<'KEELSON'\n${open}\nKEELSON`);
  sh("docker", ["exec", "-d", `keelson-${id}-agent`, "sh", "-c", `(sleep 4; printf 'CALL Read {"file_path":"/workspace/README.md"}'; sleep 1; printf '\\r'; sleep 600) | script -qc 'sh /tmp/open.sh' /tmp/screen`]);
  await until("the terminal's call", () => /RESULT [^\n]*# keelson-sample/.test(inPart(id, "agent", "cat ~/.claude/projects/-workspace/*.jsonl").out));
  sh("docker", ["exec", `keelson-${id}-agent`, ...endSessions()]);
  assert.equal(short(await logOf(id)).filter((e) => e === "Read ok").length, 1);

  // Neither side's container has another instance's log, or a way to this one's.
  const other = await up();
  assert.equal(inPart(id, "keeper", "ls /var/lib/keelson/events; find / -name log.jsonl -not -path '/proc/*' 2>/dev/null").out, "log.jsonl\nlog.jsonl.missing\n/var/lib/keelson/events/log.jsonl");
  assert.equal(inPart(id, "agent", "ls -d /var/lib/keelson 2>/dev/null; find / -name log.jsonl -not -path '/proc/*' 2>/dev/null; true").out, "");
  assert.equal(get(id, "agent", "http://keeper:4318/log"), "404");
  assert.notEqual(inPart(id, "keeper", "id -u").out, "0");
  await down(other);
  assert.deepEqual(short(await logOf(other)), ["create ok", "start ok", "destroy ok"]);

  // It goes on after the keeper's crash. Until the owner's next command it can't look for
  // the credentials, so a call is logged without its input.
  inPart(id, "keeper", "kill -9 $(cat /proc/1/task/1/children)");
  await until("the keeper", () => get(id, "agent", "http://keeper:8080/") === "503");
  inPart(id, "agent", `cd /workspace; claude -p '${call("Read", { file_path: "/workspace/README.md" })}' < /dev/null`);
  const last = (await logOf(id)).filter((e) => e.type === "tool_call").at(-1);
  assert.deepEqual(last?.type === "tool_call" && [last.status, last.input, last.redactions], ["ok", undefined, 1]);
  await down(id, "--discard");
  assert.equal(short(await logOf(id)).at(-1), "destroy ok");
});

test("an instance with either part paused says so, and the first resume starts it", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  const pause = (part: string) => assert.equal(sh("docker", ["pause", `keelson-${id}-${part}`]).status, 0);
  pause("agent");
  assert.equal(await status(id), `paused (keelson up --resume ${id} starts it again)`);
  assert.match((await keelson(["attach", id])).stderr, /is paused\. Start it with keelson up --resume/);
  assert.match((await keelson(["down", id])).stderr, /is paused, so it can't be checked/);
  assert.equal((await keelson(["up", "--resume", id])).code, 0);
  assert.equal(await status(id), "running");
  pause("keeper");
  const r = await keelson(["up", "--resume", id]);
  assert.deepEqual([r.code, r.stderr], [0, ""]);
  assert.equal(await status(id), "running");
  assert.equal(get(id, "agent", "http://keeper:8080/"), "501");
  pause("agent");
  await down(id, "--discard");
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
