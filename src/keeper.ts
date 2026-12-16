#!/usr/bin/env node
// The keeper: the process in the container beside each instance
// (docs/architecture.md). Plan step 1.2 builds its image, and this is all it runs so
// far: it says what it is and waits to be stopped. The steps that give it work are
// 1.3 (answering the CLI), 1.5 (the broker), 1.6 (the event log writer) and 3.4 (the
// egress proxy).
import pkg from "../package.json" with { type: "json" };

export const KEEPER_BANNER = `keelson keeper ${pkg.version}`;

if (import.meta.main) {
  console.log(KEEPER_BANNER);
  if (!process.argv.includes("--version")) {
    // Exit with success when asked to stop, so the restart policy (on-failure)
    // leaves a keeper that was stopped on purpose stopped.
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
    setInterval(() => {}, 2 ** 30);
  }
}
