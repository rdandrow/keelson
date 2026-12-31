// `keelson build` (plan step 1.2): resolves what a manifest names, builds the
// project's image and the keeper's for each platform, and returns the lock that
// records it. Everything outside this process goes through `Tools`, so tests can
// stand in for Docker, Git and the network.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAuth, secretFor } from "./git-auth.ts";
import { ghConfig, managedSettings, seedScript, setupScript, WORKSPACE } from "./image.ts";
import { PLATFORMS, serializeLock, validateLock, type Digests, type Lock, type Platform } from "./lock.ts";
import type { Manifest } from "./manifest.ts";
import { CLAUDE_CODE_VERSION, releaseChecksums, releaseManifestUrl, SIGNING_KEY } from "./runtime.ts";
import { escapeControls, escapeText } from "./schema.ts";
import { execIn, Failure, firstLine, type Exec, type Tools } from "./tools.ts";

export interface BuildOptions {
  manifest: Manifest;
  // The lock file already next to the manifest, when there is a valid one.
  previous?: Lock;
  // Which platforms to build. At least one.
  platforms: readonly Platform[];
  // Resolve the base image and the marketplaces again instead of keeping the
  // previous lock's.
  update: boolean;
  // Push each image to the manifest's image.registry after building it.
  push: boolean;
  // Build the app's code from the commit checked out in this directory (an absolute
  // path to a Git checkout) instead of cloning project.repo.
  sourceDir?: string;
  // Keelson's own directory (the one holding docker/ and src/), and its version.
  keelsonRoot: string;
  keelsonVersion: string;
  // Signs the owner in to GitHub for the project's repository and gives the token. It is
  // asked only when the repository can't be read without one.
  signIn?: () => Promise<string>;
}

