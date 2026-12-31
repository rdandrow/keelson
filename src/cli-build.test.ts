// The `build` command's arguments, files and output. What a build does is tested in
// build.test.ts, and against a real Docker in build.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createTools, main, type BuildIo } from "./cli.ts";
import { FAKE_OWNER, fakeIdentity } from "./fake-identity.test-helper.ts";
import { serializeLock, validateLock } from "./lock.ts";

const MANIFEST = `version: 0
keelson: ">=0.1"
project:
  name: sample
  repo: https://github.com/example/sample
runtime: claude-code
image:
  base: node:24-bookworm
`;
const hex = (c: string, n = 64) => c.repeat(n);

// An Io over these files, with tools that answer as Docker and Git do.
function io(files: Record<string, string>) {
  const builds: (readonly string[])[] = [];
  const io: BuildIo = {
    readFile(path) {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      return text;
    },
    exists: (path) => files[path] !== undefined,
    writeFile(path, text) {
      files[path] = text;
    },
    tools: {
      async exec(command, args) {
        if (command === "git") return { code: 0, stdout: `${hex("1", 40)}\t${args.at(-1)}\n`, stderr: "" };
        if (args[0] === "info") return { code: 0, stdout: '[["driver-type","io.containerd.snapshotter.v1"]]', stderr: "" };
        if (args[1] === "imagetools") return { code: 0, stdout: JSON.stringify({ digest: `sha256:${hex("b")}` }), stderr: "" };
        if (args[1] === "build") {
          builds.push(args);
          const digest = `sha256:${hex(args.includes("linux/amd64") ? "a" : "c")}`;
          writeFileSync(args[args.indexOf("--metadata-file") + 1] as string, JSON.stringify({ "containerimage.digest": digest }));
        }
        return { code: 0, stdout: `${hex("3", 40)}\n`, stderr: "" };
      },
      fetchText: async () => JSON.stringify({ version: "2.1.332", platforms: { "linux-x64": { checksum: hex("a") }, "linux-arm64": { checksum: hex("c") } } }),
      log() {},
    },
  };
  return { io, files, builds };
}

const platformsOf = (builds: (readonly string[])[]) => [...new Set(builds.map((b) => b[b.indexOf("--platform") + 1]))];

test("build signs in for a repository it can't read, with what the manifest says, and keeps nothing", async () => {
  const f = io({ "keelson.yaml": `${MANIFEST}github:\n  app_client_id: Iv23liAbCdEfGhIjKlMnOp\n  repository_id: 42\n` });
  const plain = f.io.tools.exec;
  const asked: unknown[] = [];
  const kept: string[] = [];
  const identity = fakeIdentity({
    signIn: async (request) => (asked.push(request), { owner: FAKE_OWNER, credentials: { github: { value: "ghu_0123456789abcdefghij" }, model: null } }),
    keep: async (instance) => void kept.push(instance),
  });
  f.io.tools.exec = async (command, args, options = {}) =>
    command === "git" && args.at(-1) === "refs/heads/main" && options.env?.["GIT_CONFIG_KEY_1"] === undefined ? { code: 128, stdout: "", stderr: "fatal: could not read Username" } : plain(command, args, options);
  const r = await main(["build", "keelson.yaml", "--platform", "linux/arm64"], { ...f.io, identity });
  assert.equal(r.code, 0, r.stderr);
  // For GitHub alone: a build has no use for the model key, and a command that prints it can't fail one.
  assert.deepEqual(asked, [{ repo: "https://github.com/example/sample", githubOnly: true, clientId: "Iv23liAbCdEfGhIjKlMnOp", repositoryId: 42 }]);
  assert.deepEqual(kept, []);
  assert.ok(!JSON.stringify([r, f.files, f.builds]).includes("ghu_"));
  assert.ok(f.builds[0]?.includes("id=GIT_AUTH_TOKEN.github.com,env=KEELSON_GIT_TOKEN"));
  // A sign-in that gives no token for GitHub can't clone.
  const none = await main(["build", "keelson.yaml", "--platform", "linux/arm64"], { ...f.io, identity: fakeIdentity() });
  assert.deepEqual([none.code, none.stderr], [1, "keelson: build failed: the sign-in gave no GitHub token\n"]);
});

