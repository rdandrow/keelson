import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, digestTag, imageName, keeperName, platformTag, type BuildOptions } from "./build.ts";
import { serializeLock, validateLock, type Lock } from "./lock.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { CLAUDE_CODE_VERSION, SIGNING_KEY } from "./runtime.ts";
import { Failure, type ExecOptions, type ExecResult, type Tools } from "./tools.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const hex = (c: string, n = 64) => c.repeat(n);
const BASE_DIGEST = `sha256:${hex("b")}`;
const HEAD = hex("1", 40);
const MARKET = hex("2", 40);

function manifest(extra = "", repo = "https://github.com/example/sample"): Manifest {
  const r = validateManifest(
    `version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: ${repo}\nruntime: claude-code\nimage:\n  base: node:24-bookworm\n  setup:\n    - npm ci\n${extra}`,
    "0.1.0",
  );
  assert.ok(r.ok, JSON.stringify(r));
  return r.manifest;
}

const PLUGINS = "agent:\n  plugins:\n    marketplaces:\n      - github: example/plugins\n    enabled:\n      - one@plugins\n";

interface Call {
  command: string;
  args: readonly string[];
  options: ExecOptions;
}

// Stands in for Docker, Git and the network. `answers` can replace the reply to a
// call; by default everything succeeds the way the real tools answer.
function fake(answer: (call: Call) => Partial<ExecResult> | undefined = () => undefined) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetched: string[] = [];
  const contexts: Record<string, string>[] = [];
  let builds = 0;
  const tools: Tools = {
    async exec(command, args, options = {}) {
      const call = { command, args, options };
      calls.push(call);
      const given = answer(call);
      const reply = (r: Partial<ExecResult>): ExecResult => ({ code: 0, stdout: "", stderr: "", ...r, ...given });
      if (command === "git" && args[0] === "ls-remote") {
        const ref = args.at(-1) as string;
        return reply({ stdout: `${ref === "HEAD" ? MARKET : HEAD}\t${ref}\n` });
      }
      if (command === "docker" && args[1] === "imagetools") return reply({ stdout: JSON.stringify({ digest: BASE_DIGEST }) });
      if (command === "docker" && args[1] === "build") {
        builds++;
        const context = args.at(-1) as string;
        // What the build context held when Docker was given it.
        const held: Record<string, string> = {};
        for (const name of ["managed-settings.json", "seed-plugins.sh", "setup.sh", "fetch-runtime.sh", "gh-config.yml", "relay.c"]) {
          if (existsSync(`${context}/${name}`)) held[name] = readFileSync(`${context}/${name}`, "utf8");
        }
        contexts.push(held);
        const r = reply({});
        if (r.code === 0 && given?.stdout !== "no metadata") {
          const digest = given?.stdout ?? `sha256:${hex(builds.toString(16))}`;
          writeFileSync(args[args.indexOf("--metadata-file") + 1] as string, JSON.stringify({ "containerimage.digest": digest }));
        }
        return { ...r, stdout: "" };
      }
      if (command === "docker" && args[0] === "run") return reply({ stdout: args.includes("status") ? "" : `${hex("3", 40)}\n` });
      if (command === "docker" && args[0] === "info") return reply({ stdout: '[["driver-type","io.containerd.snapshotter.v1"]]\n' });
      return reply({});
    },
    async fetchText(url) {
      fetched.push(url);
      return JSON.stringify({
        version: CLAUDE_CODE_VERSION,
        platforms: { "linux-x64": { checksum: hex("a") }, "linux-arm64": { checksum: hex("c") } },
      });
    },
    log: (line) => void logs.push(line),
  };
  return { tools, calls, logs, fetched, contexts };
}

// A directory that looks like a Git checkout to the build: it has a .git/HEAD.
function checkout(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "keelson-build-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return dir;
}

function options(more: Partial<BuildOptions> = {}): BuildOptions {
  return { manifest: manifest(PLUGINS), platforms: ["linux/arm64"], update: false, push: false, keelsonRoot: ROOT, keelsonVersion: "0.1.0", ...more };
}

