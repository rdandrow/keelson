#!/usr/bin/env node
// The keelson command with a stand-in for the owner's sign-in, for trying instances
// before plan step 1.5 adds the real one:
//   node scripts/dev-keelson.ts up <manifest> --source <checkout>
// It hands an instance no credentials. For working on Keelson only: it isn't part of a
// release, and the keelson command has no setting that does this.
import { runCli } from "../src/cli.ts";
import { fakeIdentity } from "../src/fake-identity.test-helper.ts";

await runCli(process.argv.slice(2), { identity: fakeIdentity() });