test("build writes keelson.lock next to the manifest and prints each platform's digests", async () => {
  const f = io({ "proj/keelson.yaml": MANIFEST });
  const r = await main(["build", "proj/keelson.yaml"], f.io);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    `  linux/amd64  image sha256:${hex("a")}  keeper sha256:${hex("a")}\n  linux/arm64  image sha256:${hex("c")}  keeper sha256:${hex("c")}\nproj/keelson.lock: written\n`,
  );
  const lock = validateLock(f.files["proj/keelson.lock"] ?? "");
  assert.ok(lock.ok, JSON.stringify(lock));
  assert.deepEqual(Object.keys(lock.lock.image), ["linux/amd64", "linux/arm64"]);
  assert.deepEqual(platformsOf(f.builds), ["linux/amd64", "linux/arm64"]);
});

test("build reads ./keelson.yaml by default and takes its options in any order", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keelson-cli-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const f = io({ "keelson.yaml": MANIFEST });
  const r = await main(["build", "--platform", "linux/arm64", "--source", dir, "--platform", "linux/arm64"], f.io);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(f.files["keelson.lock"]);
  assert.deepEqual(platformsOf(f.builds), ["linux/arm64"]);
  // A platform named twice is built once: the project's image and the keeper's.
  assert.equal(f.builds.length, 2);
  assert.ok(f.builds[0]?.includes(`app=${join(dir, ".git")}`));
  // Docker runs elsewhere, so a relative directory is made absolute first.
  const rel = io({ "keelson.yaml": MANIFEST });
  const given = relative(process.cwd(), dir);
  assert.notEqual(given, dir);
  assert.equal((await main(["build", "--source", given], rel.io)).code, 0);
  assert.ok(rel.builds[0]?.includes(`app=${join(resolve(given), ".git")}`), rel.builds[0]?.join(" "));
  assert.equal(r.stdout.split("\n").length, 3);
});

test("build keeps an existing lock file's base digest, and --update doesn't", async () => {
  const first = io({ "keelson.yaml": MANIFEST });
  await main(["build"], first.io);
  const moved = (first.files["keelson.lock"] ?? "").replaceAll(hex("b"), hex("9"));
  const kept = io({ "keelson.yaml": MANIFEST, "keelson.lock": moved });
  assert.equal((await main(["build"], kept.io)).code, 0);
  assert.ok(kept.files["keelson.lock"]?.includes(hex("9")));
  const updated = io({ "keelson.yaml": MANIFEST, "keelson.lock": moved });
  assert.equal((await main(["build", "--update"], updated.io)).code, 0);
  assert.ok(!updated.files["keelson.lock"]?.includes(hex("9")));
});

test("build refuses a lock file it can't read, and leaves it as it was", async () => {
  const esc = String.fromCodePoint(27);
  const bad = `{"version": 0, "kee${esc}lson": 1}`;
  const f = io({ "keelson.yaml": MANIFEST, "keelson.lock": bad });
  const r = await main(["build"], f.io);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /keelson\.lock is not a valid lock file\. Delete it to build without it\n$/);
  assert.ok(!r.stderr.includes(esc));
  assert.equal(f.files["keelson.lock"], bad);
  assert.equal(f.builds.length, 0);
});

test("build refuses an invalid or missing manifest before building", async () => {
  const f = io({ "keelson.yaml": MANIFEST.replace("version: 0", "version: 3") });
  const r = await main(["build"], f.io);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /keelson\.yaml is not a valid manifest/);
  assert.equal((await main(["build", "none.yaml"], f.io)).code, 1);
  assert.equal(f.builds.length, 0);
  assert.equal(f.files["keelson.lock"], undefined);
});

test("a failed build exits 1 with the reason and writes no lock file", async () => {
  const f = io({ "keelson.yaml": `${MANIFEST}agent:\n  mcp:\n    - github\n` });
  const r = await main(["build"], f.io);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^keelson: build failed: agent\.mcp lists github/);
  assert.equal(f.files["keelson.lock"], undefined);
  const unwritable = io({ "keelson.yaml": MANIFEST });
  unwritable.io.writeFile = () => { throw new Error("EACCES: permission denied"); };
  const w = await main(["build"], unwritable.io);
  assert.equal(w.code, 1);
  assert.equal(w.stderr, "keelson: can't write keelson.lock: EACCES: permission denied\n");
});

