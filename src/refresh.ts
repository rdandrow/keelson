// The image one instance starts from (plan step 1.3, D25): the lock file's, or, when
// the base branch has moved since that was built, a thin image on top of it with the
// new commit checked out and setup run again if image.setup_inputs changed.
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Labels } from "./backend.ts";
import { checkDocker, checkIntegrations, checkRegistry, digestTag, dockerBuild, imageName, keeperName, resolveSource } from "./build.ts";
import { labelArgs } from "./docker-backend.ts";
import { MANAGED_SETTINGS, managedSettings, SETUP_SCRIPT, setupScript, WORKSPACE } from "./image.ts";
import type { Lock, Platform } from "./lock.ts";
import type { Manifest } from "./manifest.ts";
import { escapeText } from "./schema.ts";
import { execIn, Failure, firstLine, type Exec, type Tools } from "./tools.ts";

// The repository name of the images made here. No project's image can have it.
const INSTANCE_IMAGE = "keelson-instance";

export interface Images {
  // References that name a digest.
  image: string;
  keeper: string;
  // The commit in the image, which the instance's work starts from.
  commit: string;
}

export interface ImageOptions {
  manifest: Manifest;
  lock: Lock;
  platform: Platform;
  // The base branch's commit when it is already known.
  commit?: string;
  // Take the app's code from the commit checked out here, not from project.repo.
  sourceDir?: string;
  labels: Omit<Labels, "commit">;
  keelsonRoot: string;
  // The owner's GitHub sign-in, which a private repository's base branch is fetched with.
  token?: string;
}

// Checks what can be checked before anything is downloaded, built or signed in for.
export function checkLock(manifest: Manifest, lock: Lock, platform: Platform): void {
  checkRegistry(manifest);
  checkIntegrations(manifest);
  const stale = (what: string) => new Failure(`keelson.lock is for another ${what} than the manifest's. Run keelson build again`);
  if (lock.source.repo !== manifest.project.repo) throw stale("project.repo");
  if (lock.base.image !== manifest.image.base) throw stale("image.base");
  const names = (list: { github: string }[]) => JSON.stringify(list.map((m) => m.github).sort());
  if (names(lock.marketplaces) !== names(manifest.agent.plugins.marketplaces)) throw stale("list of plugin marketplaces");
  if (lock.image[platform] === undefined || lock.keeper[platform] === undefined) {
    throw new Failure(`keelson.lock has no image for ${platform}, which this machine runs. Run keelson build --platform ${platform}`);
  }
}

export async function instanceImages(options: ImageOptions, tools: Tools): Promise<Images> {
  const { manifest, lock, platform } = options;
  const context = mkdtempSync(join(tmpdir(), "keelson-up-"));
  try {
    const exec = execIn(tools, context);
    await checkDocker(exec);
    const name = imageName(manifest);
    const locked = await present(exec, tools, manifest, name, platform, lock.image[platform] as string);
    const keeper = await present(exec, tools, manifest, keeperName(manifest), platform, lock.keeper[platform] as string);
    await checkRules(exec, manifest, `${name}@${lock.image[platform]}`);

    const source = await resolveSource(options, exec, tools);
    if (source.commit === lock.source.commit) return { image: locked, keeper, commit: source.commit };

    for (const input of manifest.image.setup_inputs) {
      // They are handed to the build one to a line.
      if (/[\r\n]/.test(input)) throw new Failure(`image.setup_inputs can't hold a line break: ${escapeText(input)}`);
    }
    for (const file of ["refresh.sh", "restore.sh"]) copyFileSync(join(options.keelsonRoot, "docker", file), join(context, file));
    writeFileSync(join(context, "setup-inputs"), manifest.image.setup_inputs.map((input) => `${input}\n`).join(""));
    tools.log("preparing the instance's image: the base branch's code on the locked image");
    const digest = await dockerBuild(exec, context, platform, `${INSTANCE_IMAGE}:${options.labels.instance}`, [
      "--file", join(options.keelsonRoot, "docker", "refresh.Dockerfile"),
      // The image has the group's labels, so whatever removes the group finds it.
      ...labelArgs({ ...options.labels, commit: source.commit ?? "" }),
      "--build-arg", `IMAGE=${locked}`,
      ...source.args,
    ], source.env);
    const image = `${INSTANCE_IMAGE}@${digest}`;
    const r = await inImage(exec, image, "git", ["-C", WORKSPACE, "rev-parse", "HEAD"]);
    const commit = r.stdout.trim();
    if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(commit) || (source.commit !== undefined && commit !== source.commit)) {
      throw new Failure(`the instance's image doesn't hold the base branch's commit: ${escapeText(firstLine(r.stderr || r.stdout))}`);
    }
    return { image, keeper, commit };
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

// Makes sure an image the lock file names is on this machine, and returns it as
// <name>:<tag>@<digest>. A build finds a local image only by a reference with a tag in
// it, and the digest is still what decides: with another one, the build fails.
async function present(exec: Exec, tools: Tools, manifest: Manifest, name: string, platform: Platform, digest: string): Promise<string> {
  const ref = `${name}@${digest}`;
  const tag = digestTag(name, platform, digest);
  if ((await exec("docker", ["image", "inspect", "--format", "{{.Id}}", ref])).code !== 0) {
    if (manifest.image.registry === undefined) {
      throw new Failure(`the image keelson.lock names isn't on this machine (${ref}), and the manifest has no image.registry to pull it from. Run keelson build`);
    }
    tools.log(`pulling ${ref}`);
    const r = await exec("docker", ["pull", ref], { show: true });
    if (r.code !== 0) throw new Failure(`can't pull ${ref} (exit ${r.code}). Sign in to the registry with docker login, or run keelson build`);
  }
  const tagged = await exec("docker", ["tag", ref, tag]);
  if (tagged.code !== 0) throw new Failure(`can't tag ${tag}: ${escapeText(firstLine(tagged.stderr))}`);
  return `${tag}@${digest}`;
}

// The setup commands and settings in the image must be the ones this manifest gives,
// or an instance would run by rules nobody can read in the manifest: one edited after
// the build, or an image another Keelson built.
async function checkRules(exec: Exec, manifest: Manifest, image: string): Promise<void> {
  const r = await inImage(exec, image, "cat", [SETUP_SCRIPT, MANAGED_SETTINGS]);
  if (r.code !== 0 || r.stdout !== setupScript(manifest.image.setup) + managedSettings(manifest)) {
    throw new Failure("the image keelson.lock names was built with other setup commands, plugins or settings than this manifest gives. Run keelson build again");
  }
}

function inImage(exec: Exec, image: string, command: string, args: readonly string[]) {
  return exec("docker", ["run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", command, image, ...args]);
}
