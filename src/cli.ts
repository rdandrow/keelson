#!/usr/bin/env node
// The keelson command. `validate` checks a manifest and `build` builds its image;
// the plan (docs/plans/keelson-v1.md) adds `up`, `list`, `attach` and `down` in step
// 1.3.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, parsePlatform } from "./build.ts";
import { LOCK_FILE, PLATFORMS, serializeLock, validateLock, type Lock, type Platform } from "./lock.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { escapeControls, escapeText } from "./schema.ts";
import type { Tools } from "./tools.ts";
import pkg from "../package.json" with { type: "json" };

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const USAGE = `keelson ${pkg.version}
${pkg.description}

Usage:
  keelson validate [<manifest>]   Check a manifest (default: ./keelson.yaml)
  keelson build [<manifest>]      Build the manifest's image and write keelson.lock
      --platform <platform>       Build for linux/amd64 or linux/arm64 only (default:
                                  both; repeat it to name each)
      --source <directory>        Use the commit checked out in this directory as the
                                  app's code, instead of cloning project.repo
      --update                    Resolve the base image and plugins again
      --push                      Push the images to the manifest's image.registry
  keelson --version               Print the version
  keelson --help                  Show this help

Instances aren't built yet. See docs/plans/keelson-v1.md.
`;

// What a command may touch outside its arguments. Tests pass their own.
export interface Io {
  // Returns the file's text, or throws.
  readFile(path: string): string;
}

const realIo: Io = { readFile: (path) => readFileSync(path, "utf8") };

// What `build` touches besides: a lock file to write, and Docker, Git and the network.
export interface BuildIo extends Io {
  exists(path: string): boolean;
  writeFile(path: string, text: string): void;
  tools: Tools;
}

