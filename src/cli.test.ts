import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { run, USAGE } from "./cli.ts";

test("--version prints the package version", () => {
  assert.deepEqual(run(["--version"]), { code: 0, stdout: `${pkg.version}\n`, stderr: "" });
});

test("no arguments and --help both print usage", () => {
  assert.equal(run([]).stdout, USAGE);
  assert.equal(run(["--help"]).stdout, USAGE);
  assert.match(USAGE, /Usage:/);
  assert.ok(USAGE.includes(pkg.description), "help shows the same tagline as package.json");
});

test("an unknown command is a usage error (exit 2) naming the command", () => {
  const r = run(["launch"]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /unknown command: launch/);
});

test("an unknown command with arguments is reported as unknown, not as extra args", () => {
  const r = run(["launch", "now"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command: launch/);
});

test("extra arguments are a usage error", () => {
  const r = run(["--version", "extra"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unexpected argument: extra/);
});

test("the entry point wires argv, output and exit code", () => {
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const ok = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, `${pkg.version}\n`);
  const bad = spawnSync(process.execPath, [cli, "launch"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown command: launch/);
});
