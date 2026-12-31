// Reading the manifest and lock file from a base branch, with real Git and
// repositories made here.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTools } from "./cli.ts";
import { serializeLock, type Lock } from "./lock.ts";
import { readRules } from "./rules.ts";
import { Failure, type Tools } from "./tools.ts";

const hex = (c: string, n = 64) => c.repeat(n);
const manifest = (repo: string, more = "", cpu = 1) =>
  `version: 0\nkeelson: ">=0.1"\nproject:\n  name: sample\n  repo: ${repo}\n${more}runtime: claude-code\nimage:\n  base: node:24-bookworm\nlimits:\n  cpu: ${cpu}\n`;
const lock = (repo: string, digest = "d"): string =>
  serializeLock({
    version: 0,
    keelson: "0.1.0",
    source: { repo, commit: hex("1", 40) },
    base: { image: "node:24-bookworm", digest: `sha256:${hex("b")}` },
    runtime: { name: "claude-code", version: "2.1.332", sha256: { "linux/amd64": hex("a"), "linux/arm64": hex("c") } },
    marketplaces: [],
    image: { "linux/arm64": `sha256:${hex(digest)}` },
    keeper: { "linux/arm64": `sha256:${hex("e")}` },
  } satisfies Lock);

function repository(t: TestContext, branch = "main") {
  const dir = mkdtempSync(join(tmpdir(), "keelson-rules-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "a commit");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", branch);
  return { dir, git, commit };
}

const tools = createTools({ write: () => true });
// The project's repository as its manifest names it, and a repository made here that
// stands in for where GitHub serves it.
const REPO = "https://github.com/example/sample";
const readFrom = (from: string) => readRules(REPO, "0.1.0", tools, from);
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message);

test("with the owner's sign-in, every request to the repository carries it, and no argument does", async (t) => {
  const TOKEN = "ghu_0123456789abcdefghij";
  const r = repository(t);
  r.commit({ "keelson.yaml": manifest(REPO), "keelson.lock": lock(REPO) });
  const seen: { args: readonly string[]; key: string | undefined }[] = [];
  const watching = (given: string | undefined): Tools => ({
    ...tools,
    exec: (command, args, options = {}) => {
      seen.push({ args, key: options.env?.["GIT_CONFIG_KEY_1"] });
      assert.equal(options.env?.["GIT_TERMINAL_PROMPT"], "0");
      assert.equal(options.env?.["GIT_CONFIG_KEY_0"], "credential.helper");
      assert.equal(options.env?.["GIT_CONFIG_COUNT"], given === undefined ? "1" : "3");
      return tools.exec(command, args, options);
    },
  });
  await readRules(REPO, "0.1.0", watching(TOKEN), r.dir, TOKEN);
  assert.ok(seen.some((c) => c.args[0] === "fetch") && seen.every((c) => c.key === `http.${r.dir}.extraheader`));
  assert.ok(!JSON.stringify(seen).includes(TOKEN));
  seen.length = 0;
  await readRules(REPO, "0.1.0", watching(undefined), r.dir);
  assert.ok(seen.some((c) => c.args[0] === "fetch") && seen.every((c) => c.key === undefined));
});

test("the rules are the base branch's, whatever an agent's branch says", async (t) => {
  const r = repository(t);
  const base = r.commit({ "keelson.yaml": manifest(REPO), "keelson.lock": lock(REPO) });
  const before = await readFrom(r.dir);
  assert.equal(before.commit, base);
  assert.equal(before.manifest.limits.cpu, 1);
  // Each file that sets an instance's rules is edited on a work branch, which is also
  // the one checked out.
  r.git("switch", "-q", "-c", "keelson/sample-1");
  for (const files of [{ "keelson.yaml": manifest(REPO, "", 64) }, { "keelson.lock": lock(REPO, "f") }]) {
    r.commit(files);
    // The remote's default branch is still the base branch.
    r.git("symbolic-ref", "HEAD", "refs/heads/main");
    assert.deepEqual(await readFrom(r.dir), before);
    r.git("symbolic-ref", "HEAD", "refs/heads/keelson/sample-1");
  }
  // Once merged they count.
  r.git("switch", "-q", "main");
  r.git("merge", "-q", "keelson/sample-1");
  const after = await readFrom(r.dir);
  assert.deepEqual([after.manifest.limits.cpu, after.lock.image["linux/arm64"]], [64, `sha256:${hex("f")}`]);
});

