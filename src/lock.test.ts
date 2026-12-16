import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import schema from "../schemas/lock.v0.schema.json" with { type: "json" };
import { serializeLock, validateLock, type Lock } from "./lock.ts";

const HEX = "0123456789abcdef";
const COMMIT = HEX.repeat(2) + "01234567";
const SUM = HEX.repeat(4);
const DIGEST = `sha256:${SUM}`;

const LOCK: Lock = {
  version: 0,
  keelson: "0.1.0",
  source: { repo: "https://github.com/example/sample", commit: COMMIT },
  base: { image: "node:24-bookworm", digest: DIGEST },
  runtime: { name: "claude-code", version: "2.1.332", sha256: { "linux/amd64": SUM, "linux/arm64": SUM } },
  marketplaces: [{ github: "example/plugins", commit: COMMIT }],
  image: { "linux/arm64": DIGEST },
  keeper: { "linux/arm64": DIGEST },
};

// The errors for LOCK after `edit` changed a copy of it.
function errorsFor(edit: (lock: Record<string, any>) => void): string[] {
  const copy = structuredClone(LOCK) as Record<string, any>;
  edit(copy);
  const r = validateLock(JSON.stringify(copy));
  return r.ok ? [] : r.errors;
}

const doc = readFileSync(new URL("../docs/lock.md", import.meta.url), "utf8");

test("a lock file is valid as written, and reads back as what was written", () => {
  const r = validateLock(serializeLock(LOCK));
  assert.deepEqual(r, { ok: true, lock: LOCK });
});

test("the same lock is always the same text, whatever order its fields were given in", () => {
  const shuffled = {
    keeper: { "linux/arm64": DIGEST, "linux/amd64": DIGEST },
    image: { "linux/arm64": DIGEST, "linux/amd64": DIGEST },
    marketplaces: [{ commit: COMMIT, github: "example/plugins" }],
    runtime: { sha256: { "linux/arm64": SUM, "linux/amd64": SUM }, version: "2.1.332", name: "claude-code" },
    base: { digest: DIGEST, image: "node:24-bookworm" },
    source: { commit: COMMIT, repo: "https://github.com/example/sample" },
    keelson: "0.1.0",
    version: 0,
  } as Lock;
  const text = serializeLock(shuffled);
  assert.equal(text, serializeLock(JSON.parse(text) as Lock));
  assert.deepEqual(Object.keys(JSON.parse(text) as object), [
    "version", "keelson", "source", "base", "runtime", "marketplaces", "image", "keeper",
  ]);
  assert.deepEqual(Object.keys((JSON.parse(text) as Lock).image), ["linux/amd64", "linux/arm64"]);
  assert.ok(text.endsWith("}\n"));
});

test("the example in docs/lock.md is a valid lock file", () => {
  const example = /```json\n([\s\S]*?)```/.exec(doc)?.[1];
  assert.ok(example, "docs/lock.md has a json example");
  const r = validateLock(example);
  assert.deepEqual(r.ok ? [] : r.errors, []);
  assert.ok(r.ok);
  // The example is in the order Keelson writes, with both platforms.
  assert.equal(serializeLock(r.lock), example);
  assert.deepEqual(Object.keys(r.lock.image), ["linux/amd64", "linux/arm64"]);
});

// The dotted path of every field in the schema, following $ref.
function leafFields(node: any, prefix = ""): string[] {
  if (node.$ref) return leafFields((schema.$defs as Record<string, unknown>)[node.$ref.split("/").pop()], prefix);
  if (node.items) return leafFields(node.items, `${prefix}[]`);
  if (node.properties === undefined) return [prefix];
  return Object.entries(node.properties).flatMap(([name, child]) => leafFields(child, prefix === "" ? name : `${prefix}.${name}`));
}

