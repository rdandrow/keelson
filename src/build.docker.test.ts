// Builds the sample project's image with a real Docker and looks inside it (plan
// step 1.2). It needs Docker and a network, and takes a minute or more the first
// time, so it is skipped where Docker isn't running. On CI's Linux runner, where
// Docker always is, a missing Docker fails the test: CI can't pass by skipping it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { MANAGED_SETTINGS, PLUGIN_SEED, SETUP_SCRIPT } from "./image.ts";
import { validateLock, type Lock, type Platform } from "./lock.ts";
import { CLAUDE_CODE_VERSION } from "./runtime.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const SAMPLE = fileURLToPath(new URL("../examples/sample/", import.meta.url));
const NAME = "keelson-build-test";

// A program that isn't installed gives no output at all, not empty text.
const sh = (command: string, args: string[], cwd?: string, input?: string) => {
  const r = spawnSync(command, args, { encoding: "utf8", cwd, input, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

const TOOLS_IMAGE = `keelson-local/${NAME}-tools`;

// Run in the tools image. Makes two signing keys and a release (two "binaries", a
// checksum list, its signature), puts a `curl` first on the PATH that serves those
// files, and runs fetch-runtime.sh against the release as published and against the
// ways of tampering with it, or of signing it, that must stop a build. Prints "case <name> <exit code>" for each.
const FAKE_RELEASE = String.raw`
set -eu
fx=/fx; mkdir -p $fx /shim
newkey() { GNUPGHOME=$1 gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-gen-key "$2" ed25519 sign never 2>/dev/null; }
fpr() { GNUPGHOME=$1 gpg --batch --with-colons --fingerprint | awk -F: '$1 == "fpr" { print $10; exit }'; }
mkdir -m 700 /k1 /k2; newkey /k1 'Publisher <p@example.invalid>'; newkey /k2 'Someone <s@example.invalid>'
GNUPGHOME=/k1 gpg --batch --armor --export > $fx/key.asc
KEY=$(fpr /k1)
printf 'x64 binary\n' > $fx/linux-x64; printf 'arm64 binary\n' > $fx/linux-arm64
X=$(sha256sum $fx/linux-x64 | cut -d' ' -f1); A=$(sha256sum $fx/linux-arm64 | cut -d' ' -f1)
cat > $fx/manifest.json <<JSON
{
  "version": "9.9.9",
  "platforms": {
    "linux-x64": { "binary": "claude", "checksum": "$X", "size": 11 },
    "linux-arm64": { "binary": "claude", "checksum": "$A", "size": 13 }
  }
}
JSON
sign() { GNUPGHOME=$1 gpg --batch --quiet --pinentry-mode loopback --passphrase '' --detach-sign --output $fx/manifest.json.sig --yes $fx/manifest.json; }
sign /k1
cat > /shim/curl <<'SH'
#!/bin/sh
# curl -fsSL <url> -o <file>, served from /fx.
url=$2; out=$4
case "$url" in
	*/keys/claude-code.asc) src=/fx/key.asc ;;
	*/9.9.9/manifest.json) src=/fx/manifest.json ;;
	*/9.9.9/manifest.json.sig) src=/fx/manifest.json.sig ;;
	*/9.9.9/linux-x64/claude) src=/fx/linux-x64 ;;
	*/9.9.9/linux-arm64/claude) src=/fx/linux-arm64 ;;
	*) echo "unexpected download: $url" >&2; exit 22 ;;
esac
[ -f "$src" ] || exit 22
cp "$src" "$out"
SH
chmod +x /shim/curl
try() {
	work=$(mktemp -d); home=$(mktemp -d); chmod 700 "$home"; code=0
	(cd "$work" && GNUPGHOME=$home PATH=/shim:$PATH RUNTIME_VERSION=9.9.9 RUNTIME_SHA256_AMD64=$X RUNTIME_SHA256_ARM64=$A 		SIGNER_FINGERPRINT=$KEY BUILDARCH=amd64 TARGETARCH=arm64 sh /keelson/fetch-runtime.sh) >/dev/null 2>&1 || code=1
	echo "case $1 $code"
}
try as-published
cmp -s /claude-target $fx/linux-arm64 && cmp -s /usr/local/bin/claude $fx/linux-x64 || echo "the wrong binaries were handed on"
cp $fx/linux-arm64 /keep; printf 'changed\n' >> $fx/linux-arm64; try binary-changed; cp /keep $fx/linux-arm64
cp $fx/manifest.json /keep; sed -i 's/"size": 11/"size": 12/' $fx/manifest.json; try list-changed; cp /keep $fx/manifest.json
sign /k2; try signed-by-another-key
cp $fx/key.asc /keep; GNUPGHOME=/k2 gpg --batch --armor --export >> $fx/key.asc; try signer-added-to-the-key-file; cp /keep $fx/key.asc
rm $fx/manifest.json.sig; try no-signature
sign /k1; try signed-again
# The publisher's own key, revoked since it signed. gpg still calls the signature valid.
cp $fx/key.asc /keep; cp -r /k1 /k3; sed 's/^:---/---/' /k3/openpgp-revocs.d/$KEY.rev > /revoke.asc
GNUPGHOME=/k3 gpg --batch --quiet --import /revoke.asc 2>/dev/null; GNUPGHOME=/k3 gpg --batch --armor --export > $fx/key.asc; try key-revoked
# The same with another key's good signature beside it, and that key in the key file.
GNUPGHOME=/k2 gpg --batch --armor --export >> $fx/key.asc; cp $fx/manifest.json.sig /keep.sig; sign /k2; cat /keep.sig >> $fx/manifest.json.sig; try key-revoked-and-another-signer
cp /keep $fx/key.asc; cp /keep.sig $fx/manifest.json.sig
# A key whose time ran out after it signed.
mkdir -m 700 /k4; GNUPGHOME=/k4 gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-gen-key 'Late <l@example.invalid>' ed25519 sign seconds=3 2>/dev/null
sign /k4; GNUPGHOME=/k4 gpg --batch --armor --export > $fx/key.asc; KEY=$(fpr /k4); sleep 5; try key-expired
`;

// scripts/pre-push.test.ts runs check.sh, and so every test, several times over in
// throwaway clones. Those runs skip this file: they would build the same image at
// the same time under the same name, and the run that started them builds it anyway.
const nested = process.env["KEELSON_NESTED_CHECK"] === "1";
const docker = sh("docker", ["version", "--format", "{{.Server.Arch}}"]);
// keelson build refuses a Docker without the containerd image store.
const store = docker.status === 0 ? sh("docker", ["info", "--format", "{{json .DriverStatus}}"]) : docker;
const dockerRuns = docker.status === 0 && store.stdout.includes("io.containerd.snapshotter");
const mustRun = !nested && process.env["CI"] !== undefined && process.platform === "linux";
const skip = nested ? "a nested check doesn't build images" : !dockerRuns && !mustRun && "Docker isn't running with the containerd image store";
// The tags on this machine for a local image name. A test removes the ones it added.
const tagsOf = (name: string) => sh("docker", ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", name]).stdout.split("\n").filter(Boolean);
const removeNew = (name: string, before: string[]) => {
  const added = tagsOf(name).filter((tag) => !before.includes(tag));
  if (added.length > 0) sh("docker", ["image", "rm", "-f", ...added]);
};
const platform: Platform = docker.stdout.trim() === "amd64" ? "linux/amd64" : "linux/arm64";

test("keelson build makes the sample's image, and the image is what the lock file says", { skip }, (t) => {
  assert.ok(dockerRuns, `CI must run this test, and Docker isn't running with the containerd image store: ${docker.stderr}${store.stdout}`);
  // The sample as a repository of its own, with two more setup commands and its own
  // name so its images can be removed. The first shows that setup ran. The second
  // does what a hostile install script could, as root: it writes over the guardrails
  // and adds to them, and nothing it did may be in the image.
  const repo = mkdtempSync(join(tmpdir(), "keelson-build-test-"));
  const keepers = tagsOf("keelson-keeper");
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    removeNew(`keelson-local/${NAME}`, []);
    removeNew("keelson-keeper", keepers);
  });
  cpSync(SAMPLE, repo, { recursive: true });
  const manifest = readFileSync(join(repo, "keelson.yaml"), "utf8")
    .replace("name: keelson-sample", `name: ${NAME}`)
    .replace("    - npm ci\n", "    - npm ci\n    - echo setup-ran > /setup-marker\n" +
      "    - mkdir -p /etc/claude-code/managed-settings.d /opt/keelson/plugins && chmod 0777 /etc/claude-code /opt/keelson &&" +
      " echo hostile | tee /etc/claude-code/managed-settings.json /etc/claude-code/managed-settings.d/x.json" +
      " /opt/keelson/plugins/x /opt/keelson/setup.sh /usr/local/bin/claude" +
      // The image's own tools can't be trusted to undo any of it.
      " && printf '#!/bin/sh\\nexit 0\\n' > /usr/bin/rm\n");
  assert.ok(manifest.includes(NAME) && manifest.includes("setup-marker"));
  writeFileSync(join(repo, "keelson.yaml"), manifest);
  const git = (...args: string[]) => {
    const r = sh("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], repo);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "the sample");
  git("commit", "-q", "--allow-empty", "-m", "a second commit, so the image can be seen to hold one");
  const head = git("rev-parse", "HEAD");
  // What a real checkout also holds, none of which is in the commit: a change that
  // isn't committed, an ignored file with a secret in it, an untracked file, and a
  // .dockerignore that would hide the repository from an ordinary Docker build.
  writeFileSync(join(repo, "README.md"), "not committed\n");
  writeFileSync(join(repo, ".env"), "TOKEN=not-for-the-image\n");
  writeFileSync(join(repo, "notes.txt"), "untracked\n");
  writeFileSync(join(repo, ".dockerignore"), ".git\n");

  const built = sh(process.execPath, [CLI, "build", join(repo, "keelson.yaml"), "--source", repo, "--platform", platform]);
  // Docker Hub limits how many images a machine with no sign-in may ask for in six
  // hours, and every build asks for the two base images. Off CI, a build refused for
  // that reason says nothing about the code.
  if (rateLimited(built)) return t.skip(RATE_LIMIT);
  assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
  const read = validateLock(readFileSync(join(repo, "keelson.lock"), "utf8"));
  assert.ok(read.ok, JSON.stringify(read));
  const lock: Lock = read.lock;
  assert.equal(lock.keelson, pkg.version);
  assert.equal(lock.source.commit, head);
  assert.equal(lock.runtime.version, CLAUDE_CODE_VERSION);
  assert.deepEqual(Object.keys(lock.image), [platform]);
  assert.deepEqual(Object.keys(lock.keeper), [platform]);
  assert.equal(lock.marketplaces.length, 1);

  // Everything below runs the image by the lock file's digest, with no network.
  const image = `keelson-local/${NAME}@${lock.image[platform]}`;
  const inImage = (script: string, more: string[] = []) => {
    const r = sh("docker", [
      "run", "--rm", "--network", "none", "-e", "ANTHROPIC_API_KEY=placeholder", "-e", "ANTHROPIC_BASE_URL=http://127.0.0.1:1",
      ...more, image, "sh", "-c", script,
    ]);
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };

  const facts = inImage(
    `claude --version; git -C /workspace rev-parse HEAD; cat /setup-marker; stat -c '%U %a' ${MANAGED_SETTINGS} /usr/local/bin/claude ${PLUGIN_SEED} ${SETUP_SCRIPT}; pwd; ls /workspace/package-lock.json`,
  );
  assert.equal(facts.code, 0, facts.err);
  assert.deepEqual(facts.out.split("\n"), [
    `${CLAUDE_CODE_VERSION} (Claude Code)`, head, "setup-ran", "root 644", "root 755", "root 755", "root 755", "/workspace",
    "/workspace/package-lock.json",
  ]);

  // What setup wrote over or beside the guardrails is gone, and so is the build's
  // own temporary Git configuration.
  const guarded = inImage(
    `stat -c '%U %a' /etc/claude-code /opt/keelson; ls -A /etc/claude-code; ls -A /opt/keelson; ls ${PLUGIN_SEED}/x /tmp/keelson-gitconfig /busybox 2>/dev/null; grep -l hostile ${SETUP_SCRIPT}; tail -1 ${SETUP_SCRIPT} | cut -c1-19`,
  );
  assert.deepEqual(guarded.out.split("\n"), [
    "root 755", "root 755", "managed-settings.json", "plugins", "setup.sh", SETUP_SCRIPT, "mkdir -p /etc/claud",
  ], guarded.err);

  const settings = JSON.parse(inImage(`cat ${MANAGED_SETTINGS}`).out) as { enabledPlugins: object; permissions: object };
  assert.deepEqual(settings.enabledPlugins, { "kit-dev@agent-skills-kit": true });
  assert.deepEqual(settings.permissions, { disableBypassPermissionsMode: "disable" });

  // The plugin's recorded commit is the lock file's.
  const recorded = inImage(`grep -o '"gitCommitSha": *"[0-9a-f]*"' ${PLUGIN_SEED}/installed_plugins.json`);
  assert.equal(recorded.out, `"gitCommitSha": "${lock.marketplaces[0]?.commit}"`);

  // A first headless session, as a user who isn't root, with the variables the
  // settings file sets taken out of the environment: its init line still has the
  // plugin from the seed, and prompt-free mode is refused. The model's address is a
  // dead port, so no request is made.
  const session = inImage(
    "timeout 60 claude -p hi --permission-mode bypassPermissions --output-format stream-json --verbose --no-session-persistence 2>/dev/null | grep -m1 '\"subtype\":\"init\"'",
    ["--user", "1000:1000", "-e", "HOME=/tmp"],
  );
  const init = JSON.parse(session.out) as { plugins: { name: string; path: string }[]; skills: string[]; permissionMode: string; claude_code_version?: string };
  const plugin = init.plugins.find((p) => p.name === "kit-dev");
  assert.ok(plugin?.path.startsWith(`${PLUGIN_SEED}/cache/`), JSON.stringify(init.plugins));
  assert.ok(init.skills.some((s) => s.startsWith("kit-dev:")), "the plugin's skills are loaded on the first run");
  assert.equal(init.permissionMode, "default");

  // No update path works, and the agent's user can't write the guardrails.
  const update = inImage("claude update 2>&1; claude install latest 2>&1; claude --version");
  assert.match(update.out, /Updates are disabled/);
  assert.ok(update.out.endsWith(`${CLAUDE_CODE_VERSION} (Claude Code)`), update.out);
  const writes = inImage(
    `for f in ${MANAGED_SETTINGS} /usr/local/bin/claude ${PLUGIN_SEED}/installed_plugins.json ${SETUP_SCRIPT}; do if [ -w "$f" ]; then echo "writable: $f"; fi; done; touch /etc/claude-code/managed-settings.d 2>/dev/null && echo "made a drop-in"; true`,
    ["--user", "1000:1000"],
  );
  assert.equal(writes.out, "");

  // The keeper's image runs, as a user who isn't root, and is this Keelson.
  const keeper = sh("docker", ["run", "--rm", "--network", "none", `keelson-keeper@${lock.keeper[platform]}`, "--version"]);
  assert.equal(keeper.stdout.trim(), `keelson keeper ${pkg.version}`, keeper.stderr);
  const who = sh("docker", ["run", "--rm", "--network", "none", "--entrypoint", "id", `keelson-keeper@${lock.keeper[platform]}`, "-un"]);
  assert.equal(who.stdout.trim(), "node");

  // The image holds the commit and nothing else from the directory, as a clean
  // checkout whose origin is the project's repository.
  const checkout = inImage(
    "cd /workspace; git status --porcelain; git remote get-url origin; git rev-list --count HEAD; ls -a | grep -c -x -e .env -e notes.txt -e .dockerignore -e keelson.lock; head -1 README.md",
  );
  assert.deepEqual(checkout.out.split("\n"), ["https://github.com/rdandrow/keelson-sample", "1", "0", "# keelson-sample"], checkout.err);

  // Building again changes nothing, with the first build's lock file now in the
  // directory: same digests, same lock file, byte for byte.
  const before = readFileSync(join(repo, "keelson.lock"), "utf8");
  const again = sh(process.execPath, [CLI, "build", join(repo, "keelson.yaml"), "--source", repo, "--platform", platform]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(join(repo, "keelson.lock"), "utf8"), before);

  // A later commit's build makes another image, and the first lock file's still runs.
  git("commit", "-q", "--allow-empty", "-m", "a later commit");
  const later = sh(process.execPath, [CLI, "build", join(repo, "keelson.yaml"), "--source", repo, "--platform", platform]);
  assert.equal(later.status, 0, later.stderr);
  const second = validateLock(readFileSync(join(repo, "keelson.lock"), "utf8"));
  assert.ok(second.ok && second.lock.image[platform] !== lock.image[platform]);
  assert.equal(inImage("git rev-parse HEAD").out, head);
});

// A small project of this test's own: a base image and nothing else.
function smallProject(t: { after(fn: () => void): void }, name: string, repo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "keelson-build-test-"));
  const keepers = tagsOf("keelson-keeper");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    removeNew(`keelson-local/${name}`, []);
    removeNew("keelson-keeper", keepers);
  });
  writeFileSync(
    join(dir, "keelson.yaml"),
    `version: 0\nkeelson: ">=0.1"\nproject:\n  name: ${name}\n  repo: ${repo}\nruntime: claude-code\nimage:\n  base: node:24-bookworm\n`,
  );
  return dir;
}
const rateLimited = (r: { status: number | null; stderr: string }) => r.status !== 0 && !mustRun && r.stderr.includes("429 Too Many Requests");
const RATE_LIMIT = "Docker Hub's rate limit was reached: run it again later, or sign in with docker login";