// The value that follows each `--build-arg` in a call, as a record.
function buildArgs(call: Call): Record<string, string> {
  const pairs = call.args.flatMap((a, i) => (a === "--build-arg" ? [call.args[i + 1] as string] : []));
  return Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
}

const isBuild = (c: Call) => c.command === "docker" && c.args[1] === "build";

test("a first build resolves everything and returns a lock that says what it used", async () => {
  const f = fake();
  const r = await build(options({ platforms: ["linux/amd64", "linux/arm64"] }), f.tools);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.lock, {
    version: 0,
    keelson: "0.1.0",
    source: { repo: "https://github.com/example/sample", commit: HEAD },
    base: { image: "node:24-bookworm", digest: BASE_DIGEST },
    runtime: { name: "claude-code", version: CLAUDE_CODE_VERSION, sha256: { "linux/amd64": hex("a"), "linux/arm64": hex("c") } },
    marketplaces: [{ github: "example/plugins", commit: MARKET }],
    image: { "linux/amd64": `sha256:${hex("1")}`, "linux/arm64": `sha256:${hex("3")}` },
    keeper: { "linux/amd64": `sha256:${hex("2")}`, "linux/arm64": `sha256:${hex("4")}` },
  } satisfies Lock);
  assert.deepEqual(validateLock(serializeLock(r.lock)), { ok: true, lock: r.lock });
  assert.deepEqual(f.fetched, [`https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/manifest.json`]);
});