export type BuildResult = { ok: true; lock: Lock } | { ok: false; error: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

// An image built on this machine and not pushed is named by its project.
export function imageName(manifest: Manifest): string {
  return manifest.image.registry ?? `keelson-local/${manifest.project.name}`;
}

// The keeper's image sits beside the project's in its registry, so a machine that
// pulls one can pull the other. Plan step 9.2 publishes the keeper with each release.
// The local name has no "/", so no project's name can be the same.
export function keeperName(manifest: Manifest): string {
  return manifest.image.registry === undefined ? "keelson-keeper" : `${manifest.image.registry}/keeper`;
}

// The tag of the newest image built for a platform. The next build moves it. Nothing
// runs by a tag: `up` runs the lock file's digest.
export function platformTag(name: string, platform: Platform): string {
  return `${name}:${platform.replace("/", "-")}`;
}

// The tag an image keeps. Docker finds <name>@<digest> only while some tag of that
// name is on the image, so with the moving tag alone each build would take away the
// image an earlier lock file names (another branch's, or the keeper's for another
// project). It is also the tag that is pushed, so a registry keeps the image too.
export function digestTag(name: string, platform: Platform, digest: string): string {
  return `${platformTag(name, platform)}-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

export async function build(options: BuildOptions, given: Tools): Promise<BuildResult> {
  // Progress and errors name images, branches and addresses from the manifest. Each is
  // escaped here, where every line passes, so none can drive the user's terminal.
  const tools: Tools = {
    exec: (command, args, more) => given.exec(command, args, more),
    fetchText: (url) => given.fetchText(url),
    log: (line) => given.log(escapeControls(line)),
  };
  const context = mkdtempSync(join(tmpdir(), "keelson-build-"));
  try {
    return { ok: true, lock: await run(options, tools, context) };
  } catch (e) {
    if (e instanceof Failure) return { ok: false, error: escapeControls(e.message) };
    throw e;
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

async function run(options: BuildOptions, tools: Tools, context: string): Promise<Lock> {
  const { manifest, previous, platforms } = options;
  if (platforms.length === 0) throw new Failure("no platform to build");
  checkIntegrations(manifest);
  if (options.push && manifest.image.registry === undefined) {
    throw new Failure("--push needs image.registry in the manifest");
  }
  checkRegistry(manifest);
  // The lock file records project.repo, and refuses one with a space in it.
  if (/\s/.test(manifest.project.repo)) {
    throw new Failure(`project.repo can't hold a space: ${escapeText(manifest.project.repo)}`);
  }
  // Git and Docker run here, away from whatever repository the command was run in.
  const exec = execIn(tools, context);

  checkBase(manifest.image.base);
  await checkDocker(exec);
  const base = await resolveBase(options, exec, tools);
  const sha256 = await resolveRuntime(options, tools);
  const marketplaces = [];
  for (const { github } of manifest.agent.plugins.marketplaces) {
    const kept = options.update ? undefined : previous?.marketplaces.find((m) => m.github === github);
    const commit = kept?.commit ?? (await lsRemote(exec, `https://github.com/${github}.git`, "HEAD"));
    tools.log(`marketplace ${github} at ${commit}${kept ? " (from keelson.lock)" : ""}`);
    marketplaces.push({ github, commit });
  }
  const source = await resolveSource(options, exec, tools).catch(async (e: unknown) => {
    // A repository that can't be read may be private: then the owner signs in, and the
    // token is used for this build's clone and kept nowhere.
    if (!(e instanceof CantRead) || options.signIn === undefined) throw e;
    tools.log(`${e.message}. If it is private, signing in reads it`);
    return resolveSource({ ...options, token: await options.signIn() }, exec, tools);
  });

  writeFileSync(join(context, "managed-settings.json"), managedSettings(manifest));
  writeFileSync(join(context, "seed-plugins.sh"), seedScript(marketplaces, manifest.agent.plugins.enabled));
  writeFileSync(join(context, "setup.sh"), setupScript(manifest.image.setup));
  writeFileSync(join(context, "gh-config.yml"), ghConfig());
  for (const file of ["fetch-runtime.sh", "relay.c"]) copyFileSync(join(options.keelsonRoot, "docker", file), join(context, file));

  const name = imageName(manifest);
  const keeper = keeperName(manifest);
  const image: Digests = {};
  const keeperDigests: Digests = {};
  for (const platform of platforms) {
    tools.log(`building ${name} for ${platform}`);
    image[platform] = await buildImage(exec, context, platform, name, [
      "--file", join(options.keelsonRoot, "docker", "project.Dockerfile"),
      "--build-arg", `BASE=${base.ref}`,
      "--build-arg", `RUNTIME_VERSION=${CLAUDE_CODE_VERSION}`,
      "--build-arg", `RUNTIME_SHA256_AMD64=${sha256["linux/amd64"]}`,
      "--build-arg", `RUNTIME_SHA256_ARM64=${sha256["linux/arm64"]}`,
      "--build-arg", `SIGNER_FINGERPRINT=${SIGNING_KEY}`,
      ...source.args,
    ], source.env);
    tools.log(`building ${keeper} for ${platform}`);
    keeperDigests[platform] = await buildImage(exec, context, platform, keeper, [
      "--file", join(options.keelsonRoot, "docker", "keeper.Dockerfile"),
      "--build-context", `keelson=${options.keelsonRoot}`,
    ]);
  }

  // A directory's commit is read from the images, in a container: Keelson doesn't run
  // Git on a checkout on the host. Git is named as the entrypoint, so a base image's
  // own entrypoint doesn't get the arguments. Each platform's build clones the checkout
  // for itself, minutes apart, so each image is asked: the lock file names one commit.
  let commit = source.commit;
  if (commit === undefined) {
    const first = platforms[0] as Platform;
    for (const platform of platforms) {
      const r = await exec("docker", [
        "run", "--rm", "--network", "none", "--platform", platform, "--entrypoint", "git", `${name}@${image[platform]}`,
        "-C", WORKSPACE, "rev-parse", "HEAD",
      ]);
      const held = r.stdout.trim();
      if (r.code !== 0 || !COMMIT.test(held)) {
        throw new Failure(`the source directory isn't a Git checkout with a commit: ${escapeText(firstLine(r.stderr || r.stdout))}`);
      }
      if (commit !== undefined && held !== commit) {
        throw new Failure(
          `the checkout moved during the build: the ${first} image holds commit ${commit} and the ${platform} image holds ${held}. Build again`,
        );
      }
      commit = held;
    }
  }
  if (commit === undefined) throw new Failure("no platform to build");

  const lock: Lock = {
    version: 0,
    keelson: options.keelsonVersion,
    source: { repo: manifest.project.repo, commit },
    base: { image: manifest.image.base, digest: base.digest },
    runtime: { name: manifest.runtime, version: CLAUDE_CODE_VERSION, sha256 },
    marketplaces,
    image,
    keeper: keeperDigests,
  };
  // Never hand back a lock the next command would refuse.
  const check = validateLock(serializeLock(lock));
  if (!check.ok) throw new Failure(`the build made a lock file that isn't valid: ${check.errors.join("; ")}`);

  // Pushed last, so nothing reaches a registry from a build that didn't finish.
  if (options.push) {
    for (const platform of platforms) {
      for (const tag of [
        digestTag(name, platform, image[platform] as string),
        digestTag(keeper, platform, keeperDigests[platform] as string),
      ]) {
        tools.log(`pushing ${tag}`);
        const r = await exec("docker", ["push", tag], { show: true });
        if (r.code !== 0) throw new Failure(`docker push ${tag} failed (exit ${r.code})`);
      }
    }
  }
  return lock;
}

