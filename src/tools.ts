// How Keelson runs other programs and reaches the network. Everything outside this
// process goes through `Tools`, so tests can stand in for Docker, Git and the network.
import { escapeText } from "./schema.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  // Let the command's own progress output through to the user as it runs.
  show?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  // What the command reads on its standard input. A secret goes to a command this
  // way: arguments and variables can be read by others on the machine.
  input?: string;
  // Another command, whose output is what this one reads. If it fails, that is the result.
  from?: { command: string; args: readonly string[] };
  // Hand the command the user's own terminal. Its output isn't captured.
  interactive?: boolean;
}

export interface Tools {
  // Runs a program with these arguments, never through a shell. Resolves with its
  // exit code; rejects only when the program can't be started.
  exec(command: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  // The body of an HTTPS GET, or a rejection.
  fetchText(url: string): Promise<string>;
  // One line of progress for the user.
  log(line: string): void;
}

export type Exec = (command: string, args: readonly string[], more?: ExecOptions) => Promise<ExecResult>;

// A problem that ends a command, with a message for the user.
export class Failure extends Error {}

// Runs programs in one directory. A program that can't be started (it isn't
// installed) ends the command like any other failure, with a line and not a stack
// trace.
export function execIn(tools: Tools, cwd: string): Exec {
  return async (command, args, more = {}) => {
    try {
      return await tools.exec(command, args, { cwd, ...more });
    } catch (e) {
      throw new Failure(`can't run ${command}: ${escapeText(message(e))}`);
    }
  };
}

export function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