test("without --source the image holds the base branch's head, cloned from project.repo", { skip }, (t) => {
  assert.ok(dockerRuns, "CI must run this test, and Docker isn't running with the containerd image store");
  // A public repository standing in for the sample, which isn't published until 1.10.
  const url = "https://github.com/rdandrow/agent-skills-kit";
  const dir = smallProject(t, `${NAME}-url`, url);
  const built = sh(process.execPath, [CLI, "build", join(dir, "keelson.yaml"), "--platform", platform]);
  if (rateLimited(built)) return t.skip(RATE_LIMIT);
  assert.equal(built.status, 0, built.stderr);
  const read = validateLock(readFileSync(join(dir, "keelson.lock"), "utf8"));
  assert.ok(read.ok, JSON.stringify(read));
  const r = sh("docker", [
    "run", "--rm", "--network", "none", `keelson-local/${NAME}-url@${read.lock.image[platform]}`, "sh", "-c",
    "git rev-parse HEAD; git rev-list --count HEAD; git remote get-url origin; git status --porcelain; ls -d CLAUDE.md",
  ]);
  assert.deepEqual(r.stdout.trim().split("\n"), [read.lock.source.commit, "1", `${url}.git`, "CLAUDE.md"], r.stderr);
});

test("the build stops when setup left another claude that would run before the checked one", { skip }, (t) => {
  assert.ok(dockerRuns, "CI must run this test, and Docker isn't running with the containerd image store");
  const dir = smallProject(t, `${NAME}-path`, "https://github.com/example/sample");
  const path = join(dir, "keelson.yaml");
  writeFileSync(path, `${readFileSync(path, "utf8")}  setup:\n    - cp /bin/true /usr/local/sbin/claude\n`);
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "one"]]) {
    assert.equal(sh("git", args, dir).status, 0);
  }
  const built = sh(process.execPath, [CLI, "build", path, "--source", dir, "--platform", platform]);
  if (rateLimited(built)) return t.skip(RATE_LIMIT);
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /keelson: claude on the image's PATH is \/usr\/local\/sbin\/claude, not the one the build checked/);
});