test("the project image is built from the pinned base, runtime and source, one platform at a time", async () => {
  const f = fake();
  await build(options({ platforms: ["linux/amd64", "linux/arm64"] }), f.tools);
  const builds = f.calls.filter(isBuild);
  assert.equal(builds.length, 4);
  const [project, keeper] = builds as [Call, Call];
  assert.deepEqual(buildArgs(project), {
    BASE: `node:24-bookworm@${BASE_DIGEST}`,
    RUNTIME_VERSION: CLAUDE_CODE_VERSION,
    RUNTIME_SHA256_AMD64: hex("a"),
    RUNTIME_SHA256_ARM64: hex("c"),
    SIGNER_FINGERPRINT: SIGNING_KEY,
    SOURCE_KIND: "git",
    SOURCE: `https://github.com/example/sample.git#${HEAD}`,
  });
  const arg = (c: Call, name: string) => c.args[c.args.indexOf(name) + 1];
  assert.equal(arg(project, "--platform"), "linux/amd64");
  assert.equal(arg(project, "--tag"), "keelson-local/sample:linux-amd64");
  assert.equal(arg(project, "--file"), `${ROOT}docker/project.Dockerfile`);
  // Without these the digest Docker reports is a list's, which `docker run` by
  // digest doesn't take.
  assert.ok(project.args.includes("--provenance=false") && project.args.includes("--sbom=false") && project.args.includes("--load"));
  assert.equal(arg(keeper, "--tag"), "keelson-keeper:linux-amd64");
  assert.equal(arg(keeper, "--file"), `${ROOT}docker/keeper.Dockerfile`);
  assert.equal(arg(keeper, "--build-context"), `keelson=${ROOT}`);
  assert.deepEqual(builds.map((c) => arg(c, "--platform")), ["linux/amd64", "linux/amd64", "linux/arm64", "linux/arm64"]);
  // The context holds what the Dockerfile copies, made from this manifest.
  const held = f.contexts[0] ?? {};
  assert.deepEqual(JSON.parse(held["managed-settings.json"] ?? "").enabledPlugins, { "one@plugins": true });
  assert.match(held["seed-plugins.sh"] ?? "", new RegExp(`marketplace add 'example/plugins#${MARKET}' --json`));
  assert.match(held["setup.sh"] ?? "", /\nnpm ci\n$/);
  assert.equal(held["fetch-runtime.sh"], readFileSync(`${ROOT}docker/fetch-runtime.sh`, "utf8"));
  assert.equal(held["relay.c"], readFileSync(`${ROOT}docker/relay.c`, "utf8"));
  assert.equal(held["gh-config.yml"], "http_unix_socket: /run/keelson/gh.sock\nprompt: disabled\n");
  // Nothing is left behind, and Git ran away from the user's directory.
  const context = project.args.at(-1) as string;
  assert.ok(!existsSync(context));
  const git = f.calls.find((c) => c.command === "git") as Call;
  assert.equal(git.options.cwd, context);
  // It asks nothing, and uses none of the sign-ins this machine's Git holds.
  assert.deepEqual(git.options.env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" });
  assert.deepEqual(git.args.slice(0, 2), ["ls-remote", "--"]);
  // The project's own repository is read the same way as a marketplace.
  assert.deepEqual(f.calls.filter((c) => c.command === "git").map((c) => c.options.env?.["GIT_CONFIG_KEY_0"]), ["credential.helper", "credential.helper"]);
  assert.ok(f.calls.some((c) => c.command === "git" && c.args.at(-1) === "refs/heads/main"));
});

test("a later build keeps the lock file's base digest, marketplace commits and checksums", async () => {
  const first = await build(options(), fake().tools);
  assert.ok(first.ok);
  const previous = structuredClone(first.lock);
  previous.base.digest = `sha256:${hex("9")}`;
  (previous.marketplaces[0] as { commit: string }).commit = hex("8", 40);
  previous.runtime.sha256 = { "linux/amd64": hex("7"), "linux/arm64": hex("6") };
  const f = fake();
  const r = await build(options({ previous }), f.tools);
  assert.ok(r.ok);
  assert.equal(r.lock.base.digest, `sha256:${hex("9")}`);
  assert.deepEqual(r.lock.marketplaces, [{ github: "example/plugins", commit: hex("8", 40) }]);
  assert.deepEqual(r.lock.runtime.sha256, { "linux/amd64": hex("7"), "linux/arm64": hex("6") });
  assert.deepEqual(f.fetched, []);
  assert.ok(!f.calls.some((c) => c.args[1] === "imagetools"));
  // The app's code is resolved at every build.
  assert.deepEqual(f.calls.filter((c) => c.command === "git").map((c) => c.args.at(-1)), ["refs/heads/main"]);
  assert.equal(r.lock.source.commit, HEAD);
});

test("--update resolves the base image and the marketplaces again", async () => {
  const first = await build(options(), fake().tools);
  assert.ok(first.ok);
  const previous = structuredClone(first.lock);
  previous.base.digest = `sha256:${hex("9")}`;
  (previous.marketplaces[0] as { commit: string }).commit = hex("8", 40);
  const r = await build(options({ previous, update: true }), fake().tools);
  assert.ok(r.ok);
  assert.equal(r.lock.base.digest, BASE_DIGEST);
  assert.deepEqual(r.lock.marketplaces, [{ github: "example/plugins", commit: MARKET }]);
});

test("a lock file for another base image, marketplace or runtime version isn't kept", async () => {
  const first = await build(options(), fake().tools);
  assert.ok(first.ok);
  const previous = structuredClone(first.lock);
  previous.base = { image: "node:22-bookworm", digest: `sha256:${hex("9")}` };
  previous.marketplaces = [{ github: "example/other", commit: hex("8", 40) }];
  previous.runtime.version = "2.1.331";
  previous.runtime.sha256 = { "linux/amd64": hex("7"), "linux/arm64": hex("6") };
  const f = fake();
  const r = await build(options({ previous }), f.tools);
  assert.ok(r.ok);
  assert.equal(r.lock.base.digest, BASE_DIGEST);
  assert.deepEqual(r.lock.marketplaces, [{ github: "example/plugins", commit: MARKET }]);
  assert.deepEqual(r.lock.runtime.sha256, { "linux/amd64": hex("a"), "linux/arm64": hex("c") });
  assert.equal(f.fetched.length, 1);
});

test("a base image named by digest is used as it is", async () => {
  const pinned = `node@sha256:${hex("d")}`;
  const f = fake();
  const m = manifest();
  m.image.base = pinned;
  const r = await build(options({ manifest: m }), f.tools);
  assert.ok(r.ok);
  assert.deepEqual(r.lock.base, { image: pinned, digest: `sha256:${hex("d")}` });
  assert.equal(buildArgs(f.calls.find(isBuild) as Call)["BASE"], pinned);
  assert.ok(!f.calls.some((c) => c.args[1] === "imagetools"));
});

test("a source directory gives the build its .git only, and its commit is read inside the image", async (t) => {
  const dir = checkout(t);
  const f = fake();
  const r = await build(options({ sourceDir: dir }), f.tools);
  assert.ok(r.ok, JSON.stringify(r));
  const project = f.calls.find(isBuild) as Call;
  assert.equal(buildArgs(project)["SOURCE_KIND"], "directory");
  assert.equal(buildArgs(project)["SOURCE"], undefined);
  // The clone in the image points back at the project's repository.
  assert.equal(buildArgs(project)["ORIGIN"], "https://github.com/example/sample");
  // Docker is given the .git directory and nothing else of the checkout.
  assert.equal(project.args[project.args.indexOf("--build-context") + 1], `app=${join(dir, ".git")}`);
  // No Git on the host for a checkout: the only Git call reads the marketplace.
  assert.deepEqual(f.calls.filter((c) => c.command === "git").map((c) => c.args.at(-1)), ["HEAD"]);
  const runs = f.calls.filter((c) => c.args[0] === "run");
  // Git is the entrypoint, whatever the base image's own is, and has no network.
  assert.deepEqual(runs.map((c) => c.args), [[
    "run", "--rm", "--network", "none", "--platform", "linux/arm64", "--entrypoint", "git", `keelson-local/sample@sha256:${hex("1")}`,
    "-C", "/workspace", "rev-parse", "HEAD",
  ]]);
  assert.equal(r.lock.source.commit, hex("3", 40));
  assert.ok(f.logs.some((l) => l.includes("changes that aren't committed are left out")), f.logs.join("\n"));
  const noCommit = await build(options({ sourceDir: dir }), fake((c) => (c.args[0] === "run" ? { code: 128, stdout: "", stderr: "fatal: bad revision\n" } : undefined)).tools);
  assert.deepEqual(noCommit, { ok: false, error: "the source directory isn't a Git checkout with a commit: fatal: bad revision" });
});

test("a slash at the end of project.repo doesn't change what is cloned", async (t) => {
  for (const repo of ["https://github.com/example/sample/", "https://github.com/example/sample.git//"]) {
    const f = fake();
    // The manifest's own check takes one slash; the build doesn't rely on it.
    const m = manifest();
    m.project.repo = repo;
    const r = await build(options({ manifest: m }), f.tools);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(f.calls.find((c) => c.command === "git")?.args.at(-2), "https://github.com/example/sample.git");
    assert.equal(buildArgs(f.calls.find(isBuild) as Call)["SOURCE"], `https://github.com/example/sample.git#${HEAD}`);
    // The lock file records the manifest's own words.
    assert.equal(r.lock.source.repo, repo);
  }
  const f = fake();
  await build(options({ manifest: manifest("", "https://github.com/example/sample/"), sourceDir: checkout(t) }), f.tools);
  assert.equal(buildArgs(f.calls.find(isBuild) as Call)["ORIGIN"], "https://github.com/example/sample");
});

test("a --source build reads the commit from every platform's image, and refuses two that differ", async (t) => {
  const dir = checkout(t);
  const both: Partial<BuildOptions> = { sourceDir: dir, platforms: ["linux/amd64", "linux/arm64"] };
  const f = fake();
  const r = await build(options(both), f.tools);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.lock.source.commit, hex("3", 40));
  const runs = f.calls.filter((c) => c.args[0] === "run");
  assert.deepEqual(runs.map((c) => [c.args[c.args.indexOf("--platform") + 1], c.args.find((a) => a.includes("@sha256:"))]), [
    ["linux/amd64", `keelson-local/sample@sha256:${hex("1")}`],
    ["linux/arm64", `keelson-local/sample@sha256:${hex("3")}`],
  ]);
  // A commit made while the first platform was building: the second one cloned it.
  const moved = fake((c) => (c.args[0] === "run" && c.args.includes("linux/arm64") ? { stdout: `${hex("4", 40)}\n` } : undefined));
  const m = manifest(`${PLUGINS}`);
  m.image.registry = "ghcr.io/example/sample";
  assert.deepEqual(await build(options({ ...both, manifest: m, push: true }), moved.tools), {
    ok: false,
    error: `the checkout moved during the build: the linux/amd64 image holds commit ${hex("3", 40)} and the linux/arm64 image holds ${hex("4", 40)}. Build again`,
  });
  assert.ok(!moved.calls.some((c) => c.args[0] === "push"));
});

