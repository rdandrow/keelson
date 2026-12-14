import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { run, USAGE } from "./cli.ts";
import type { Io } from "./cli.ts";

const VALID = `version: 0
keelson: ">=0.1"
project:
  name: sample
  repo: https://github.com/example/sample
runtime: claude-code
image:
  base: node:22-bookworm
`;

// An Io holding these files and nothing else.
function files(contents: Record<string, string>): Io {
  return {
    readFile(path) {
      const text = contents[path];
      if (text === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      return text;
    },
  };
}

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

test("validate accepts a valid manifest, at the default path or a given one", () => {
  assert.deepEqual(run(["validate"], files({ "keelson.yaml": VALID })), {
    code: 0,
    stdout: "keelson.yaml: valid (manifest version 0)\n",
    stderr: "",
  });
  assert.deepEqual(run(["validate", "sub/k.yaml"], files({ "sub/k.yaml": VALID })), {
    code: 0,
    stdout: "sub/k.yaml: valid (manifest version 0)\n",
    stderr: "",
  });
});

test("validate refuses an invalid manifest with exit 1 and one line per problem", () => {
  const r = run(["validate"], files({ "keelson.yaml": VALID.replace("runtime: claude-code\n", "") + "extra: 1\n" }));
  assert.deepEqual(r, {
    code: 1,
    stdout: "",
    stderr:
      "keelson.yaml: runtime: required\n" +
      "keelson.yaml: extra: unknown field\n" +
      "keelson: keelson.yaml is not a valid manifest\n",
  });
});

test("validate checks the manifest's range against this Keelson's version", () => {
  const next = `${Number(pkg.version.split(".")[0]) + 1}.0.0`;
  const r = run(["validate"], files({ "keelson.yaml": VALID.replace(">=0.1", `>=${next}`) }));
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(`keelson.yaml: keelson: needs Keelson >=${next}, and this is Keelson ${pkg.version}\n`), r.stderr);
});

test("validate reports a manifest it can't read with exit 1", () => {
  const r = run(["validate"], files({}));
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^keelson: can't read keelson\.yaml: ENOENT/);
});

test("validate takes at most one path and no options", () => {
  assert.match(run(["validate", "a.yaml", "b.yaml"], files({})).stderr, /unexpected argument: b\.yaml/);
  assert.equal(run(["validate", "a.yaml", "b.yaml"], files({})).code, 2);
  assert.match(run(["validate", "--strict"], files({})).stderr, /unknown option: --strict/);
  assert.equal(run(["validate", "--strict"], files({})).code, 2);
});

test("validate prints no control character from the manifest, whatever the message", () => {
  const esc = String.fromCodePoint(0x1b);
  const cases = [
    VALID + `x: !<a${esc}[31mred> 1\n`, // the parser repeats a tag's name
    VALID + `x: *a${esc}b\n`, // and an alias's
    VALID.replace("version: 0", `version: "${String.fromCodePoint(0x9b, 0x2028, 0x61c)}x"`), // a value the message shows
  ];
  for (const text of cases) {
    const r = run(["validate"], files({ "keelson.yaml": text }));
    assert.equal(r.code, 1);
    // Checked against the characters the cases use, not against escapeControls, which
    // is what's under test.
    const lines = r.stderr.replace(/\n$/, "").split("\n");
    assert.equal(lines.length, 2, JSON.stringify(r.stderr));
    for (const cp of [0x1b, 0x9b, 0x2028, 0x61c]) {
      assert.ok(!r.stderr.includes(String.fromCodePoint(cp)), `U+${cp.toString(16)} in ${JSON.stringify(r.stderr)}`);
    }
  }
  const r = run(["validate"], files({ "keelson.yaml": VALID + `x: !<a${esc}[31mred> 1\n` }));
  assert.match(r.stderr, /Unresolved tag: a\\u001b\[31mred/);
});

test("validate prints the path it was given with its control characters escaped", () => {
  const path = `x${String.fromCodePoint(10)}k.yaml: valid${String.fromCodePoint(0x1b)}[2J`;
  const shown = "x\\u000ak.yaml: valid\\u001b[2J";
  const missing = run(["validate", path], files({}));
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr.split("\n").length, 2, JSON.stringify(missing.stderr));
  assert.ok(missing.stderr.startsWith(`keelson: can't read ${shown}: ENOENT`), missing.stderr);
  const bad = run(["validate", path], files({ [path]: VALID + "extra: 1\n" }));
  assert.deepEqual(bad.stderr, `${shown}: extra: unknown field\nkeelson: ${shown} is not a valid manifest\n`);
  const ok = run(["validate", path], files({ [path]: VALID }));
  assert.equal(ok.stdout, `${shown}: valid (manifest version 0)\n`);
  // A name that spells out an escape with a real backslash prints differently from
  // one holding the character itself.
  const bs = String.fromCodePoint(92);
  const spelt = run(["validate", `x${bs}u000ak.yaml`], files({}));
  const real = run(["validate", `x${String.fromCodePoint(10)}k.yaml`], files({}));
  assert.notEqual(spelt.stderr, real.stderr);
  assert.ok(spelt.stderr.startsWith(`keelson: can't read x${bs}${bs}u000ak.yaml: `), spelt.stderr);
});

test("validate reads a real file through the entry point", () => {
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "keelson-validate-"));
  try {
    writeFileSync(join(dir, "keelson.yaml"), VALID);
    const ok = spawnSync(process.execPath, [cli, "validate"], { encoding: "utf8", cwd: dir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, "keelson.yaml: valid (manifest version 0)\n");
    writeFileSync(join(dir, "bad.yaml"), VALID.replace("version: 0", "version: 7"));
    const bad = spawnSync(process.execPath, [cli, "validate", "bad.yaml"], { encoding: "utf8", cwd: dir });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /bad\.yaml: version: this Keelson reads manifest version 0 only/);
    const missing = spawnSync(process.execPath, [cli, "validate", "none.yaml"], { encoding: "utf8", cwd: dir });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /can't read none\.yaml/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
