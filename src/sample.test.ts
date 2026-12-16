// The sample project (examples/sample, plan step 1.1) is what every later step is
// built and tested against, so these tests keep it a working adopter: its manifest
// is valid for this Keelson, the files the manifest names exist, and its own tests
// pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { validateManifest, type Manifest } from "./manifest.ts";

const SAMPLE = new URL("../examples/sample/", import.meta.url);

function sampleManifest(): Manifest {
  const r = validateManifest(readFileSync(new URL("keelson.yaml", SAMPLE), "utf8"), pkg.version);
  assert.deepEqual(r.ok ? [] : r.errors, []);
  assert.ok(r.ok);
  return r.manifest;
}

test("the sample project's manifest is valid for this Keelson", () => {
  const manifest = sampleManifest();
  assert.equal(manifest.project.name, "keelson-sample");
  // The build (1.2) has something to install and something to resolve.
  assert.deepEqual(manifest.image.setup, ["npm ci"]);
  assert.ok(manifest.agent.plugins.enabled.length > 0, "the sample enables a plugin");
});

test("every file the sample's manifest names exists", () => {
  const manifest = sampleManifest();
  const named = [...manifest.image.setup_inputs, manifest.policy, manifest.test_env?.compose];
  assert.ok(manifest.image.setup_inputs.length > 0, "the sample lists a setup input");
  for (const path of named) {
    if (path === undefined) continue;
    assert.ok(existsSync(new URL(path, SAMPLE)), `${path} exists in examples/sample`);
  }
});

test("the sample project's own tests pass", () => {
  // The same command its package.json and its instance run.
  const scripts = (JSON.parse(readFileSync(new URL("package.json", SAMPLE), "utf8")) as { scripts: Record<string, string> })
    .scripts;
  assert.equal(scripts["test"], "node --test");
  const r = spawnSync(process.execPath, ["--test"], {
    cwd: fileURLToPath(SAMPLE),
    encoding: "utf8",
    timeout: 60_000,
    // The outer test runner's variables would make this run report to it.
    env: { PATH: process.env["PATH"] ?? "" },
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  // A run that found no test files also exits 0.
  const passed = Number(/^ℹ pass (\d+)$/m.exec(r.stdout)?.[1] ?? 0);
  assert.ok(passed >= 5, `the sample's tests ran (${passed} passed)`);
});