test("a source directory with no .git directory of its own is refused before Docker builds", async (t) => {
  const dir = checkout(t);
  rmSync(join(dir, ".git"), { recursive: true });
  // A linked worktree and a submodule have a .git file.
  for (const make of [() => {}, () => writeFileSync(join(dir, ".git"), "gitdir: /elsewhere\n")]) {
    make();
    const f = fake();
    assert.deepEqual(await build(options({ sourceDir: dir }), f.tools), {
      ok: false,
      error: `--source must be a Git checkout with its own .git directory: ${dir}`,
    });
    assert.ok(!f.calls.some(isBuild));
  }
});

test("a program that can't be started ends the build with a line, not a crash", async () => {
  const f = fake();
  f.tools.exec = async () => { throw new Error(`spawn docker ENOENT${String.fromCodePoint(27)}[2J`); };
  assert.deepEqual(await build(options(), f.tools), { ok: false, error: "can't run docker: spawn docker ENOENT\\u001b[2J" });
});

test("images are named for the registry when there is one, and pushed only when asked", async () => {
  const m = manifest("  registry: ghcr.io/example/sample\n");
  assert.equal(imageName(m), "ghcr.io/example/sample");
  assert.equal(keeperName(m), "ghcr.io/example/sample/keeper");
  assert.equal(imageName(manifest()), "keelson-local/sample");
  assert.equal(keeperName(manifest()), "keelson-keeper");
  // No project name gives the keeper's local name.
  const namedKeeper = manifest();
  namedKeeper.project.name = "keeper";
  assert.notEqual(imageName(namedKeeper), keeperName(namedKeeper));
  assert.equal(platformTag("x/y", "linux/amd64"), "x/y:linux-amd64");
  const quiet = fake();
  await build(options({ manifest: m }), quiet.tools);
  assert.ok(!quiet.calls.some((c) => c.args[0] === "push"));
  const f = fake();
  const r = await build(options({ manifest: m, push: true }), f.tools);
  assert.ok(r.ok);
  assert.deepEqual(f.calls.filter((c) => c.args[0] === "push").map((c) => c.args[1]), [
    `ghcr.io/example/sample:linux-arm64-${hex("1", 12)}`,
    `ghcr.io/example/sample/keeper:linux-arm64-${hex("2", 12)}`,
  ]);
  assert.deepEqual(await build(options({ push: true }), fake().tools), { ok: false, error: "--push needs image.registry in the manifest" });
  const refused = await build(options({ manifest: m, push: true }), fake((c) => (c.args[0] === "push" ? { code: 1 } : undefined)).tools);
  assert.deepEqual(refused, { ok: false, error: `docker push ghcr.io/example/sample:linux-arm64-${hex("1", 12)} failed (exit 1)` });
  // Nothing is pushed from a build that doesn't end in a valid lock: here the
  // Keelson version isn't one the lock file takes.
  const invalid = fake();
  const unfinished = await build(options({ manifest: m, push: true, keelsonVersion: "0.2.0-rc.1" }), invalid.tools);
  assert.ok(!unfinished.ok && /^the build made a lock file that isn't valid: keelson: /.test(unfinished.error), JSON.stringify(unfinished));
  assert.ok(!invalid.calls.some((c) => c.args[0] === "push"));
});

test("every image built gets a tag of its own, so a later build doesn't take an earlier lock's image away", async () => {
  assert.equal(digestTag("x/y", "linux/amd64", `sha256:${"0123456789abcdef".repeat(4)}`), "x/y:linux-amd64-0123456789ab");
  const f = fake();
  assert.ok((await build(options(), f.tools)).ok);
  assert.deepEqual(f.calls.filter((c) => c.args[0] === "tag").map((c) => c.args), [
    ["tag", `keelson-local/sample@sha256:${hex("1")}`, `keelson-local/sample:linux-arm64-${hex("1", 12)}`],
    ["tag", `keelson-keeper@sha256:${hex("2")}`, `keelson-keeper:linux-arm64-${hex("2", 12)}`],
  ]);
  const refused = await build(options(), fake((c) => (c.args[0] === "tag" ? { code: 1, stderr: "no such image\n" } : undefined)).tools);
  assert.deepEqual(refused, { ok: false, error: `can't tag keelson-local/sample:linux-arm64-${hex("1", 12)}: no such image` });
});

test("what can't be built is refused before Docker runs", async () => {
  // The manifest's own check refuses these repositories first. The build doesn't rely on it.
  const withRepo = (repo: string) => {
    const m = manifest();
    m.project.repo = repo;
    return m;
  };
  const cases: [Partial<BuildOptions>, RegExp][] = [
    [{ manifest: manifest("agent:\n  mcp:\n    - github\n") }, /^agent\.mcp lists github, and Keelson's integrations catalog is empty/],
    [{ manifest: withRepo("git@github.com:example/sample.git") }, /^project\.repo must be an https:\/\/ URL to build from .* pass --source <directory>$/],
    [{ manifest: withRepo("https://github.com/example/sample#main") }, /^project\.repo must be an https:\/\/ URL/],
    [{ manifest: withRepo("--upload-pack=touch") }, /^project\.repo must be an https:\/\/ URL/],
    [{ manifest: manifest("  registry: --output=x\n") }, /^image\.registry isn't an image name/],
    [{ manifest: withRepo("/my projects/app"), sourceDir: ROOT }, /^project\.repo can't hold a space: \/my projects\/app$/],
    [{ platforms: [] }, /^no platform to build$/],
  ];
  for (const [more, expected] of cases) {
    const f = fake();
    const r = await build(options(more), f.tools);
    assert.ok(!r.ok && expected.test(r.error), JSON.stringify(r));
    assert.ok(!f.calls.some(isBuild), "nothing was built");
  }
  for (const base of ["--help", "node 24", `node@sha256:${hex("d", 63)}`, "node@md5:abc"]) {
    const m = manifest();
    m.image.base = base;
    const f = fake();
    const r = await build(options({ manifest: m }), f.tools);
    assert.ok(!r.ok && /^image\.base /.test(r.error), JSON.stringify(r));
    assert.equal(f.calls.length, 0, base);
  }
});

test("a build needs Docker running with the containerd image store, and says so before anything else", async () => {
  const stopped = fake((c) => (c.args[0] === "info" ? { code: 1, stdout: "", stderr: "failed to connect to the docker API\nmore\n" } : undefined));
  assert.deepEqual(await build(options(), stopped.tools), { ok: false, error: "Docker isn't running: failed to connect to the docker API" });
  assert.deepEqual(stopped.calls.map((c) => c.args[0]), ["info"]);
  const older = fake((c) => (c.args[0] === "info" ? { stdout: '[["Backing Filesystem","extfs"]]\n' } : undefined));
  const r = await build(options(), older.tools);
  assert.ok(!r.ok && /^Docker isn't using the containerd image store, which Keelson needs\./.test(r.error), JSON.stringify(r));
  assert.deepEqual(older.calls.map((c) => c.args[0]), ["info"]);
  assert.deepEqual(older.fetched, []);
});

test("a repository that can't be read is signed in for, and the token is the clone's secret and nothing else's", async () => {
  const TOKEN = "ghu_0123456789abcdefghij";
  let asked = 0;
  const signIn = async () => (asked++, TOKEN);
  const hidden = (c: Call) => (c.args.at(-1) === "refs/heads/main" && c.options.env?.["GIT_CONFIG_KEY_1"] === undefined ? { code: 128, stderr: "fatal: could not read Username\n" } : undefined);
  const f = fake(hidden);
  const built = await build(options({ signIn }), f.tools);
  assert.ok(built.ok);
  assert.equal(asked, 1);
  const reads = f.calls.filter((c) => c.command === "git" && c.args.at(-1) === "refs/heads/main");
  assert.deepEqual(reads.map((c) => c.options.env?.["GIT_CONFIG_KEY_1"] !== undefined), [false, true]);
  assert.equal(reads[1]?.options.env?.["GIT_CONFIG_KEY_1"], "http.https://github.com/example/sample.extraheader");
  // The project's build has the secret, by a variable's name. The keeper's clones nothing.
  const [project, keeper] = f.calls.filter(isBuild) as [Call, Call];
  assert.equal(project.args[project.args.indexOf("--secret") + 1], "id=GIT_AUTH_TOKEN.github.com,env=KEELSON_GIT_TOKEN");
  assert.deepEqual(project.options.env, { KEELSON_GIT_TOKEN: TOKEN });
  assert.ok(!keeper.args.includes("--secret"));
  assert.equal(keeper.options.env, undefined);
  // No argument of any command, and nothing the build returns, holds the token.
  assert.ok(!JSON.stringify([f.calls.map((c) => c.args), built]).includes(TOKEN));
  // The marketplaces are public, and are read without it.
  assert.deepEqual(f.calls.find((c) => c.args.at(-1) === "HEAD")?.options.env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" });

  // One that can be read asks for no sign-in, and neither does a checkout.
  asked = 0;
  const open = fake();
  assert.ok((await build(options({ signIn }), open.tools)).ok);
  assert.ok(!open.calls.some((c) => c.args.includes("--secret") || c.options.env?.["KEELSON_GIT_TOKEN"] !== undefined));
  assert.equal(asked, 0);
  // Without a way to sign in, or when the sign-in fails, the build says why.
  const none = await build(options(), fake(hidden).tools);
  assert.deepEqual(none, { ok: false, error: "can't read https://github.com/example/sample.git: fatal: could not read Username" });
  const refused = await build(options({ signIn: async () => Promise.reject(new Failure("this project's keelson.yaml names no GitHub App to sign in through")) }), fake(hidden).tools);
  assert.deepEqual(refused, { ok: false, error: "this project's keelson.yaml names no GitHub App to sign in through" });
  // Only a repository that can't be read: a branch that isn't there is no reason to sign in.
  const missing = await build(options({ signIn }), fake((c) => (c.args.at(-1) === "refs/heads/main" ? { stdout: "" } : undefined)).tools);
  assert.deepEqual([missing.ok, asked], [false, 0]);
});

test("a tool that fails or answers with something else ends the build with the reason", async () => {
  const cases: [(c: Call) => Partial<ExecResult> | undefined, string][] = [
    [(c) => (c.args[1] === "imagetools" ? { code: 1, stderr: "ERROR: not found\nmore\n" } : undefined), "can't resolve the base image node:24-bookworm: ERROR: not found"],
    [(c) => (c.args[1] === "imagetools" ? { stdout: "{}" } : undefined), "Docker gave no digest for the base image node:24-bookworm"],
    [(c) => (c.args[1] === "imagetools" ? { stdout: "not json" } : undefined), "Docker gave no digest for the base image node:24-bookworm"],
    [(c) => (c.args.at(-1) === "HEAD" ? { code: 128, stderr: "fatal: repository not found\n" } : undefined), "can't read https://github.com/example/plugins.git: fatal: repository not found"],
    [(c) => (c.args.at(-1) === "refs/heads/main" ? { stdout: "" } : undefined), "https://github.com/example/sample.git has no refs/heads/main"],
    [(c) => (c.args.at(-1) === "refs/heads/main" ? { stdout: `${HEAD}\trefs/heads/mainline\n` } : undefined), "https://github.com/example/sample.git has no refs/heads/main"],
    [(c) => (c.args.at(-1) === "refs/heads/main" ? { stdout: `main\trefs/heads/main\n` } : undefined), "https://github.com/example/sample.git has no refs/heads/main"],
    [(c) => (isBuild(c) ? { code: 17 } : undefined), "docker buildx build failed for keelson-local/sample:linux-arm64 (exit 17)"],
    [(c) => (isBuild(c) ? { stdout: "no metadata" } : undefined), "Docker reported no digest for keelson-local/sample:linux-arm64"],
    [(c) => (isBuild(c) ? { stdout: "sha256:short" } : undefined), "Docker reported no digest for keelson-local/sample:linux-arm64"],
  ];
  for (const [answer, error] of cases) {
    assert.deepEqual(await build(options(), fake(answer).tools), { ok: false, error });
  }
  const offline = fake();
  offline.tools.fetchText = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
  assert.deepEqual(await build(options(), offline.tools), {
    ok: false,
    error: `can't download the checksum list for Claude Code ${CLAUDE_CODE_VERSION}: getaddrinfo ENOTFOUND`,
  });
  const wrong = fake();
  wrong.tools.fetchText = async () => "{}";
  assert.deepEqual(await build(options(), wrong.tools), {
    ok: false,
    error: `Claude Code ${CLAUDE_CODE_VERSION}: the checksum list isn't for version ${CLAUDE_CODE_VERSION}`,
  });
});

test("text a tool or a manifest supplied is escaped in the build's progress and error", async () => {
  const esc = String.fromCodePoint(27);
  const m = manifest();
  m.project.repo = "https://github.com/e/s\u202e";
  m.image.base = `node:24${esc}[2J`;
  m.image.registry = `ghcr.io/x${esc}[2J`;
  m.project.base_branch = `main${esc}`;
  for (const answer of [() => undefined, (c: Call) => (c.args[0] === "push" ? { code: 1 } : undefined), (c: Call) => (isBuild(c) ? { code: 1 } : undefined)]) {
    const f = fake(answer);
    const r = await build(options({ manifest: m, push: true }), f.tools);
    const printed = [...f.logs, r.ok ? "" : r.error].join("");
    assert.ok(f.logs.length > 2 && printed.includes("\\u001b"), printed);
    assert.ok(!/[\u001b\u202e]/.test(printed), JSON.stringify(printed));
  }
  const r = await build(options(), fake((c) => (c.args[1] === "imagetools" ? { code: 1, stderr: `bad${esc}[2J\n` } : undefined)).tools);
  assert.ok(!r.ok && !r.error.includes(esc) && r.error.includes("\\u001b"), JSON.stringify(r));
});

test("the image build tests are skipped, not broken, where Docker isn't installed", () => {
  const file = fileURLToPath(new URL("./build.docker.test.ts", import.meta.url));
  // No PATH to find docker on, and none of this run's variables (CI among them).
  const r = spawnSync(process.execPath, ["--test", file], { encoding: "utf8", env: { PATH: "/nonexistent" }, timeout: 60_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^ℹ pass 0$/m);
  assert.match(r.stdout, /^ℹ skipped [1-9]/m);
});
