// The design pages map threats and findings to plan steps by number. The plan has
// been renumbered before, and a page that names a step the plan no longer has points
// its reader at nothing. These tests read the pages and the plan and compare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}

// A step is a checklist line in the plan: "- [ ] **3.1 Policy file and gate.**"
export function planSteps(plan: string): Set<string> {
  return new Set([...plan.matchAll(/^- \[[ x]\] \*\*(\d+\.\d+) /gm)].map((m) => m[1] ?? ""));
}

// A step reference is a bare "3.1". A version (2.1.332), an amount ($0.05), a date,
// or a number that is part of a word or a longer number is not one.
export function stepRefs(text: string): string[] {
  return [...text.matchAll(/(?<![\d.$\w-])(\d{1,2}\.\d{1,2})(?![\d\w]|\.\d)/g)].map((m) => m[1] ?? "");
}

const plan = read("docs/plans/keelson-v1.md");
const steps = planSteps(plan);

// Pages whose bare "N.M" numbers are all meant as plan steps.
const PAGES = [
  "docs/threat-model.md",
  "docs/runtime-claude-code.md",
  "docs/architecture.md",
  "docs/credentials.md",
];

test("the plan's steps are found", () => {
  assert.ok(steps.has("0.3") && steps.has("3.1") && steps.has("10.3"), [...steps].join(" "));
  assert.ok(!steps.has("3.99"));
});

test("a step reference is told apart from a version, an amount and a longer number", () => {
  assert.deepEqual(stepRefs("see 3.1, 3.4 and (10.2)."), ["3.1", "3.4", "10.2"]);
  assert.deepEqual(stepRefs("Claude Code 2.1.332 cost $0.05 and v0.1 at 12:30:00.000Z, 1.25x"), []);
  assert.deepEqual(stepRefs("steps 1.8.\n2.3 next"), ["1.8", "2.3"]);
});

for (const page of PAGES) {
  test(`${page} names only steps the plan has`, () => {
    const unknown = [...new Set(stepRefs(read(page)))].filter((ref) => !steps.has(ref));
    assert.deepEqual(unknown, [], `${page} names steps that aren't in the plan`);
  });
}

test("every threat names at least one step that addresses it", () => {
  const model = read("docs/threat-model.md");
  const section = model.split("## Threats")[1]?.split("\n## ")[0] ?? "";
  const rows = section
    .split("\n")
    .filter((line) => line.startsWith("| ") && line !== "| Threat | Addressed by |");
  // A count of this test's own, so a row that goes missing is noticed. Change it
  // when a threat is added or removed on purpose.
  assert.equal(rows.length, 37, "the number of threat rows changed");
  for (const row of rows) {
    const cells = row.split("|").map((c) => c.trim());
    const [threat, addressedBy] = [cells[1] ?? "", cells[2] ?? ""];
    assert.ok(threat.length > 0, row);
    // The gate hook (3.1) alone never counts: a script gets past it. See the page's
    // "Which defence carries the weight".
    assert.ok(
      stepRefs(addressedBy).some((ref) => steps.has(ref) && ref !== "3.1"),
      `no plan step other than the hook addresses: ${threat}`,
    );
  }
});
