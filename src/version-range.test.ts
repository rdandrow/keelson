import { test } from "node:test";
import assert from "node:assert/strict";
import { checkVersionRange } from "./version-range.ts";

test("a range holds when every comparator does", () => {
  for (const [range, version] of [
    [">=0.1", "0.1.0"],
    [">=0.1", "2.0.0"],
    [">=0.1 <1", "0.9.9"],
    ["0.3", "0.3.0"],
    ["=0.3.1", "0.3.1"],
    [">0.3 <=0.4.2", "0.4.2"],
    ["<10", "9.99.99"],
  ] as const) {
    assert.deepEqual(checkVersionRange(range, version), { ok: true }, `${range} on ${version}`);
  }
});

test("a Keelson older than the range is refused, naming the comparator", () => {
  const r = checkVersionRange(">=0.2 <1", "0.1.9");
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.reason, />=0\.2/);
});

test("a Keelson newer than the range is refused", () => {
  assert.equal(checkVersionRange(">=0.1 <1", "1.0.0").ok, false);
  assert.equal(checkVersionRange("<=0.4", "0.4.1").ok, false);
  assert.equal(checkVersionRange(">0.4", "0.4.0").ok, false);
  assert.equal(checkVersionRange("0.3", "0.3.1").ok, false);
});

test("versions compare by number, not by text", () => {
  assert.equal(checkVersionRange(">=0.10", "0.9.0").ok, false);
  assert.equal(checkVersionRange(">=0.9", "0.10.0").ok, true);
});

test("a range Keelson can't read is refused, not guessed at", () => {
  for (const range of ["", "^0.1", "~0.1", ">=0.1.0-beta", ">= 0.1", "0.1 || 0.2", "*", ">=0.1.2.3", "latest"]) {
    const r = checkVersionRange(range, "0.1.0");
    assert.equal(r.ok, false, `"${range}" should be refused`);
    assert.match(r.ok ? "" : r.reason, /can't read/);
  }
});

test("a Keelson version that isn't three numbers is refused", () => {
  for (const version of ["0.1", "0.1.0-dev", "v0.1.0", ""]) {
    assert.equal(checkVersionRange(">=0.1", version).ok, false, `"${version}" should be refused`);
  }
});