// Fail closed: an instance missing an integration the manifest asks for isn't the one
// the project described.
export function checkIntegrations(manifest: Manifest): void {
  if (manifest.agent.mcp.length === 0) return;
  throw new Failure(
    `agent.mcp lists ${manifest.agent.mcp.map((n) => escapeText(n)).join(", ")}, and Keelson's integrations catalog is empty until plan step 3.3. Remove it to go on`,
  );
}

// The registry becomes an image name, passed to Docker as an argument.
export function checkRegistry(manifest: Manifest): void {
  if (manifest.image.registry !== undefined && !/^[a-z0-9][^\s]*$/.test(manifest.image.registry)) {
    throw new Failure(`image.registry isn't an image name: ${escapeText(manifest.image.registry)}`);
  }
}

// An image reference is passed to Docker as an argument: it can't look like an option
// or carry a space. One that names a digest must name a whole one.
function checkBase(image: string): void {
  if (!/^[A-Za-z0-9][^\s]*$/.test(image)) throw new Failure(`image.base isn't an image reference: ${escapeText(image)}`);
  const at = image.indexOf("@");
  if (at !== -1 && !DIGEST.test(image.slice(at + 1))) {
    throw new Failure(`image.base names a digest that isn't sha256: and 64 hex digits`);
  }
}

// Docker must be running, with the containerd image store. With the older store an
// image built here has no digest until it is pushed, and the one it then gets isn't
// what the build reported, so the lock file would name an image nothing can run.
export async function checkDocker(exec: Exec): Promise<void> {
  const r = await exec("docker", ["info", "--format", "{{json .DriverStatus}}"]);
  if (r.code !== 0) throw new Failure(`Docker isn't running: ${escapeText(firstLine(r.stderr || r.stdout))}`);
  if (!r.stdout.includes("io.containerd.snapshotter")) {
    throw new Failure(
      "Docker isn't using the containerd image store, which Keelson needs. Turn it on (Docker Desktop: Settings, General, \"Use containerd for pulling and storing images\"; Docker Engine: https://docs.docker.com/engine/storage/containerd/) and try again",
    );
  }
}

// The base image as a reference that names a digest, and that digest.
async function resolveBase(options: BuildOptions, exec: Exec, tools: Tools): Promise<{ ref: string; digest: string }> {
  const image = options.manifest.image.base;
  const at = image.indexOf("@");
  if (at !== -1) return { ref: image, digest: image.slice(at + 1) };
  const previous = options.previous?.base;
  if (!options.update && previous?.image === image) {
    tools.log(`base ${image} at ${previous.digest} (from keelson.lock)`);
    return { ref: `${image}@${previous.digest}`, digest: previous.digest };
  }
  const r = await exec("docker", ["buildx", "imagetools", "inspect", image, "--format", "{{json .Manifest}}"]);
  if (r.code !== 0) throw new Failure(`can't resolve the base image ${escapeText(image)}: ${escapeText(firstLine(r.stderr))}`);
  let digest: unknown;
  try {
    digest = (JSON.parse(r.stdout) as { digest?: unknown }).digest;
  } catch {
    digest = undefined;
  }
  if (typeof digest !== "string" || !DIGEST.test(digest)) {
    throw new Failure(`Docker gave no digest for the base image ${escapeText(image)}`);
  }
  tools.log(`base ${image} at ${digest}`);
  return { ref: `${image}@${digest}`, digest };
}

// The pinned Claude Code version's checksums. A lock file that already has them for
// this version is believed: the image build checks them against the signed list.
async function resolveRuntime(options: BuildOptions, tools: Tools): Promise<Record<Platform, string>> {
  const previous = options.previous?.runtime;
  if (previous?.version === CLAUDE_CODE_VERSION) return previous.sha256;
  let text: string;
  try {
    text = await tools.fetchText(releaseManifestUrl(CLAUDE_CODE_VERSION));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Failure(`can't download the checksum list for Claude Code ${CLAUDE_CODE_VERSION}: ${escapeText(why)}`);
  }
  const r = releaseChecksums(text, CLAUDE_CODE_VERSION);
  if (!r.ok) throw new Failure(`Claude Code ${CLAUDE_CODE_VERSION}: ${r.error}`);
  return r.sha256;
}

