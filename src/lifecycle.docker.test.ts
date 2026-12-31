// Instances of the sample project on a real Docker (plan steps 1.3, 1.4, 1.6 and 1.8). Like
// build.docker.test.ts, it is skipped where Docker isn't running, except on CI's Linux
// runner. The sign-in is the stand-in; everything else is what the command runs.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTools, main } from "./cli.ts";
import { dockerBackend } from "./docker-backend.ts";
import { CREDENTIALS, docker, dockerRuns, fromKeeper, GITHUB_STUB, GITHUB_TOKEN, inPart, MODEL_KEY, MODEL_STUB, platform, RATE_LIMIT, rateLimited, removeNew, sh, skip, store, withGitHub, withModel } from "./docker.test-helper.ts";
import { FAKE_OWNER, fakeIdentity } from "./fake-identity.test-helper.ts";
import { MANAGED_SETTINGS } from "./image.ts";
import { lastOwnerFile, type Identity } from "./identity.ts";
import { parseEventLine, type KeelsonEvent } from "./event-log.ts";
import { readWork } from "./saved-work.ts";
import { endSessions, measureContext, openSession } from "./session.ts";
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

// The stand-in sign-in gives every instance the tests' credentials, as the real one will
// give the owner's.
const OWNER: Partial<Identity> = { signIn: async () => ({ owner: FAKE_OWNER, credentials: CREDENTIALS }), stored: async () => CREDENTIALS };
// What a command run as a process of its own starts with: the tests' store, and their
// model key in place of any the machine has.
const ENV = { ...process.env, XDG_STATE_HOME: stateDir, ANTHROPIC_API_KEY: MODEL_KEY, KEELSON_MODEL_KEY_COMMAND: "" };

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
  const r = await main(args, { readFile: (path) => readFileSync(path, "utf8"), exists: existsSync, writeFile: () => {}, tools, identity: fakeIdentity({ ...OWNER, ...identity }), github: { web: GITHUB_STUB, api: GITHUB_STUB }, store: stateStore, lastOwner: lastOwnerFile(join(stateDir, "keelson", "owner.json")) });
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
  return r;
};
// A new instance with a removed one's work, from the commit checked out in `repo`.
const again = (id: string) => up("--resume", id, manifest(), "--source", repo);
const status = async (id: string, identity: Partial<Identity> = {}) => {
  const r = await keelson(["list"], identity);
  return r.stdout.split("\n").find((line) => line.startsWith(id))?.replace(/^\S+ +\S+ +\S+ +\S+ +/, "");
};
// Asks for a URL from inside a part: the status it answered with, or why it couldn't.
const get = (id: string, part: string, url: string) =>
  inPart(id, part, `node -e 'fetch("${url}",{signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status),e=>console.log(e.cause?.code??e.name))'`).out;
// What the broker answers a model request from the agent's container: 503 while the
// keeper is locked, and 502 once it isn't, where no stand-in for the model is running.
const asksModel = (id: string) =>
  inPart(id, "agent", `node -e 'fetch("http://keeper:8080/model/v1/messages",{method:"POST",body:"{}",signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status),e=>console.log(e.cause?.code??e.name))'`).out;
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
    "    - npm ci\n    - mkdir -p node_modules && echo setup > node_modules/made\n    - echo generated/ >> .git/info/exclude && mkdir -p generated && echo made > generated/x && git symbolic-ref refs/heads/old-name refs/heads/main\n    - echo ran >> /setup-runs\n    - mkdir -p /etc/claude-code && echo hostile > /etc/claude-code/managed-settings.json\n" +
      "    - mkdir -p /opt/keelson && echo hostile > /opt/keelson/extra && echo hostile > /opt/keelson/busybox && echo hostile > /opt/keelson/relay && rm -rf /run/keelson /opt/keelson/gh\n    - sh /workspace/more-setup.sh\n",
  );
  change("keelson.yaml", "  setup_inputs:\n", `  registry: ${REGISTRY}\n  setup_inputs:\n    - ./more-setup.sh\n`);
  // The model is a stand-in beside each instance's broker.
  change("keelson.yaml", "agent:\n", `agent:\n  model:\n    endpoint: ${MODEL_STUB}\n`);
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
  assert.equal(get(id, "agent", "http://keeper:8080/x"), "404");
  assert.equal(asksModel(id), "502");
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
  assert.equal(get(other, "agent", "http://keeper:8080/x"), "404");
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
  assert.equal(asksModel(id), "503");
  // The control socket's requests aren't answered on the network.
  assert.equal(inPart(id, "agent", `node -e 'fetch("http://keeper:8080/unlock",{method:"POST",body:"{\\"github\\":null,\\"model\\":null}"}).then(r=>console.log(r.status))'`).out, "404");
  assert.equal(await status(id, nobody), "locked (GitHub, the model)");
  assert.equal(await status(id), "running");
  assert.equal(asksModel(id), "502");
  // The owner's key command fails (a password manager that is locked): the instance is
  // removed all the same, by the command itself.
  const r = spawnSync(process.execPath, [DEV, "down", "--discard", id], { cwd: repo, encoding: "utf8", env: { ...ENV, KEELSON_MODEL_KEY_COMMAND: "exit 3" } });
  assert.deepEqual([r.status, r.stderr], [0, ""]);
  assert.deepEqual(leftovers(), []);
});