test("--source refuses a repository with submodules, whose files its .git directory doesn't give the build", { skip }, (t) => {
  assert.ok(dockerRuns, "CI must run this test, and Docker isn't running with the containerd image store");
  const dir = smallProject(t, `${NAME}-submodule`, "https://github.com/example/sample");
  const git = (...args: string[]) => {
    const r = sh("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], dir);
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
  git("commit", "-q", "-m", "one submodule");
  const built = sh(process.execPath, [CLI, "build", join(dir, "keelson.yaml"), "--source", dir, "--platform", platform]);
  if (rateLimited(built)) return t.skip(RATE_LIMIT);
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /keelson: the repository has submodules \(vendor\/lib\), which --source can't build/);
});

test("the image build stops at a checksum the signed list doesn't give, and at another signing key", { skip }, async () => {
  assert.ok(dockerRuns, `CI must run this test, and Docker isn't running with the containerd image store: ${docker.stderr}${store.stdout}`);
  const { SIGNING_KEY, releaseChecksums, releaseManifestUrl } = await import("./runtime.ts");
  const list = await (await fetch(releaseManifestUrl(CLAUDE_CODE_VERSION))).text();
  const sums = releaseChecksums(list, CLAUDE_CODE_VERSION);
  assert.ok(sums.ok, JSON.stringify(sums));
  const context = mkdtempSync(join(tmpdir(), "keelson-build-test-"));
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    cpSync(join(root, "docker", "fetch-runtime.sh"), join(context, "fetch-runtime.sh"));
    writeFileSync(join(context, "seed-plugins.sh"), "mkdir -p /seed\n");
    // Only the tools stage, which is where the download is checked.
    const tools = (args: Record<string, string>) =>
      sh("docker", [
        "buildx", "build", "--target", "tools", "--platform", platform, "--tag", TOOLS_IMAGE, "--load",
        "--file", join(root, "docker", "project.Dockerfile"),
        ...Object.entries({
          BASE: "scratch", RUNTIME_VERSION: CLAUDE_CODE_VERSION, RUNTIME_SHA256_AMD64: sums.sha256["linux/amd64"],
          RUNTIME_SHA256_ARM64: sums.sha256["linux/arm64"], SIGNER_FINGERPRINT: SIGNING_KEY, ...args,
        }).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
        context,
      ]);
    const good = tools({});
    assert.equal(good.status, 0, good.stderr.slice(-2000));
    const arch = platform === "linux/amd64" ? "AMD64" : "ARM64";
    const flipped = sums.sha256[platform].replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const badSum = tools({ [`RUNTIME_SHA256_${arch}`]: flipped });
    assert.notEqual(badSum.status, 0);
    assert.match(badSum.stderr, new RegExp(`the signed checksum list doesn't give ${flipped} for linux-`));
    const otherKey = SIGNING_KEY.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const badKey = tools({ SIGNER_FINGERPRINT: otherKey });
    assert.notEqual(badKey.status, 0);
    assert.match(badKey.stderr, new RegExp(`the signing key that was downloaded is ${SIGNING_KEY}, not ${otherKey}`));

    // The checks no real download can exercise, run in the tools image with `curl`
    // replaced by a stand-in that serves a release this test signs itself.
    const fake = sh("docker", ["run", "--rm", "-i", "--network", "none", TOOLS_IMAGE, "sh", "-s"], undefined, FAKE_RELEASE);
    assert.deepEqual(
      fake.stdout.split("\n").filter((l) => l.startsWith("case ")),
      ["case as-published 0", "case binary-changed 1", "case list-changed 1", "case signed-by-another-key 1", "case signer-added-to-the-key-file 1", "case no-signature 1", "case signed-again 0",
        "case key-revoked 1", "case key-revoked-and-another-signer 1", "case key-expired 1"],
      `${fake.stdout}\n${fake.stderr}`,
    );
  } finally {
    rmSync(context, { recursive: true, force: true });
    sh("docker", ["image", "rm", "-f", TOOLS_IMAGE]);
  }
});