// Where the app's code comes from, as build arguments, and its commit when that is
// known before the build. A `commit` that was read already isn't asked for again.
// `token` is the owner's sign-in, for a repository that is private: Git and the build's
// clone are given it, and `env` is what the build must then run with.
export async function resolveSource(
  options: Pick<BuildOptions, "manifest" | "sourceDir"> & { commit?: string; token?: string },
  exec: Exec,
  tools: Tools,
): Promise<{ args: string[]; commit?: string; env?: Record<string, string> }> {
  const { base_branch } = options.manifest.project;
  // A slash at the end means nothing in a repository's address, and Git's hosts
  // don't find "<repo>/.git".
  const repo = options.manifest.project.repo.replace(/\/+$/, "");
  if (options.sourceDir !== undefined) {
    // The build clones from the checkout's .git directory, which is all of the
    // directory Docker is given: the project's own .dockerignore doesn't apply, and
    // no file outside a commit can reach the image. A linked worktree or a submodule
    // has a .git file instead, and can't be used.
    const gitDir = join(options.sourceDir, ".git");
    if (!existsSync(join(gitDir, "HEAD"))) {
      throw new Failure(`--source must be a Git checkout with its own .git directory: ${escapeText(options.sourceDir)}`);
    }
    tools.log(`source: the commit checked out in ${escapeText(options.sourceDir)} (changes that aren't committed are left out)`);
    return {
      args: ["--build-arg", "SOURCE_KIND=directory", "--build-arg", `ORIGIN=${repo}`, "--build-context", `app=${gitDir}`],
    };
  }
  // The build clones over HTTPS, with the owner's token when one is given. A URL
  // is passed to Git and Docker as an argument, and "#" starts the commit.
  if (!/^https:\/\/[^\s#]+$/.test(repo)) {
    throw new Failure(
      `project.repo must be an https:// URL to build from (it is ${escapeText(repo)}). To build from a checkout on this machine, pass --source <directory>`,
    );
  }
  const url = repo.endsWith(".git") ? repo : `${repo}.git`;
  const { token } = options;
  const commit = options.commit ?? (await lsRemote(exec, url, `refs/heads/${base_branch}`, token === undefined ? {} : gitAuth(url, token)));
  tools.log(`source: ${repo} at ${commit} (${base_branch})`);
  const secret = token === undefined ? undefined : secretFor(url, token);
  return { args: ["--build-arg", "SOURCE_KIND=git", "--build-arg", `SOURCE=${url}#${commit}`, ...(secret?.args ?? [])], commit, ...(secret === undefined ? {} : { env: secret.env }) };
}

class CantRead extends Failure {}

// The commit a ref of a remote repository points at. This reads the remote and runs
// nothing from it.
async function lsRemote(exec: Exec, url: string, ref: string, auth: Record<string, string> = {}): Promise<string> {
  const r = await exec("git", ["ls-remote", "--", url, ref], { env: { GIT_TERMINAL_PROMPT: "0", ...auth } });
  if (r.code !== 0) throw new CantRead(`can't read ${escapeText(url)}: ${escapeText(firstLine(r.stderr))}`);
  const line = r.stdout.split("\n").find((l) => l.split("\t")[1] === ref);
  const commit = line?.split("\t")[0] ?? "";
  if (!COMMIT.test(commit)) throw new Failure(`${escapeText(url)} has no ${escapeText(ref)}`);
  return commit;
}

// Builds a project's image or the keeper's, and gives it the tag it keeps.
async function buildImage(exec: Exec, context: string, platform: Platform, name: string, args: readonly string[], env?: Record<string, string>): Promise<string> {
  const digest = await dockerBuild(exec, context, platform, platformTag(name, platform), args, env);
  const kept = digestTag(name, platform, digest);
  const tagged = await exec("docker", ["tag", `${name}@${digest}`, kept]);
  if (tagged.code !== 0) throw new Failure(`can't tag ${kept}: ${escapeText(firstLine(tagged.stderr))}`);
  return digest;
}

// Builds one image for one platform into Docker's own image store and returns its
// digest. Provenance and SBOM attestations are off so the digest is the image's own
// and not a list's: it is what `docker run <name>@<digest>` takes.
// `env` holds what a `--secret` among the arguments names, and nothing else.
export async function dockerBuild(exec: Exec, context: string, platform: Platform, tag: string, args: readonly string[], env?: Record<string, string>): Promise<string> {
  const metadata = join(context, `metadata-${platform.replace("/", "-")}.json`);
  rmSync(metadata, { force: true });
  const r = await exec(
    "docker",
    [
      "buildx", "build", "--platform", platform, "--provenance=false", "--sbom=false",
      ...args, "--tag", tag, "--metadata-file", metadata, "--load", context,
    ],
    { show: true, ...(env === undefined ? {} : { env }) },
  );
  if (r.code !== 0) throw new Failure(`docker buildx build failed for ${tag} (exit ${r.code})`);
  let digest: unknown;
  try {
    digest = (JSON.parse(readFileSync(metadata, "utf8")) as Record<string, unknown>)["containerimage.digest"];
  } catch {
    digest = undefined;
  }
  if (typeof digest !== "string" || !DIGEST.test(digest)) throw new Failure(`Docker reported no digest for ${tag}`);
  return digest;
}

export function parsePlatform(value: string): Platform | undefined {
  return PLATFORMS.find((p) => p === value);
}