test("every field in the schema has a row in the doc's table, and no row is for anything else", () => {
  const rows = doc
    .split("\n")
    .filter((line) => /^\| `[a-z]/.test(line))
    .flatMap((line) => [...(line.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  // A list of this test's own, so a field removed from both the schema and the doc
  // is noticed.
  const expected = [
    "version", "keelson", "source.repo", "source.commit", "base.image", "base.digest", "runtime.name",
    "runtime.version", "runtime.sha256.linux/amd64", "runtime.sha256.linux/arm64", "marketplaces[].github",
    "marketplaces[].commit", "image.linux/amd64", "image.linux/arm64", "keeper.linux/amd64", "keeper.linux/arm64",
  ];
  assert.deepEqual(leafFields(schema).sort(), [...expected].sort());
  assert.deepEqual(rows.sort(), [...expected].sort());
});

test("a lock file for another schema version is refused before anything else", () => {
  assert.deepEqual(errorsFor((l) => { l["version"] = 1; l["new_field"] = 1; }), [
    "version: this Keelson reads lock file version 0 only, and this lock file says 1",
  ]);
  assert.deepEqual(errorsFor((l) => { delete l["version"]; }), ["version: required"]);
});

test("every field is required, and an unknown one is refused at every level", () => {
  for (const field of ["keelson", "source", "base", "runtime", "marketplaces", "image", "keeper"]) {
    assert.deepEqual(errorsFor((l) => { delete l[field]; }), [`${field}: required`]);
  }
  for (const [group, field] of [["source", "repo"], ["source", "commit"], ["base", "image"], ["base", "digest"],
    ["runtime", "name"], ["runtime", "version"], ["runtime", "sha256"]] as const) {
    assert.deepEqual(errorsFor((l) => { delete l[group][field]; }), [`${group}.${field}: required`]);
  }
  assert.deepEqual(errorsFor((l) => { delete l["runtime"].sha256["linux/amd64"]; }).length, 1);
  assert.deepEqual(errorsFor((l) => { delete l["runtime"].sha256["linux/arm64"]; }).length, 1);
  assert.deepEqual(errorsFor((l) => { delete l["marketplaces"][0].commit; }), ["marketplaces[0].commit: required"]);
  assert.deepEqual(errorsFor((l) => { delete l["marketplaces"][0].github; }), ["marketplaces[0].github: required"]);
  for (const at of [(l: any) => l, (l: any) => l.source, (l: any) => l.base, (l: any) => l.runtime,
    (l: any) => l.runtime.sha256, (l: any) => l.marketplaces[0], (l: any) => l.image, (l: any) => l.keeper]) {
    const errors = errorsFor((l) => { at(l)["extra"] = 1; });
    assert.equal(errors.length, 1, errors.join("\n"));
    assert.match(errors[0] ?? "", /extra: unknown field$/);
  }
  // A platform Keelson doesn't build for is an unknown field too.
  assert.match(errorsFor((l) => { l["image"]["linux/riscv64"] = DIGEST; })[0] ?? "", /unknown field$/);
});

test("an image or a keeper with no platform is refused", () => {
  assert.equal(errorsFor((l) => { l["image"] = {}; }).length, 1);
  assert.equal(errorsFor((l) => { l["keeper"] = {}; }).length, 1);
  assert.deepEqual(errorsFor((l) => { l["marketplaces"] = []; }), []);
});

test("each pattern in the schema holds at its edge", () => {
  const cases: [string, (l: any, v: unknown) => void, unknown[], unknown[]][] = [
    ["keelson", (l, v) => { l.keelson = v; }, ["10.20.30"], ["0.1", "0.1.0.0", "v0.1.0", "0.1.0-rc1", " 0.1.0", 1]],
    ["runtime.version", (l, v) => { l.runtime.version = v; }, ["2.1.89"], ["2.1", "latest", "2.1.332\n"]],
    ["runtime.name", (l, v) => { l.runtime.name = v; }, [], ["codex", ""]],
    ["source.repo", (l, v) => { l.source.repo = v; }, ["x"], ["", "a b", "a\tb", "a\n"]],
    ["base.image", (l, v) => { l.base.image = v; }, ["node"], ["", "node 24", "node\n"]],
    ["source.commit", (l, v) => { l.source.commit = v; }, [], [COMMIT.slice(1), `${COMMIT}0`, COMMIT.toUpperCase(), `g${COMMIT.slice(1)}`]],
    ["marketplaces[0].commit", (l, v) => { l.marketplaces[0].commit = v; }, [], [COMMIT.slice(1), `${COMMIT}0`, "main"]],
    ["marketplaces[0].github", (l, v) => { l.marketplaces[0].github = v; }, ["a/b", "A_.-/b_.-"], ["a", "a/b/c", "a/b#x", "https://github.com/a/b", ""]],
    ["base.digest", (l, v) => { l.base.digest = v; }, [], [SUM, `sha256:${SUM.slice(1)}`, `sha256:${SUM}0`, `sha512:${SUM}`, `sha256:${SUM.toUpperCase()}`]],
    ["image.linux/arm64", (l, v) => { l.image["linux/arm64"] = v; }, [], [SUM, `sha256:${SUM.slice(1)}`, "latest"]],
    ["image.linux/amd64", (l, v) => { l.image["linux/amd64"] = v; }, [DIGEST], [SUM, ""]],
    ["keeper.linux/arm64", (l, v) => { l.keeper["linux/arm64"] = v; }, [], [SUM, `sha256:${SUM}0`]],
    ["keeper.linux/amd64", (l, v) => { l.keeper["linux/amd64"] = v; }, [DIGEST], [SUM]],
    ["runtime.sha256.linux/amd64", (l, v) => { l.runtime.sha256["linux/amd64"] = v; }, [], [DIGEST, SUM.slice(1), `${SUM}0`, SUM.toUpperCase()]],
    ["runtime.sha256.linux/arm64", (l, v) => { l.runtime.sha256["linux/arm64"] = v; }, [], [DIGEST, SUM.slice(1), `${SUM}0`]],
  ];
  for (const [name, set, good, bad] of cases) {
    for (const value of good) assert.deepEqual(errorsFor((l) => set(l, value)), [], `${name} accepts ${JSON.stringify(value)}`);
    for (const value of bad) {
      assert.equal(errorsFor((l) => set(l, value)).length, 1, `${name} refuses ${JSON.stringify(value)}`);
    }
  }
});

test("a lock file that reads two ways, or isn't a mapping, is refused", () => {
  const text = serializeLock(LOCK);
  const twice = text.replace('"keelson": "0.1.0",', '"keelson": "9.9.9",\n  "keelson": "0.1.0",');
  const r = validateLock(twice);
  assert.ok(!r.ok && /keys must be unique/.test(r.errors[0] ?? ""), JSON.stringify(r));
  assert.equal(validateLock("[]").ok, false);
  assert.equal(validateLock("").ok, false);
  assert.equal(validateLock("{").ok, false);
  assert.equal(validateLock(text.replace('"version": 0', '"version": !custom 0')).ok, false);
  assert.equal(validateLock(`%YAML 1.1\n---\n${text}`).ok, false);
});

test("errors hold no control character from the file", () => {
  const esc = String.fromCodePoint(27);
  const r = validateLock(serializeLock(LOCK).replace('"keeper"', JSON.stringify(`kee${esc}[2Jper`)));
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.every((e) => !e.includes(esc)), JSON.stringify(r));
});
