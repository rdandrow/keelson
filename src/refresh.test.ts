// Which image an instance starts from, with stand-ins for Docker and Git. The build on
// top of the locked image is run for real in lifecycle.docker.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { managedSettings, setupScript } from "./image.ts";
import type { Lock } from "./lock.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { checkLock, instanceImages, type ImageOptions } from "./refresh.ts";
import { Failure, type ExecOptions, type ExecResult, type Tools } from "./tools.ts";

const hex = (c: string, n = 64) => c.repeat(n);
const LOCKED = hex("1", 40);
const MOVED = hex("2", 40);
const IMAGE = `sha256:${hex("d")}`;
const KEEPER = `sha256:${hex("e")}`;
const BUILT = `sha256:${hex("f")}`;

function manifest(image = "", rest = ""): Manifest {
  const r = validateManifest(
    `version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: https://github.com/example/sample\nruntime: claude-code\nimage:\n  base: node:24-bookworm\n  setup:\n    - npm ci\n  setup_inputs: [package.json, a b.txt]\n${image}${rest}`,
    "0.1.0",
  );
  assert.ok(r.ok, JSON.stringify(r));
  return r.manifest;
}
const lock = (more: Partial<Lock> = {}): Lock => ({
  version: 0,
  keelson: "0.1.0",
  source: { repo: "https://github.com/example/sample", commit: LOCKED },
  base: { image: "node:24-bookworm", digest: `sha256:${hex("b")}` },
  runtime: { name: "claude-code", version: "2.1.332", sha256: { "linux/amd64": hex("a"), "linux/arm64": hex("c") } },
  marketplaces: [],
  image: { "linux/arm64": IMAGE },
  keeper: { "linux/arm64": KEEPER },
  ...more,
});

// Docker and Git, as a list of the commands they were given. `answer` can replace a
// reply. The image holds `given`'s rules, and a build's image holds `commit`.
function fake(given: Manifest, commit = MOVED, answer: (args: readonly string[]) => Partial<ExecResult> | undefined = () => undefined) {
  const calls: (readonly string[])[] = [];
  const options: ExecOptions[] = [];
  let inputs: string | undefined;
  const reply = (args: readonly string[]): Partial<ExecResult> => {
    if (args[0] === "ls-remote") return { stdout: `${MOVED}\t${args.at(-1)}\n` };
    if (args[0] === "info") return { stdout: "io.containerd.snapshotter" };
    if (args[0] === "run" && args.includes("cat")) return { stdout: setupScript(given.image.setup) + managedSettings(given) };
    if (args[0] === "run") return { stdout: `${commit}\n` };
    if (args[0] === "buildx") {
      inputs = readFileSync(join(args.at(-1) as string, "setup-inputs"), "utf8");
      for (const file of ["refresh.sh", "restore.sh"]) readFileSync(join(args.at(-1) as string, file));
      writeFileSync(args[args.indexOf("--metadata-file") + 1] as string, JSON.stringify({ "containerimage.digest": BUILT }));
    }
    return {};
  };
  const tools: Tools = {
    async exec(_command, args, given = {}) {
      calls.push(args);
      options.push(given);
      return { code: 0, stdout: "", stderr: "", ...reply(args), ...answer(args) };
    },
    fetchText: async () => "",
    log() {},
  };
  return { tools, calls, options, inputs: () => inputs, build: () => calls.find((c) => c[0] === "buildx") };
}

const options = (more: Partial<ImageOptions> = {}): ImageOptions => ({
  manifest: manifest(),
  lock: lock(),
  platform: "linux/arm64",
  labels: { instance: "sample-1", owner: "someone", ownerId: "7", project: "sample", repo: "https://github.com/example/sample", created: "2026-01-01T00:00:00Z", version: "0.1.0", runMaxTurns: "100", runMaxTime: "1h", githubApp: "", githubRepository: "" },
  keelsonRoot: fileURLToPath(new URL("..", import.meta.url)),
  ...more,
});
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message);
const LOCKED_REF = `keelson-local/sample:linux-arm64-${hex("d", 12)}@${IMAGE}`;

test("the locked image is used as it is while the base branch hasn't moved", async () => {
  const f = fake(manifest());
  const r = await instanceImages(options({ commit: LOCKED }), f.tools);
  assert.deepEqual(r, { image: LOCKED_REF, keeper: `keelson-keeper:linux-arm64-${hex("e", 12)}@${KEEPER}`, commit: LOCKED });
  assert.equal(f.build(), undefined);
  // A commit that was read with the rules isn't read again: the two could differ.
  assert.ok(!f.calls.some((c) => c[0] === "ls-remote"));
  assert.ok(!f.calls.some((c) => c[0] === "pull"));
});

test("a base branch that moved gets an image of the instance's own, on the locked one", async () => {
  const f = fake(manifest());
  const r = await instanceImages(options(), f.tools);
  assert.deepEqual([r.image, r.commit], [`keelson-instance@${BUILT}`, MOVED]);
  const build = f.build() ?? [];
  for (const arg of [
    `IMAGE=${LOCKED_REF}`, `SOURCE=https://github.com/example/sample.git#${MOVED}`, "SOURCE_KIND=git", "keelson-instance:sample-1",
    // Whatever removes the group finds the image by these.
    "keelson.instance=sample-1", "keelson.owner_id=7", `keelson.commit=${MOVED}`,
  ]) assert.ok(build.includes(arg), arg);
  assert.equal(f.inputs(), "package.json\na b.txt\n");
});

