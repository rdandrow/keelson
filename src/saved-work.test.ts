// Reading what save-work.sh prints and what is kept of it. The scripts themselves run in
// an instance, in lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastOwnerFile } from "./identity.ts";
import { parseWork } from "./saved-work.ts";
import { Failure } from "./tools.ts";

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const WHOLE = [`files ${A}`, `index ${B}`, "head refs/heads/x", `ref ${A} refs/heads/x`, `ref ${B} refs/tags/é"'$(x)`, `stash ${A}`, `lost ${B}`, "commits 3", "changed", "ignored 2", 'left "a\\nb"', "left  c d", "bundle AP8=", ""];

test("what a save printed is read whole, with names only as names", () => {
  const work = parseWork(WHOLE.join("\n"));
  assert.deepEqual(work, {
    changed: true, commits: 3, stashes: 1, lost: 1, lines: WHOLE.slice(0, 7), bundle: Buffer.from([0, 255]),
    left: { ignored: ['"a\\nb"', " c d"], ignoredCount: 2, worktrees: [], unfinished: false },
  });
  assert.equal(parseWork(WHOLE.with(8, "unfinished").join("\n")).left.unfinished, true);
  assert.deepEqual(parseWork(["worktree a b", ...WHOLE].join("\n")).left.worktrees, ["a b"]);
  assert.equal(parseWork(WHOLE.with(2, `head ${A}`).join("\n")).lines[2], `head ${A}`);
});

test("anything missing, cut or unexpected in it is refused", () => {
  for (const missing of [0, 2, 7, 12]) assert.throws(() => parseWork(WHOLE.toSpliced(missing, 1).join("\n")), Failure, WHOLE[missing]);
  for (const odd of ["bundle", "bundle AP8", "bundle A!==", "files x", `files ${A} x`, `ref ${A} refs/keelson/x`, `ref ${A} HEAD`, `ref ${A} refs/heads/a b`, `ref ${A} refs/heads/\uFFFD`, "head ", "head x", "commits -1", "ignored x", "changed 1", "x", `files ${A}`]) {
    assert.throws(() => parseWork([odd, ...WHOLE].join("\n")), /couldn't be read whole/, odd);
  }
});

test("who last signed in is kept in a file of the owner's own, and a broken one says so", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keelson-owner-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "made", "owner.json");
  const last = lastOwnerFile(path);
  assert.equal(last.read(), undefined);
  last.write({ login: "x", id: 7 });
  assert.deepEqual(last.read(), { login: "x", id: 7 });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // The same again writes nothing, so it works where nothing can be written.
  chmodSync(join(dir, "made"), 0o500);
  last.write({ login: "x", id: 7 });
  assert.throws(() => last.write({ login: "y", id: 8 }), /can't write down who signed in/);
  assert.deepEqual(last.read(), { login: "x", id: 7 });
  chmodSync(join(dir, "made"), 0o700);
  for (const text of ["", "null", "{}", '{"login":"x","id":"7"}', '{"login":"x","id":0}', '{"login":"x","id":1.5}']) {
    writeFileSync(path, text);
    assert.throws(() => last.read(), /doesn't say who last signed in\. Delete it/, text);
  }
  assert.throws(() => lastOwnerFile(dir).read(), /can't read who last signed in/);
  assert.throws(() => lastOwnerFile(join(path, "x")).write({ login: "x", id: 7 }), /can't write down who signed in/);
});
