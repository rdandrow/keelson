// Who the owner is, and the sign-ins their instances run on (docs/architecture.md,
// "Identity"). Everything about signing in is behind this one interface. The real one
// is plan step 1.5's; tests and scripts/dev-keelson.ts use a stand-in, and the
// released command has no setting that swaps it.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Credentials } from "./keeper.ts";
import { escapeText } from "./schema.ts";
import { Failure, message } from "./tools.ts";

export interface Owner {
  login: string;
  // The account's numeric ID, which never changes.
  id: number;
}

export interface SignIn {
  owner: Owner;
  credentials: Credentials;
}

// What a sign-in is asked for: the manifest's project.repo, and its
// github.app_client_id and github.repository_id when it gives them.
export interface SignInRequest {
  repo: string;
  clientId?: string;
  repositoryId?: number;
  // The sign-in is for GitHub alone (a build's clone, or proof of who removes an
  // instance): the model key isn't read, so a command that prints it can't fail this.
  githubOnly?: boolean;
}

// What a command needs of a kept sign-in.
export interface Need {
  // Only who the owner is: nothing is renewed, and the model key isn't read.
  proof?: boolean;
  // How long the GitHub token must still be good for, in milliseconds: one with less
  // left is renewed first, since nothing renews it while a session runs.
  lasting?: number;
}

export interface Identity {
  // Signs the owner in for one instance of the project whose repository this is.
  // Rejects when the owner gives up.
  signIn(request: SignInRequest, signal?: AbortSignal): Promise<SignIn>;
  // Keeps an instance's sign-in in the owner's credential store.
  keep(instance: string, signIn: SignIn): Promise<void>;
  // The instance's sign-in, if this machine holds it. Holding it is the proof of
  // being the instance's owner.
  stored(instance: string, need?: Need): Promise<Credentials | undefined>;
  forget(instance: string): Promise<void>;
  // Whether `stored` got the instance a new token in this command: its keeper still holds
  // the old one.
  renewed?(instance: string): boolean;
  // The keeper has been given what `stored` returned. Until this is called, `renewed`
  // stays true for a renewed sign-in in every later command: a handover that an error
  // or an interrupt stopped is still owed.
  // `token` is the GitHub token it was given: if another command has renewed since, the
  // newer one is still owed.
  handed?(instance: string, token: string | undefined): Promise<void>;
  // Deletes the sign-ins of instances that are gone from the backend in use, given the
  // ones that are there. It never rejects: a store that fails stops no command.
  // `asOf` is when they were listed: a sign-in kept since isn't one of a removed instance.
  sweep?(present: readonly string[], asOf: number): Promise<void>;
}

// Who last signed in on this machine. It is remembered, not proven, and no secret: enough
// to find the owner's own files in a store on their own machine, and for nothing else.
export interface LastOwner {
  read(): Owner | undefined;
  write(owner: Owner): void;
}

export function lastOwnerFile(path: string): LastOwner {
  return {
    read() {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new Failure(`can't read who last signed in: ${escapeText(message(e))}`);
      }
      try {
        const { login, id } = JSON.parse(text) as Owner;
        if (typeof login === "string" && Number.isSafeInteger(id) && id > 0) return { login, id };
      } catch {
        // The same as one that says something else.
      }
      throw new Failure(`${escapeText(path)} doesn't say who last signed in. Delete it, and it is written again at the next sign-in`);
    },
    write({ login, id }) {
      try {
        const text = `${JSON.stringify({ login, id })}\n`;
        // Most commands are the same owner's again.
        if (existsSync(path) && readFileSync(path, "utf8") === text) return;
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        // Beside it first: a full disk leaves the old one whole.
        const next = `${path}.${process.pid}`;
        try {
          writeFileSync(next, text, { mode: 0o600 });
          renameSync(next, path);
        } finally {
          rmSync(next, { force: true });
        }
      } catch (e) {
        throw new Failure(`can't write down who signed in: ${escapeText(message(e))}`);
      }
    },
  };
}