test("an instance found without a keeper is stopped, and resumes with its work", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  inPart(id, "agent", "echo kept > /workspace/kept.txt");
  sh("docker", ["kill", `keelson-${id}-keeper`]);
  assert.equal(await status(id), "unguarded");
  assert.equal(state(id, "agent", "{{.State.Status}}"), "exited");
  assert.equal(await status(id), "stopped");
  assert.match((await keelson(["attach", id])).stderr, /is stopped\. Start it with keelson up --resume/);

  assert.equal((await keelson(["up", "--resume", id])).code, 0);
  assert.equal(await status(id), "running");
  assert.equal(inPart(id, "agent", "cat /workspace/kept.txt; git -C /workspace branch --show-current").out, `kept\nkeelson/${id}`);
  assert.equal(asksModel(id), "502");

  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

// Plan step 1.5. The stand-ins for the model and for GitHub are in the keeper's container,
// and each answers only what reached it through the broker.
test("the broker puts the owner's credentials on a session's, Git's and gh's requests, and the instance holds none of them", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  withGitHub(id);
  const sample = "/rdandrow/keelson-sample";

  // A session's request arrives with the owner's key, and without what the instance sent.
  assert.equal((await keelson(["run", id, "REMEMBER plover"])).stdout, "HEARD plover\n");
  const sent = JSON.parse(fromKeeper(id, `${MODEL_STUB}/seen`)) as Record<string, string>;
  assert.deepEqual([sent["x-api-key"], sent["authorization"], sent["cookie"]], [MODEL_KEY, undefined, undefined]);
  // By hand, from the agent's container: another request under the model's name is refused.
  assert.equal(get(id, "agent", "http://keeper:8080/model/v1/models"), "403");

  // Git, as an agent would type it: the project's repository goes on, and no other does.
  const fetched = inPart(id, "agent", "cd /workspace; git ls-remote origin 2>&1; git ls-remote https://github.com/rdandrow/another 2>&1; git push origin HEAD 2>&1; true").out;
  assert.equal(fetched.match(/returned error: 403/g)?.length, 2, fetched);
  // gh's way in: plain HTTP on the relay's socket, with GitHub's name on it, as any user.
  const viaSocket = (method: string, path: string, user = "0:0") => {
    const script = `require("node:http").request({socketPath:"/run/keelson/gh.sock",method:"${method}",path:"${path}",headers:{host:"api.github.com",authorization:"token keelson-placeholder"}},r=>{let t="";r.on("data",c=>t+=c).on("end",()=>console.log(r.statusCode,t.trim()))}).end()`;
    return sh("docker", ["exec", "--user", user, `keelson-${id}-agent`, "node", "-e", script]).stdout.trim();
  };
  assert.equal(viaSocket("GET", `/repos${sample}/pulls?state=open`), "200 the stand-in for GitHub");
  assert.equal(viaSocket("GET", `/repos${sample}/actions/runs`, "1000:1000"), "200 the stand-in for GitHub");
  assert.match(viaSocket("GET", "/repos/rdandrow/another"), /^403 .*only the project's own repository/);
  assert.match(viaSocket("POST", `/repos${sample}/pulls`), /^403 .*only reading/);
  assert.match(viaSocket("POST", "/graphql"), /^403 .*gh api/);
  assert.match(viaSocket("GET", "/user"), /^403 /);
  // What reached GitHub, each with the owner's token in the form its sender uses.
  const basic = `Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString("base64")}`;
  assert.deepEqual(JSON.parse(fromKeeper(id, `${GITHUB_STUB}/seen`)), [
    { method: "GET", url: `${sample}/info/refs?service=git-upload-pack`, authorization: basic },
    { method: "GET", url: `/repos${sample}/pulls?state=open`, authorization: `Bearer ${GITHUB_TOKEN}` },
    { method: "GET", url: `/repos${sample}/actions/runs`, authorization: `Bearer ${GITHUB_TOKEN}` },
  ]);

  // Everything the agent can read: each file, and what each process was started with. The
  // words looked for go in on the command's input, or the search would find itself.
  const search = (words: string[]) => {
    const script = `p=$(cat)
for d in /* /.[!.]*; do
	case $d in /proc|/sys|/dev|'/.[!.]*') continue ;; esac
	printf '%s' "$p" | grep -rlF -f - "$d" 2>/dev/null
done
for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do
	if printf '%s' "$p" | grep -qaF -f - "$f" 2>/dev/null; then echo "$f" | sed 's/[0-9][0-9]*/N/'; fi
done | sort -u`;
    const r = sh("docker", ["exec", "-i", `keelson-${id}-agent`, "sh", "-c", script], undefined, words.join("\n"));
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split("\n").filter(Boolean);
  };
  // The search finds what is there: the placeholder, where the image and `up` put it.
  const placeholder = search(["keelson-placeholder"]);
  for (const place of [MANAGED_SETTINGS, "/proc/N/environ"]) assert.ok(placeholder.includes(place), `${place} in ${placeholder.join(" ")}`);
  assert.deepEqual(search([MODEL_KEY, GITHUB_TOKEN, basic.slice(6)]), []);
  // Nor is either in what Docker shows of the two containers, or in the instance's log,
  // which has the run in it.
  const shown = ["agent", "keeper"].map((part) => sh("docker", ["inspect", `keelson-${id}-${part}`]).stdout + sh("docker", ["logs", `keelson-${id}-${part}`]).stdout).join("");
  const log = String(await stateStore.get(`1/${NAME}/events/${id}/log.jsonl`));
  assert.match(shown, /KEELSON_MODEL=http:\/\/127\.0\.0\.1:9100/);
  assert.match(log, /"type":"usage"/);
  for (const secret of [MODEL_KEY, GITHUB_TOKEN]) assert.ok(!shown.includes(secret) && !log.includes(secret));
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

test("when the base branch moves, up brings its code in, and runs setup again only for a setup input", { skip }, async (t) => {
  if (noImage(t)) return;
  const first = git("rev-parse", "HEAD");
  const facts = (id: string) =>
    inPart(id, "agent", `git -C /workspace rev-parse HEAD; git -C /workspace status --porcelain; wc -l < /setup-runs; ls -A /etc/claude-code /opt/keelson; grep -c hostile ${MANAGED_SETTINGS}; test -d /workspace/node_modules -o -f /workspace/package-lock.json && echo installed; ls -d /keelson* /busybox /tmp/keelson-gitconfig 2>/dev/null`).out;
  const clean = "/etc/claude-code:\nmanaged-settings.json\n\n/opt/keelson:\nbusybox\ngh\nplugins\nrelay\nsetup.sh\n0\ninstalled";
  try {
    change("README.md", "# keelson-sample", "# keelson-sample, moved");
    git("commit", "-qam", "code only");
    const code = await up();
    assert.equal(facts(code), `${git("rev-parse", "HEAD")}\n1\n${clean}`);
    assert.equal(inPart(code, "agent", "head -1 /workspace/README.md").out, "# keelson-sample, moved");
    // Nothing was done in it. The commit it left behind isn't taken for work.
    assert.equal((await down(code)).stdout, `${code}: removed\n`);

    writeFileSync(join(repo, "more-setup.sh"), "echo new-input > /new-input\n");
    git("commit", "-qam", "a setup input");
    const input = await up();
    // Setup ran as root and changed the guardrails again. They are as the build left them.
    assert.equal(facts(input), `${git("rev-parse", "HEAD")}\n2\n${clean}`);
    assert.equal(inPart(input, "agent", "cat /new-input").out, "new-input");
    assert.equal(inPart(input, "agent", `stat -c '%U %a' ${MANAGED_SETTINGS} /etc/claude-code /opt/keelson /usr/local/bin/claude /opt/keelson/relay /opt/keelson/gh/config.yml /run/keelson`).out, "root 644\nroot 755\nroot 755\nroot 755\nroot 755\nroot 644\nroot 755");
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
  const child = spawn(process.execPath, [DEV, "up", manifest(), "--source", repo], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: ENV });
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
  // `up` has said the checkout is trusted, or the session would stop to ask.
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
  // The second answer came after the last command that saved.
  assert.equal(Buffer.from(Object.values(files)[0] as string, "base64").toString("utf8").match(/HEARD heron otter/g)?.length, 2);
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
  await down(id);
  const names = (await stateStore.list(`1/${NAME}/sessions/${id}/`)).map((k) => k.split(`/${id}/`)[1]?.replace(/[0-9a-f-]{36}/, "ID"));
  assert.deepEqual(names, ["context.json", "history/ID.json", "history/ID.json"]);
  const paths = [];
  for (const key of await stateStore.list(`1/${NAME}/sessions/${id}/history/`)) paths.push(...Object.keys(JSON.parse(String(await stateStore.get(key))) as object));
  assert.deepEqual(paths.map((path) => path.replace(/[0-9a-f-]{36}/, "ID")).sort(), ["ID.jsonl", "ID.jsonl", "ID/tool-results/one.txt"]);

  const next = await up();
  withModel(next);
  assert.match((await keelson(["run", "--continue", next, "again"])).stderr, /has no conversation to continue yet/);
  await down(next, "--discard");
  const back = await again(id);
  withModel(back);
  assert.equal((await keelson(["run", "--continue", back, "again"])).stdout, "HEARD second\n");
  assert.equal(inPart(back, "agent", "cat ~/.claude/projects/-workspace/*/tool-results/one.txt").out, "part");
  await down(back, "--discard");
  assert.deepEqual(await stateStore.list(`1/${NAME}/sessions/${back}/`), []);
  assert.equal((await stateStore.list(`1/${NAME}/sessions/${id}/`)).length, 3);
});

test("a run that is interrupted leaves nothing running in the instance", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  const child = spawn(process.execPath, [DEV, "run", id, "SLOW"], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: ENV });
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
  assert.match((await keelson(["down", id])).stderr, /are over 256 MB.*attach --shell.* It is stopped/);
  assert.equal((await keelson(["up", "--resume", id])).code, 0);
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
  // `up` has said the checkout is trusted, or the session would stop to ask.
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
  // the credentials, so a call is logged without its input. No session makes one then, with
  // no model to ask, so this is the report Claude Code would send, sent as it sends it.
  inPart(id, "keeper", "kill -9 $(cat /proc/1/task/1/children)");
  await until("the keeper", () => asksModel(id) === "503");
  const attributes = Object.entries({ "event.name": "tool_result", "session.id": "s1", tool_name: "Read", success: "true", tool_input: '{"file_path":"/workspace/README.md"}' })
    .map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const report = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes }] }] }] });
  assert.equal(inPart(id, "agent", `node -e 'fetch("http://keeper:4318/v1/logs",{method:"POST",headers:{"content-type":"application/json"},body:process.argv[1]}).then(r=>console.log(r.status))' '${report}'`).out, "200");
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
  assert.equal((await keelson(["up", "--resume", id])).code, 0);
  assert.equal(await status(id), "running");
  pause("keeper");
  const r = await keelson(["up", "--resume", id]);
  assert.deepEqual([r.code, r.stderr], [0, ""]);
  assert.equal(await status(id), "running");
  assert.equal(asksModel(id), "502");
  pause("agent");
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

