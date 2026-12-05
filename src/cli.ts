#!/usr/bin/env node
// The keelson command. Only --version and --help exist so far: the plan
// (docs/plans/keelson-v1.md) adds `up`, `list`, `attach` and `down` in step 1.2.
import pkg from "../package.json" with { type: "json" };

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const USAGE = `keelson ${pkg.version}
Reproducible, guarded workspaces for AI coding agents.

Usage:
  keelson --version   Print the version
  keelson --help      Show this help

Nothing else is built yet. See docs/plans/keelson-v1.md.
`;

// Exit codes: 0 success, 2 usage error. Kept pure (no process access) so tests can
// call it directly.
export function run(argv: readonly string[]): RunResult {
  const [first, ...rest] = argv;
  let result: RunResult;
  switch (first) {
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

function usageError(message: string): RunResult {
  return { code: 2, stdout: "", stderr: `keelson: ${message}\nRun 'keelson --help' for usage.\n` };
}

if (import.meta.main) {
  const result = run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
