// Stands in for signing in to GitHub (plan step 1.3) until step 1.5 builds it, and in
// tests after that: a fixed owner, and no GitHub token or model key. Tests and
// scripts/dev-keelson.ts use it. The keelson command never does, and has no setting
// for it.
import type { Identity, LastOwner, Owner, SignIn } from "./identity.ts";
import type { Credentials } from "./keeper.ts";

export const FAKE_OWNER = { login: "dev-owner", id: 1 };
export const NO_CREDENTIALS: Credentials = { github: null, model: null };

// `stored` says whether this machine holds a sign-in for an instance. It says yes to
// all by default, so one command can use an instance another one made.
export function fakeIdentity(more: Partial<Identity> = {}): Identity {
  const signIn: SignIn = { owner: FAKE_OWNER, credentials: NO_CREDENTIALS };
  return {
    signIn: async () => signIn,
    async keep() {},
    stored: async () => NO_CREDENTIALS,
    async forget() {},
    ...more,
  };
}

export function memoryLastOwner(owner?: Owner): LastOwner {
  return { read: () => owner, write: (o) => void (owner = o) };
}