// `progress` is where a shown command's output goes: the user's standard error.
export function createTools(progress: { write(chunk: Buffer | string): unknown }): Tools {
  return {
  exec(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        // A build's progress goes straight to the user. Its result is read from
        // files and from standard output, never from the progress.
        stdio: ["ignore", "pipe", options.show ? "inherit" : "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        // docker push reports its progress on standard output. Keelson's own
        // standard output is kept for its result, so the user sees it on the other.
        if (options.show) progress.write(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  },
  async fetchText(url) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.text();
  },
  log: (line) => void progress.write(`keelson: ${line}\n`),
  };
}

const realTools = createTools(process.stderr);

const realBuildIo: BuildIo = {
  ...realIo,
  exists: existsSync,
  writeFile: (path, text) => writeFileSync(path, text),
  tools: realTools,
};

// Keelson's own directory: the one that holds docker/ and src/.
const KEELSON_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const DEFAULT_MANIFEST = "keelson.yaml";

// Exit codes: 0 success, 1 the command ran and the answer is no (an invalid
// manifest), 2 usage error. Takes its file access as `io` so tests can call it
// directly.
export function run(argv: readonly string[], io: Io = realIo): RunResult {
  const [first, ...rest] = argv;
  let result: RunResult;
  switch (first) {
    case "validate":
      if (rest.length > 1) return usageError(`unexpected argument: ${rest[1]}`);
      if (rest[0]?.startsWith("-")) return usageError(`unknown option: ${rest[0]}`);
      return validate(rest[0] ?? DEFAULT_MANIFEST, io);
    case undefined:
    case "--help":
    case "-h":
      result = { code: 0, stdout: USAGE, stderr: "" };
      break;
    case "--version":
    case "-v":
      result = { code: 0, stdout: `${pkg.version}\n`, stderr: "" };
      break;
    default:
      // An unknown command is reported before any extra arguments it was given.
      return usageError(`unknown command: ${first}`);
  }
  if (rest.length > 0) {
    return usageError(`unexpected argument: ${rest[0]}`);
  }
  return result;
}

// Reads and checks the manifest at `path`. Every command that reads one starts here.
function readManifest(path: string, io: Io): { manifest: Manifest } | { failed: RunResult } {
  // A path is text too: a file's name can hold a line break or an escape sequence.
  const shown = escapeText(path);
  let text: string;
  try {
    text = io.readFile(path);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // The system's message repeats the path.
    return { failed: { code: 1, stdout: "", stderr: `keelson: can't read ${shown}: ${escapeText(why)}\n` } };
  }
  const r = validateManifest(text, pkg.version);
  if (!r.ok) {
    // A parser's message can repeat text from the file (a tag's name, an alias's).
    // validateManifest escapes its errors already; escaping again changes nothing.
    const lines = r.errors.map((error) => `${shown}: ${escapeControls(error)}\n`).join("");
    return { failed: { code: 1, stdout: "", stderr: `${lines}keelson: ${shown} is not a valid manifest\n` } };
  }
  return { manifest: r.manifest };
}

function validate(path: string, io: Io): RunResult {
  const r = readManifest(path, io);
  if ("failed" in r) return r.failed;
  return { code: 0, stdout: `${escapeText(path)}: valid (manifest version ${r.manifest.version})\n`, stderr: "" };
}

// Commands that wait on something outside this process. Everything else is `run`.
export async function main(argv: readonly string[], io: BuildIo = realBuildIo): Promise<RunResult> {
  if (argv[0] === "build") return buildCommand(argv.slice(1), io);
  return run(argv, io);
}

async function buildCommand(args: readonly string[], io: BuildIo): Promise<RunResult> {
  let path: string | undefined;
  let sourceDir: string | undefined;
  let update = false;
  let push = false;
  const platforms: Platform[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--update") update = true;
    else if (arg === "--push") push = true;
    else if (arg === "--platform" || arg === "--source") {
      const value = args[++i];
      if (value === undefined || value === "") return usageError(`${arg} needs a value`);
      if (arg === "--source") {
        if (sourceDir !== undefined) return usageError("--source was given twice");
        // Docker runs in another directory, so a relative path is settled here.
        sourceDir = resolve(value);
      } else {
        const platform = parsePlatform(value);
        if (platform === undefined) return usageError(`unknown platform: ${escapeText(value)} (use ${PLATFORMS.join(" or ")})`);
        if (!platforms.includes(platform)) platforms.push(platform);
      }
    } else if (arg.startsWith("-")) return usageError(`unknown option: ${escapeText(arg)}`);
    else if (path !== undefined) return usageError(`unexpected argument: ${escapeText(arg)}`);
    else path = arg;
  }
  path ??= DEFAULT_MANIFEST;
  const read = readManifest(path, io);
  if ("failed" in read) return read.failed;

  // An earlier build's lock file keeps the base image and plugins where they were.
  // One that can't be read is refused, not ignored: ignoring it would move them.
  const lockPath = join(dirname(path), LOCK_FILE);
  const shownLock = escapeText(lockPath);
  let previous: Lock | undefined;
  if (io.exists(lockPath)) {
    let text: string;
    try {
      text = io.readFile(lockPath);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return { code: 1, stdout: "", stderr: `keelson: can't read ${shownLock}: ${escapeText(why)}\n` };
    }
    const lock = validateLock(text);
    if (!lock.ok) {
      const lines = lock.errors.map((error) => `${shownLock}: ${escapeControls(error)}\n`).join("");
      return {
        code: 1,
        stdout: "",
        stderr: `${lines}keelson: ${shownLock} is not a valid lock file. Delete it to build without it\n`,
      };
    }
    previous = lock.lock;
  }

  const result = await build(
    {
      manifest: read.manifest,
      ...(previous === undefined ? {} : { previous }),
      platforms: platforms.length > 0 ? platforms : PLATFORMS,
      update,
      push,
      ...(sourceDir === undefined ? {} : { sourceDir }),
      keelsonRoot: KEELSON_ROOT,
      keelsonVersion: pkg.version,
    },
    io.tools,
  );
  if (!result.ok) return { code: 1, stdout: "", stderr: `keelson: build failed: ${result.error}\n` };
  try {
    io.writeFile(lockPath, serializeLock(result.lock));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { code: 1, stdout: "", stderr: `keelson: can't write ${shownLock}: ${escapeText(why)}\n` };
  }
  const built = PLATFORMS.filter((p) => result.lock.image[p] !== undefined)
    .map((p) => `  ${p}  image ${result.lock.image[p]}  keeper ${result.lock.keeper[p]}\n`)
    .join("");
  return { code: 0, stdout: `${built}${shownLock}: written\n`, stderr: "" };
}

function usageError(message: string): RunResult {
  return { code: 2, stdout: "", stderr: `keelson: ${message}\nRun 'keelson --help' for usage.\n` };
}

if (import.meta.main) {
  const result = await main(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