test("a base branch that isn't the default one is read when both name it", async (t) => {
  const r = repository(t);
  r.commit({ "keelson.yaml": manifest(REPO, "  base_branch: develop\n"), "keelson.lock": lock(REPO) });
  await assert.rejects(readFrom(r.dir), failure(/can't read develop of/));
  r.git("switch", "-q", "-c", "develop");
  const head = r.commit({ "keelson.yaml": manifest(REPO, "  base_branch: develop\n", 3) });
  r.git("switch", "-q", "main");
  const rules = await readFrom(r.dir);
  assert.deepEqual([rules.commit, rules.manifest.limits.cpu], [head, 3]);
  // A chain of branches isn't followed.
  r.git("switch", "-q", "develop");
  r.commit({ "keelson.yaml": manifest(REPO, "  base_branch: other\n") });
  r.git("switch", "-q", "main");
  await assert.rejects(readFrom(r.dir), failure(/keelson\.yaml on main names develop as the base branch, and the one there names other/));
});

test("a Git hook's or alias's own repository isn't touched", async (t) => {
  const r = repository(t);
  r.commit({ "keelson.yaml": manifest(REPO), "keelson.lock": lock(REPO) });
  const mine = repository(t);
  mine.commit({ a: "1" });
  mine.commit({ a: "2" });
  const state = () => [mine.git("rev-list", "--count", "HEAD"), mine.git("config", "--list", "--local"), readdirSync(join(mine.dir, ".git")).sort().join()];
  const before = state();
  process.env["GIT_DIR"] = join(mine.dir, ".git");
  try {
    await readFrom(r.dir);
  } finally {
    delete process.env["GIT_DIR"];
  }
  assert.deepEqual(state(), before);
});

test("a manifest for another repository is refused, and spelling differences aren't another", async (t) => {
  const r = repository(t);
  r.commit({ "keelson.yaml": manifest("https://github.com/example/another"), "keelson.lock": lock(REPO) });
  await assert.rejects(readFrom(r.dir), failure(/is for another repository: https:\/\/github\.com\/example\/another/));
  r.commit({ "keelson.yaml": manifest(`${REPO}.git/`), "keelson.lock": lock(REPO) });
  assert.equal((await readFrom(r.dir)).manifest.project.repo, `${REPO}.git/`);
  // Read from where it is, the rules are fetched from the address itself.
  await assert.rejects(readRules(join(r.dir, "nowhere"), "0.1.0", tools), failure(/can't read .*nowhere/));
});

test("a missing or invalid file, or no repository, ends with a line that says which", async (t) => {
  const r = repository(t);
  r.commit({ README: "x" });
  await assert.rejects(readFrom(r.dir), failure(/can't read keelson\.yaml on main of/));
  r.commit({ "keelson.yaml": "version: 0\n" });
  await assert.rejects(readFrom(r.dir), failure(/keelson\.yaml on main of .* isn't valid: .*project: required/));
  r.commit({ "keelson.yaml": manifest(REPO) });
  await assert.rejects(readFrom(r.dir), failure(/can't read keelson\.lock on main of/));
  r.commit({ "keelson.lock": "{}" });
  await assert.rejects(readFrom(r.dir), failure(/keelson\.lock on main of .* isn't valid: version: required/));
  await assert.rejects(readFrom(join(r.dir, "nowhere")), failure(/can't read .*nowhere/));
});