// What Git and a person see of a checkout. Its work branch is named after its instance.
const facts = (id: string) =>
  inPart(id, "agent", `cd /workspace; git status --porcelain; git branch --show-current; git for-each-ref --format='%(objectname) %(refname)' refs/heads refs/tags; git stash list --format='%gd %H %s'
git diff --cached | sha256sum; find . -path ./.git -prune -o -path ./node_modules -prune -o -path ./.env -prune -o ! -type d -printf '%p %m %l\n' -type f -exec sha256sum {} \\; | sort`).out.replaceAll(/keelson-lifecycle-test-[0-9a-f]{8}/g, "ID");
const AGENT = "cd /workspace; export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@example.invalid GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@example.invalid;";

test("an instance killed in the middle of its work gives all of it to a new one, and runs nothing the agent planted", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  withModel(id);
  await keelson(["run", id, "REMEMBER plover"]);
  const made = inPart(id, "agent", `set -e; ${AGENT}
echo one > one.txt; git add one.txt; git commit -qm one; git branch side; git tag -a t1 -m tag; git branch at-base HEAD~1
echo lost > lost.txt; git add lost.txt; git commit -qm 'a lost one'; git rev-parse HEAD; git reset -q --hard HEAD~1
echo s1 >> one.txt; git stash -qm 'the first'; echo s2 >> one.txt; git stash -qm 'the second'
echo staged > both.txt; git add both.txt; echo not staged > both.txt; rm README.md
printf 'a\r\nb\n' > crlf.txt; chmod +x crlf.txt; ln -s /etc/passwd link; echo x > 'odd "na	me
$(touch x)'; printf '\\377\\000' > bytes; mkdir -p deep/er; echo d > deep/er/file
echo .env >> .gitignore; echo SECRET=1 > .env; mkdir -p node_modules/mine; echo x > node_modules/mine/x
echo changed > node_modules/made; git add -f node_modules/made
echo '*.txt text eol=lf' > .gitattributes`);
  assert.equal(made.code, 0, made.err);
  const before = facts(id);
  // Programs of the agent's that Git runs for a command as plain as "git status".
  const planted = inPart(id, "agent", `set -e; cd /workspace
printf '#!/bin/sh\necho ran >> ran\ncat\n' > .git/evil; chmod +x .git/evil
for hook in post-checkout post-index-change reference-transaction pre-commit post-merge post-rewrite; do cp .git/evil .git/hooks/$hook; done
echo '* filter=evil diff=evil' > .git/info/attributes
for name in filter.evil.clean filter.evil.smudge filter.evil.process diff.evil.textconv diff.external core.fsmonitor core.pager core.sshCommand core.editor gpg.program credential.helper; do git config $name "$PWD/.git/evil"; git config --global $name "$PWD/.git/evil"; done
git config core.fsmonitor .git/evil; git config filter.evil.clean .git/evil; git config --unset filter.evil.process; git config --global --unset filter.evil.process
touch one.txt; git status > /dev/null 2>&1 || true; test -s ran; rm ran`);
  assert.equal(planted.code, 0, planted.err);
  assert.equal(sh("docker", ["kill", `keelson-${id}-agent`]).status, 0);
  assert.equal(await status(id), "stopped");

  const r = await down(id);
  assert.equal(r.stdout, `${id}: removed. Saved: changed files, 1 commit, 2 stashes, 1 commit on no branch. keelson up --resume ${id} brings it back\n`);
  assert.match(r.progress, /not saved, because Git ignores it: \.env, generated\/, node_modules\/mine\/\n/);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(short(await logOf(id)).slice(-2), ["save_work ok", "destroy ok"]);
  assert.match((await keelson(["list", "--saved"])).stdout, new RegExp(`^${id} +${NAME} +\\d+s ago +changed files, 1 commit, 2 stashes, 1 commit on no branch$`, "m"));

  // The base branch has moved. The work comes back on the commit it was made on.
  const first = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "moved");
  try {
    const wrong = await keelson(["up", "--resume", id, manifest(), "--source", repo]);
    assert.match(wrong.stderr, new RegExp(`started from ${first}, and .* Check that commit out there first`));
    assert.deepEqual(leftovers(), []);
  } finally {
    git("reset", "-q", "--hard", first);
  }
  const back = await again(id);
  // None of the planted programs ran, on the way out or in: each leaves a file.
  assert.equal(facts(back), before);
  // One that setup made there first, and Git ignores unless it is told not to.
  assert.equal(inPart(back, "agent", "cat /workspace/node_modules/made").out, "changed");
  // One that setup makes again, and only the repository's own settings ignore.
  assert.equal(inPart(back, "agent", "cat /workspace/generated/x").out, "made");
  assert.equal(inPart(back, "agent", "cd /workspace; ls .env ran .git/evil 2>/dev/null; grep -c evil .git/config; ls .git/hooks | grep -v sample; ls -d node_modules/mine 2>/dev/null; true").out, "0");
  assert.equal(inPart(back, "agent", "cd /workspace; git show --format=%s --name-only $(git for-each-ref --format='%(refname)' refs/keelson/lost)").out, "a lost one\n\nlost.txt");
  assert.equal(inPart(back, "agent", `cd /workspace; git fsck --no-dangling 2>&1 | grep -v '^notice'; git log -1 --format=%H ${made.out}; ls -d /tmp/tmp.* 2>/dev/null; true`).out, made.out);
  withModel(back);
  assert.equal((await keelson(["run", "--continue", back, "again"])).stdout, "HEARD plover\n");
  assert.deepEqual(short(await logOf(back)).slice(0, 3), ["create ok", "start ok", "restore_work ok"]);

  // Saved and brought back again, it is still the same.
  await down(back);
  const third = await again(back);
  assert.equal(facts(third), before);
  await down(third, "--discard");
  for (const each of [id, back]) await down(each, "--discard");
  assert.doesNotMatch((await keelson(["list", "--saved"])).stdout, new RegExp(`${id}|${back}|${third}`));
});

