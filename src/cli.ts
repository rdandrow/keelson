#!/usr/bin/env node
// The keelson command. `validate` checks a manifest; the plan
// (docs/plans/keelson-v1.md) adds `up`, `list`, `attach` and `down` in step 1.3.
import { readFileSync } from "node:fs";
import { validateManifest } from "./manifest.ts";
import { escapeControls, escapeText } from "./schema.ts";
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
  keelson --version               Print the version
  keelson --help                  Show this help

Nothing else is built yet. See docs/plans/keelson-v1.md.
`;

// What a command may touch outside its arguments. Tests pass their own.
export interface Io {
  // Returns the file's text, or throws.
  readFile(path: string): string;
}

const realIo: Io = { readFile: (path) => readFileSync(path, "utf8") };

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

function validate(path: string, io: Io): RunResult {
  // A path is text too: a file's name can hold a line break or an escape sequence.
  const shown = escapeText(path);
  let text: string;
  try {
    text = io.readFile(path);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // The system's message repeats the path.
    return { code: 1, stdout: "", stderr: `keelson: can't read ${shown}: ${escapeText(why)}\n` };
  }
  const r = validateManifest(text, pkg.version);
  if (!r.ok) {
    // A parser's message can repeat text from the file (a tag's name, an alias's).
    // validateManifest escapes its errors already; escaping again changes nothing.
    const lines = r.errors.map((error) => `${shown}: ${escapeControls(error)}\n`).join("");
    return { code: 1, stdout: "", stderr: `${lines}keelson: ${shown} is not a valid manifest\n` };
  }
  return { code: 0, stdout: `${shown}: valid (manifest version ${r.manifest.version})\n`, stderr: "" };
}

function usageError(message: string): RunResult {
  return { code: 2, stdout: "", stderr: `keelson: ${message}\nRun 'keelson --help' for usage.\n` };
}

if (import.meta.main) {
  const result = run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
