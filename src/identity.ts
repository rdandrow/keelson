// Who the owner is, and the sign-ins their instances run on (docs/architecture.md,
// "Identity"). Everything about signing in is behind this one interface. The real one
// is plan step 1.5's; tests and scripts/dev-keelson.ts use a stand-in, and the
// released command has no setting that swaps it.
import type { Credentials } from "./keeper.ts";
import { Failure } from "./tools.ts";

export interface Owner {
  login: string;
  // The account's numeric ID, which never changes.
  id: number;
}

export interface SignIn {
  owner: Owner;
  credentials: Credentials;
}

export interface Identity {
  // Signs the owner in for one instance of the project whose repository this is.
  // Rejects when the owner gives up.
  signIn(repo: string, signal?: AbortSignal): Promise<SignIn>;
  // Keeps an instance's sign-in in the owner's credential store.
  keep(instance: string, signIn: SignIn): Promise<void>;
  // The instance's sign-in, if this machine holds it. Holding it is the proof of
  // being the instance's owner.
  stored(instance: string): Promise<Credentials | undefined>;
  forget(instance: string): Promise<void>;
  // Every instance this machine holds a sign-in for.
  held(): Promise<string[]>;
}

export const noSignInYet: Identity = {
  async signIn() {
    throw new Failure("Keelson can't sign an owner in yet (plan step 1.5), and every instance has one");
  },
  async keep() {},
  async stored() {
    return undefined;
  },
  async forget() {},
  async held() {
    return [];
  },
};