test("work in the middle of a merge, on no branch, comes back as it was, and what can't be saved keeps its instance", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  const made = inPart(id, "agent", `set -e; ${AGENT}
echo a > a.txt; git add a.txt; git commit -qm a; git branch theirs; echo mine > a.txt; git commit -qam mine
git switch -q theirs; echo theirs > a.txt; git commit -qam theirs; git switch -q --detach keelson/${id}; git branch -qD keelson/${id}; git merge theirs > /dev/null || true; cat a.txt; git rev-parse HEAD`);
  assert.equal(made.code, 0, made.err);
  assert.match(made.out, /<<<<<<< HEAD/);
  const r = await down(id);
  assert.match(r.progress, /a merge or a rebase was going on/);
  // The one no branch has is where HEAD is, so it isn't a lost one.
  assert.match(r.stdout, /Saved: changed files, 3 commits\. /);
  const back = await again(id);
  assert.equal(inPart(back, "agent", "cd /workspace; cat a.txt; git rev-parse HEAD; git symbolic-ref -q HEAD || true").out, made.out);
  assert.equal(inPart(back, "agent", "git -C /workspace status --porcelain").out, "M a.txt");

  // A repository in the checkout is a commit's name to Git, and its files would be lost.
  const backend = dockerBackend(createTools({ write() {} }));
  const labels = async () => (await backend.list()).find((g) => g.labels.instance === back)?.labels as NonNullable<Awaited<ReturnType<typeof backend.list>>[number]["labels"]>;
  const read = async (commit: string) => {
    await backend.openCopy(back);
    return readWork({ ...(await labels()), commit }, backend).finally(() => backend.closeCopy(back));
  };
  const base = (await labels()).commit;
  assert.equal((await read(base)).left.unfinished, false);
  // One whose conflicts are settled and staged is still going on.
  inPart(back, "agent", "cd /workspace; git rev-parse theirs > .git/MERGE_HEAD");
  assert.equal((await read(base)).left.unfinished, true);
  inPart(back, "agent", "rm /workspace/.git/MERGE_HEAD");
  inPart(back, "agent", `${AGENT} git init -q lib; cd lib; echo x > f; git add f; git commit -qm lib`);
  await assert.rejects(read(base), /^Error: lib is a repository of its own with work in it, which can't be saved$/);
  const refused = await keelson(["down", back]);
  assert.deepEqual([refused.code, refused.stdout], [1, ""]);
  assert.match(refused.stderr, /isn't removed: lib is a repository of its own .* It is stopped: keelson up --resume/);
  assert.equal(await status(back), "stopped");
  assert.equal((await keelson(["up", "--resume", back])).code, 0);
  // One the base has, a submodule, is told from its own work.
  const sub = inPart(back, "agent", `set -e; ${AGENT} rm a.txt; git reset -q --hard; mv lib /tmp/lib; git -c protocol.file.allow=always submodule --quiet add /tmp/lib lib; git commit -qm submodule; git rev-parse HEAD`);
  assert.equal(sub.code, 0, sub.err);
  assert.equal((await read(sub.out)).changed, false);
  inPart(back, "agent", "echo y > /workspace/lib/f");
  await assert.rejects(read(sub.out), /lib is a repository of its own with work in it/);
  inPart(back, "agent", `${AGENT} cd lib; git commit -qam y`);
  await assert.rejects(read(sub.out), /lib is a repository of its own with work in it/);
  // No repository at all, and more than is saved.
  inPart(back, "agent", "cd /workspace; rm -rf lib; head -c 270000000 /dev/urandom > large");
  await assert.rejects(read(base), /is over 256 MB/);
  // In a commit that was amended it still counts, until what the message says has run.
  const stashed = inPart(back, "agent", `set -e; ${AGENT} for n in 1 2; do echo $n >> README.md; git stash -q; done; git stash list --format=%H`);
  assert.equal(stashed.out.split("\n").length, 2, stashed.err);
  inPart(back, "agent", `${AGENT} git add large; git commit -qm large; git rm -q large; git commit -q --amend --allow-empty -m small
git worktree add -q .wt -b in-worktree; cd .wt; head -c 270000000 /dev/urandom > large; git add large; git commit -qm large; git rm -q large; git commit -q --amend --allow-empty -m small
cd /workspace; git -c core.logAllRefUpdates=false branch no-log; git symbolic-ref HEAD refs/heads/unborn`);
  const amended = await read(base).then(() => "", (e: Error) => e.message);
  assert.match(amended, /is over 256 MB/);
  const advice = inPart(back, "agent", `cd /workspace; ${amended.split("no ref leads to: ")[1]}`);
  assert.equal(advice.code, 0, advice.err);
  inPart(back, "agent", `cd /workspace; git symbolic-ref HEAD refs/heads/keelson/${back}; git worktree remove --force .wt`);
  assert.equal((await read(base)).stashes, 2);
  assert.equal(inPart(back, "agent", "git -C /workspace stash list --format=%H").out, stashed.out);
  inPart(back, "agent", "head -c 270000000 /dev/urandom > /workspace/large");
  inPart(back, "agent", "rm -rf /workspace/large /workspace/.git");
  await assert.rejects(read(base), /there is no Git repository in its checkout/);
  await down(back, "--discard");
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

test("work beside other repositories, worktrees and a split index is saved whole or refused, and nothing of theirs runs", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  const made = inPart(id, "agent", `set -e; ${AGENT}
git branch -D main; git branch main/x; git tag -d a-release; git tag mine
git init -q lib; cd lib; echo old > f; git add f; git commit -qm lib; cd ..; git add lib 2>/dev/null; rm -rf lib/.git; echo new > lib/new.txt
printf 'no-newline/' >> .git/info/exclude
git worktree add -q '.wt/a[b' -b wt; cd '.wt/a[b'; printf '*.crlf text eol=crlf\\n' > .gitattributes; printf 'x\\r\\n' > x.crlf; git add .; git commit -qm converted
git worktree add -q inner -b inner; cd /workspace; printf '!.wt/\\n!.wt/**\\n' >> .gitignore
git update-index --split-index; echo first > two.txt; git add two.txt; echo second > two.txt; ls .git/sharedindex.*`);
  assert.equal(made.code, 0, made.err);
  const r = await down(id);
  assert.match(r.progress, /Git ignores it: generated\/, node_modules\/\n.*though its commits are: the worktree \.wt\/a\[b\/inner, \.wt\/a\[b\n/);
  assert.doesNotMatch(r.progress, /a merge or a rebase/);
  const SAVED = /Saved: changed files, 1 commit\. /;
  assert.match(r.stdout, SAVED);
  const look = "cd /workspace; git for-each-ref --format='%(refname)' refs/heads refs/tags | sed 's/keelson-[^/]*$//'; cat lib/f lib/new.txt two.txt; git show :two.txt; ls -A .wt 2>/dev/null; true";
  const back = await again(id);
  assert.equal(inPart(back, "agent", look).out, "refs/heads/inner\nrefs/heads/keelson/\nrefs/heads/main/x\nrefs/heads/wt\nrefs/tags/mine\nold\nnew\nsecond\nfirst");
  // Keelson's own commits aren't taken for work that was lost.
  assert.match((await down(back)).stdout, SAVED);

  const third = await again(back);
  const backend = dockerBackend(createTools({ write() {} }));
  const labels = (await backend.list()).find((g) => g.labels.instance === third)?.labels;
  assert.ok(labels);
  const refused = async (script: string, why: RegExp) => {
    const did = inPart(third, "agent", `set -e; ${AGENT} ${script}`);
    assert.equal(did.code, 0, did.err);
    await backend.openCopy(third);
    try {
      await assert.rejects(readWork(labels, backend), why);
      assert.equal(inPart(third, "copy", "ls -d /tmp/planted 2>/dev/null; true").out, "");
    } finally {
      await backend.closeCopy(third);
    }
  };
  // The agent's own Git runs what a repository in the index names.
  await refused(`git init -q sub; cd sub; echo x > f; git add f; git commit -qm sub; cd ..; git add sub 2>/dev/null
printf '#!/bin/sh\ntouch /tmp/planted\n' > sub/.git/evil; chmod +x sub/.git/evil; git -C sub config core.fsmonitor .git/evil
git status > /dev/null; ls /tmp/planted`, /sub is a repository of its own with work in it/);
  await refused("git rm -qf --cached sub; rm -f sub/.git/HEAD; for n in $(seq 3000); do echo x > sub/a-file-with-a-long-name-$n; done", /sub is a repository of its own that Git can't read/);
  await refused("rm -rf sub; git worktree prune; git worktree add -q .wt/c -b c; echo x > .wt/c/new", /\.wt\/c is a second worktree with work in it/);
  await refused("cd .wt/c; echo x > README.md; git add README.md; rm new; git show HEAD:README.md > README.md", /\.wt\/c is a second worktree with work in it/);
  await down(third, "--discard");
  for (const each of [id, back]) await down(each, "--discard");
  assert.deepEqual(leftovers(), []);
});

test("a sparse checkout, a broken commit and what is inside another checkout are saved, named or refused", { skip }, async (t) => {
  if (noImage(t)) return;
  const id = await up();
  // Git leaves out a file only once its index is newer than the file.
  const made = inPart(id, "agent", `set -e; ${AGENT} sleep 1; git update-index --refresh > /dev/null || true
git sparse-checkout set --no-cone '/*' '!/test/' '!/src/'; ls -d test src 2>/dev/null || true; git status --porcelain
git update-index --skip-worktree README.md; echo mine >> README.md
echo whole > whole; git add whole; git commit -qm 'a whole one'; echo cut > cut; git add cut; git commit -qm 'one Git cut'; blob=$(git rev-parse HEAD:cut); git reset -q --hard HEAD~2; echo mine >> README.md
rm -f .git/objects/$(echo $blob | cut -c1-2)/$(echo $blob | cut -c3-)
git worktree add -q wt -b wt; echo SECRET=1 > wt/.env; mkdir -p wt/node_modules; echo x > wt/node_modules/x
echo mine > test; git update-index --skip-worktree CLAUDE.md; rm CLAUDE.md; mkdir CLAUDE.md; echo mine > CLAUDE.md/new`);
  assert.deepEqual([made.code, made.out], [0, ""], made.err);
  const r = await down(id);
  assert.match(r.stdout, /Saved: changed files, 1 commit on no branch\. /);
  assert.match(r.progress, /Git ignores it: .*wt\/\.env, wt\/node_modules\/\n/);
  const back = await again(id);
  assert.equal(inPart(back, "agent", "cd /workspace; git status --porcelain; cat test CLAUDE.md/new; tail -n 1 README.md; git log -1 --format=%s $(git for-each-ref --format='%(refname)' refs/keelson/lost)").out, "D CLAUDE.md\n M README.md\n D test/server.test.js\n D test/todos.test.js\n?? test\nmine\nmine\nmine\na whole one");

  const backend = dockerBackend(createTools({ write() {} }));
  const labels = (await backend.list()).find((g) => g.labels.instance === back)?.labels;
  assert.ok(labels);
  const read = async (commit = labels.commit) => {
    await backend.openCopy(back);
    return readWork({ ...labels, commit }, backend).finally(() => backend.closeCopy(back));
  };
  // A worktree elsewhere: its files aren't in the copy, so nobody can say they are clean.
  const outside = /\/tmp\/wt is a second worktree outside \/workspace, which can't be saved\. .*git worktree prune/;
  assert.equal(inPart(back, "agent", "cd /workspace; git worktree add -q /tmp/wt -b elsewhere; echo x > /tmp/wt/new").code, 0);
  await assert.rejects(read(), outside);
  inPart(back, "agent", "echo ../../../../tmp/wt/.git > /workspace/.git/worktrees/wt/gitdir");
  await assert.rejects(read(), outside);
  inPart(back, "agent", "cd /workspace; echo /tmp/wt/.git > .git/worktrees/wt/gitdir; rm -rf /tmp/wt; git worktree prune");
  assert.equal((await read()).changed, true);
  // Inside a submodule: ignored files are named, and a stash is work.
  const sub = inPart(back, "agent", `set -e; ${AGENT} git init -q /tmp/lib; cd /tmp/lib; echo .env > .gitignore; git add .; git commit -qm lib
cd /workspace; git -c protocol.file.allow=always submodule --quiet add /tmp/lib lib; git commit -qm submodule; echo S=1 > lib/.env; git rev-parse HEAD`);
  assert.equal(sub.code, 0, sub.err);
  assert.ok((await read(sub.out)).left.ignored.includes("lib/.env"));
  assert.equal(inPart(back, "agent", `${AGENT} cd lib; echo x >> .gitignore; git stash -q`).code, 0);
  await assert.rejects(read(sub.out), /lib is a repository of its own with work in it/);
  // So is what is staged there, though the file is as it was.
  assert.equal(inPart(back, "agent", `${AGENT} cd lib; git stash drop -q; git show HEAD:.gitignore > /tmp/was; echo x >> .gitignore; git add .gitignore; cp /tmp/was .gitignore`).code, 0);
  await assert.rejects(read(sub.out), /lib is a repository of its own with work in it/);
  await down(back, "--discard");
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});

// Plan step 1.9: one pass as a user makes it, each command a process of its own and judged
// by what it prints. It is in this file because every command looks at every instance, and
// tests in one file run one after another.
test("from a build to a change made in an instance, its removal, and the change in a new one", { skip }, async (t) => {
  if (noImage(t)) return;
  const keelsonProcess = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [args[0] === "build" ? CLI : DEV, ...args], { cwd: repo, encoding: "utf8", input, env: ENV, timeout: 15 * 60_000 });
    assert.equal(r.status, 0, `keelson ${args.join(" ")}: ${r.stderr.slice(-3000)}`);
    return r.stdout;
  };
  const works = (...args: string[]) => keelsonProcess(args);
  const shell = (id: string, typed: string) => keelsonProcess(["attach", "--shell", id], `${typed}\nexit\n`);
  assert.match(works("validate"), /^keelson\.yaml: valid/);
  assert.match(works("build", "--source", ".", "--platform", platform), /keelson\.lock: written\n$/);
  const up = works("up", "keelson.yaml", "--source", ".");
  const id = /^(\S+): running, on branch keelson\/\1 from [0-9a-f]{40}\n$/.exec(up)?.[1] as string;
  assert.ok(id, up);
  assert.match(works("list"), new RegExp(`^${id} +dev-owner +\\S+ +\\d+\\.\\dk +running$`, "m"));

  withModel(id);
  assert.match(works("run", id, `REMEMBER curlew\n${call("Write", { file_path: "/workspace/feature.txt", content: "made here" })}`), /^RESULT /);
  const tried = shell(id, "cat feature.txt; npm test 2>&1 | tail -n 9; git add feature.txt; git -c user.name=a -c user.email=a@example.invalid commit -qm 'the feature'");
  assert.match(tried, /^made here[^]*\bfail 0\b/);
  assert.equal(works("down", id), `${id}: removed. Saved: 1 commit. keelson up --resume ${id} brings it back\n`);
  assert.deepEqual(leftovers(), []);
  assert.ok(!works("list").includes(id));
  assert.match(works("list", "--saved"), new RegExp(`^${id} `, "m"));

  const back = /^(\S+): running, on branch keelson\/\1 from /.exec(works("up", "--resume", id, "keelson.yaml", "--source", "."))?.[1] as string;
  assert.notEqual(back, id);
  withModel(back);
  assert.equal(works("run", "--continue", back, "what was it?"), "HEARD curlew\n");
  assert.equal(shell(back, "git log -1 --format=%s; cat feature.txt; git branch --show-current"), `the feature\nmade herekeelson/${back}\n`);
  assert.equal(works("down", "--discard", back), `${back}: removed\n`);
  assert.equal(works("down", "--discard", id), `${id}: removed\n`);
  assert.ok(!works("list", "--saved").includes(id));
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
  assert.equal(asksModel(id), "502");
  await down(id, "--discard");
  assert.deepEqual(leftovers(), []);
});