test("with the owner's sign-in, the base branch is read and cloned with it, as a secret of the build", async () => {
  const TOKEN = "ghu_0123456789abcdefghij";
  const f = fake(manifest());
  await instanceImages(options({ token: TOKEN }), f.tools);
  const read = f.options[f.calls.findIndex((c) => c[0] === "ls-remote")];
  assert.equal(read?.env?.["GIT_CONFIG_KEY_0"], "http.https://github.com/example/sample.extraheader");
  const at = f.calls.findIndex((c) => c[0] === "buildx");
  const build = f.calls[at] as readonly string[];
  assert.equal(build[build.indexOf("--secret") + 1], "id=GIT_AUTH_TOKEN.github.com,env=KEELSON_GIT_TOKEN");
  assert.deepEqual(f.options[at]?.env, { KEELSON_GIT_TOKEN: TOKEN });
  assert.ok(!JSON.stringify(f.calls).includes(TOKEN));
  // Without one, nothing is added.
  const plain = fake(manifest());
  await instanceImages(options(), plain.tools);
  assert.ok(!plain.build()?.includes("--secret"));
  assert.ok(plain.options.every((o) => o.env?.["KEELSON_GIT_TOKEN"] === undefined && o.env?.["GIT_CONFIG_COUNT"] === undefined));
});

test("--source builds from the checkout even at the locked commit, which only the image can say", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "keelson-refresh-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const f = fake(manifest(), LOCKED);
  const r = await instanceImages(options({ sourceDir: dir }), f.tools);
  assert.deepEqual([r.image, r.commit], [`keelson-instance@${BUILT}`, LOCKED]);
  assert.ok(f.build()?.includes(`app=${join(dir, ".git")}`));
});

test("an image that doesn't hold the commit it was built for is refused", async () => {
  for (const [commit, reply] of [[LOCKED, {}], [MOVED, { code: 1 }], ["nonsense", {}]] as const) {
    const f = fake(manifest(), commit, (args) => (args.includes("rev-parse") ? reply : undefined));
    await assert.rejects(instanceImages(options(), f.tools), failure(/doesn't hold the base branch's commit/));
  }
});

test("an image built with other rules than the manifest's is refused", async () => {
  const other = manifest("", "agent:\n  plugins:\n    marketplaces: [{github: a/b}]\n    enabled: [x@b]\n");
  await assert.rejects(instanceImages(options({ commit: LOCKED }), fake(other).tools), failure(/built with other setup commands, plugins or settings/));
  const f = fake(manifest(), MOVED, (args) => (args.includes("cat") ? { stdout: "" } : undefined));
  await assert.rejects(instanceImages(options({ commit: LOCKED }), f.tools), failure(/built with other setup commands/));
});

test("an image that isn't here is pulled by digest from the registry, or named when there is none", async () => {
  const missing = (args: readonly string[]) => (args[0] === "image" ? { code: 1 } : undefined);
  await assert.rejects(
    instanceImages(options({ commit: LOCKED }), fake(manifest(), MOVED, missing).tools),
    failure(new RegExp(`isn't on this machine \\(keelson-local/sample@${IMAGE}\\)`)),
  );
  const m = manifest("  registry: ghcr.io/example/sample\n");
  const f = fake(m, MOVED, missing);
  const r = await instanceImages(options({ manifest: m, commit: LOCKED }), f.tools);
  assert.deepEqual(f.calls.filter((c) => c[0] === "pull"), [["pull", `ghcr.io/example/sample@${IMAGE}`], ["pull", `ghcr.io/example/sample/keeper@${KEEPER}`]]);
  assert.equal(r.image, `ghcr.io/example/sample:linux-arm64-${hex("d", 12)}@${IMAGE}`);
  const refused = fake(m, MOVED, (args) => missing(args) ?? (args[0] === "pull" ? { code: 1 } : undefined));
  await assert.rejects(instanceImages(options({ manifest: m, commit: LOCKED }), refused.tools), failure(/can't pull ghcr\.io/));
});

test("a setup input that can't be handed to the build one to a line is refused", async () => {
  const m = manifest();
  m.image.setup_inputs = ["a\nb"];
  await assert.rejects(instanceImages(options({ manifest: m }), fake(m).tools), failure(/can't hold a line break: a\\u000ab/));
});

test("a lock file for another project, base or set of marketplaces is stale, and one without this platform says what to build", () => {
  assert.doesNotThrow(() => checkLock(manifest(), lock(), "linux/arm64"));
  const market = { github: "a/b", commit: LOCKED };
  for (const [more, why] of [
    [{ source: { repo: "https://github.com/example/other", commit: LOCKED } }, /another project\.repo/],
    [{ base: { image: "node:26", digest: IMAGE } }, /another image\.base/],
    [{ marketplaces: [market] }, /another list of plugin marketplaces/],
    [{ image: { "linux/amd64": IMAGE } }, /no image for linux\/arm64.*keelson build --platform linux\/arm64/],
    [{ keeper: { "linux/amd64": IMAGE } }, /no image for linux\/arm64/],
  ] as [Partial<Lock>, RegExp][]) {
    assert.throws(() => checkLock(manifest(), lock(more), "linux/arm64"), failure(why));
  }
  assert.throws(() => checkLock(manifest("", "agent:\n  mcp: [github]\n"), lock(), "linux/arm64"), failure(/agent\.mcp lists github/));
  assert.throws(() => checkLock(manifest("  registry: --flag\n"), lock(), "linux/arm64"), failure(/isn't an image name/));
});