test("build's usage errors exit 2 and build nothing", async () => {
  const cases: [string[], RegExp][] = [
    [["--platform"], /--platform needs a value/],
    [["--source"], /--source needs a value/],
    // An empty value would otherwise mean the current directory.
    [["--source", ""], /--source needs a value/],
    [["--platform", ""], /--platform needs a value/],
    [["--platform", "linux/riscv64"], /unknown platform: linux\/riscv64 \(use linux\/amd64 or linux\/arm64\)/],
    [["--source", "a", "--source", "b"], /--source was given twice/],
    [["--no-cache"], /unknown option: --no-cache/],
    [["a.yaml", "b.yaml"], /unexpected argument: b\.yaml/],
  ];
  for (const [args, expected] of cases) {
    const f = io({ "keelson.yaml": MANIFEST, "a.yaml": MANIFEST });
    const r = await main(["build", ...args], f.io);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, expected);
    assert.equal(f.builds.length, 0);
  }
});

test("every other command still goes through main", async () => {
  const f = io({ "keelson.yaml": MANIFEST });
  assert.equal((await main(["validate"], f.io)).stdout, "keelson.yaml: valid (manifest version 0)\n");
  assert.equal((await main(["launch"], f.io)).code, 2);
  assert.match((await main(["--help"], f.io)).stdout, /keelson build \[<manifest>\]/);
  // A lock written by build is the text serializeLock gives.
  await main(["build"], f.io);
  const lock = validateLock(f.files["keelson.lock"] ?? "");
  assert.ok(lock.ok && serializeLock(lock.lock) === f.files["keelson.lock"]);
});

// Output arrives in pieces that end anywhere, and a run's answer is the agent's text.
test("a character that arrives in two pieces of a command's output is read as one", async () => {
  const tools = createTools({ write() {} });
  // One byte first, so that every piece of an even length ends inside a character.
  const text = `x${"é".repeat(100000)}`;
  const script = 'const b = Buffer.from("x" + "é".repeat(100000)); process.stdout.write(b); process.stderr.write(b)';
  const r = await tools.exec(process.execPath, ["-e", script]);
  assert.deepEqual([r.stdout === text, r.stderr === text], [true, true]);
});

test("a shown command's standard output reaches the user's progress and is still returned", async () => {
  const shown: string[] = [];
  const tools = createTools({ write: (chunk) => shown.push(chunk.toString()) });
  const script = 'process.stdout.write("pushed layer\\n")';
  const loud = await tools.exec(process.execPath, ["-e", script], { show: true });
  assert.deepEqual(loud, { code: 0, stdout: "pushed layer\n", stderr: "" });
  assert.deepEqual(shown, ["pushed layer\n"]);
  const quiet = await tools.exec(process.execPath, ["-e", `${script}; process.stderr.write("oops"); process.exitCode = 3`]);
  assert.deepEqual(quiet, { code: 3, stdout: "pushed layer\n", stderr: "oops" });
  assert.equal(shown.length, 1);
  tools.log("a line");
  assert.equal(shown[1], "keelson: a line\n");
  await assert.rejects(tools.exec("keelson-no-such-program", []));
  // Options reach the child: its directory, and variables added to the environment.
  const where = await tools.exec(process.execPath, ["-e", "console.log(process.cwd() + ' ' + process.env.KEELSON_TEST_VAR)"], { cwd: tmpdir(), env: { KEELSON_TEST_VAR: "set" } });
  assert.equal(where.stdout, `${realpathSync(tmpdir())} set\n`);
});

test("a command can read another's output, byte for byte, and fails when either does", { timeout: 20_000 }, async () => {
  const tools = createTools({ write() {} });
  const node = (code: string) => ({ command: process.execPath, args: ["-e", code] });
  const hash = 'const h=require("crypto").createHash("sha256");process.stdin.on("data",(c)=>h.update(c)).on("end",()=>console.log(h.digest("hex")))';
  const run = (source: string, reader: string) => tools.exec(process.execPath, ["-e", reader], { from: node(source) });
  // More than a pipe holds, and not text.
  const bytes = createHash("sha256").update(Buffer.alloc(3_000_000, Buffer.from([0xff, 0, 0xc3]))).digest("hex");
  assert.deepEqual(await run("process.stdout.write(Buffer.alloc(3_000_000, Buffer.from([0xff, 0, 0xc3])))", hash), { code: 0, stdout: `${bytes}\n`, stderr: "" });
  assert.deepEqual(await run('console.error("gone"); process.exitCode = 4', hash), { code: 4, stdout: "", stderr: "gone\n" });
  const reader = await run('setInterval(() => process.stdout.write("x".repeat(1e5)), 1); process.stdout.on("error", () => process.exit(1))', 'console.error("full"); process.exit(5)');
  assert.deepEqual([reader.code, reader.stderr], [5, "full\n"]);
  await assert.rejects(tools.exec(process.execPath, ["-e", hash], { from: { command: "/not/there", args: [] } }), /ENOENT/);
});
