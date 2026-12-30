#!/usr/bin/env node
// The keelson command with a stand-in for the owner's GitHub sign-in, for trying
// instances before the second part of plan step 1.5 adds the real one:
//   node scripts/dev-keelson.ts up <manifest> --source <checkout>
// The owner is a fixed name, and the instance gets no GitHub token: its broker fetches a
// public repository with none. The model key is the real one, read as the released
// command will read it (src/model-key.ts), so with one set a session talks to the model
// and is billed for it; with none the broker refuses model requests. For working on
// Keelson only: it isn't part of a release, and the keelson command has no setting that
// does this.
import { createTools, runCli } from "../src/cli.ts";
import { FAKE_OWNER, fakeIdentity } from "../src/fake-identity.test-helper.ts";
import { readModelKey } from "../src/model-key.ts";

const tools = createTools(process.stderr);
const credentials = async () => ({ github: null, model: (await readModelKey(process.env, tools)) ?? null });

await runCli(process.argv.slice(2), { identity: fakeIdentity({ signIn: async () => ({ owner: FAKE_OWNER, credentials: await credentials() }), stored: credentials }) });
