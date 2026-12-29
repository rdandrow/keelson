---
name: contract-change
description: Add, change or remove a field or type in one of Keelson's published formats (the manifest keelson.yaml, the lock file keelson.lock, the event log line, and from plan step 3.1 the policy file), or add a new format. Use before editing anything in schemas/, docs/manifest.md, docs/lock.md or docs/event-log.md, and when a plan step says a field's shape is settled by that step.
---

A format here is a contract with every project that adopts Keelson, so one change
touches several files that must agree. Tests fail when most of them don't, but only
if the change is made in the order below.

## 1. Decide whether the version changes

Read the format's **Versions** section (`docs/manifest.md`, `docs/lock.md`,
`docs/event-log.md`).

- Version 0 of the manifest may change in place until Keelson's first release (plan
  step 9.2). In version 0 of the event log, the common fields and the types something
  writes are fixed since step 1.6. `gate`, `approval` and `model_choice` may change in
  place until the step that first writes them.
- After that, a change that makes a valid file invalid, or changes what a field means,
  gets a new schema file (`schemas/<name>.v<n>.schema.json`) and a new version number.
  The old file stays, and Keelson keeps reading it or converts it (step 9.3).
- A default is part of the contract. Changing one changes every project that left the
  field out. Ask the owner.

## 2. Change these together, in one commit

1. **The test**, first. Add the case to `src/manifest.test.ts`, `src/lock.test.ts` or
   `src/event-log.test.ts` and watch it fail. The lock file's tests keep their own
   list of every field and a case for each pattern: add to both. A lock file field
   is also written by `src/build.ts` and ordered by `serializeLock`.
2. **The schema** in `schemas/`. Every object says `"type": "object"` and closes
   itself (`additionalProperties: false`, or the event schema's
   `unevaluatedProperties: false`). A patterned string gets a `description` that says
   what's expected in plain words: the error message prints it.
3. **The TypeScript type** (`Manifest` in `src/manifest.ts`, `Lock` in `src/lock.ts`,
   `KeelsonEvent` in `src/event-log.ts`). Nothing checks it against the schema, so read the two side by
   side.
4. **The doc's table row**: required, default, the plan steps that read it.
5. **The doc's example**, which must show every manifest field and one line of every
   event type.
6. **A rule the schema can't express** (one field compared with another, a real date)
   goes in the validator function after the schema check, with its own test.

If the field carries a project fact that core needs, this is also where `CLAUDE.md`
rule 1 is met: the field exists and is documented before core reads it.

For an event that Keelson starts to write: its text goes through `EventWriter`, which
redacts it, and nothing else may append to a log. Say in `docs/event-log.md` whose word it
is: Keelson's, or the instance's. A reason in it is Keelson's own words, never the agent's
output. Then read the line back from a real instance's log (`instance-trial`).

## 3. Refuse what a schema validator lets through

Ajv checks the shape of plain JSON. Each of these got past it in the first version
(found by review, each now has a test). When adding a format or a parser, try them:

- **Values that aren't JSON.** A `Date`, `Set` or `Map` passes `type: object` with no
  fields. `compileSchema` refuses them, and values that contain themselves, before
  Ajv runs. Keep new formats going through `compileSchema`.
- **Field names every object inherits** (`constructor`, `toString`, `__proto__`).
  `additionalProperties: false` refuses them. `unevaluatedProperties: false` doesn't:
  `validateEvent` refuses them itself. A new schema built on `unevaluatedProperties`
  needs the same.
- **A parser that reads the text another way.** A `%YAML 1.1` directive switches the
  YAML parser's rules; `JSON.parse` keeps the last of two equal keys. Refuse both.
- **A parser call that throws after parsing reported nothing.** `doc.toJS()` throws
  on an alias with no anchor. Wrap it, and return an error line.
- **An error message that throws.** `JSON.stringify` throws on a `BigInt` and on a
  value that contains itself. Use `show()` from `src/schema.ts`.
- **Nesting deep enough to overflow the stack.** A function that walks a parsed value
  by calling itself crashes on a line nested a few thousand deep. `compileSchema`
  refuses past `MAX_DEPTH`; anything that walks a value before that uses its own stack.
- **A parser that warns through `process.emitWarning`.** The YAML parser reports a
  list used as a key that way, not in `doc.warnings`. Refuse the input before the
  call that warns. A scalar key counts too when a tag resolves it to an object:
  `!!binary cnVudGltZQ==` is bytes that become the key `runtime` (found by an audit
  of PR #6). Check the key's resolved value, not only that it's a scalar.
- **Text from the file in an error message.** A field's name, a value, a parser's
  message that repeats a tag's name: printed raw, a line break forges a line and an
  escape sequence drives the terminal. Messages go through `escapeControls()` in
  `src/schema.ts` (or `show()`, which uses it) where they are built; raw text from
  outside (a path, a parser's or the system's message) goes through `escapeText()`,
  which also doubles backslashes, so it can't spell out an escape. Escape it once:
  `escapeText` twice doubles the backslashes twice.
- **A pattern that checks layout only.** Digits in the right places aren't a date, and
  a dotted name can be an IP address.

Three Ajv settings matter, all set in `compileSchema`:

- `strict: true`: by default Ajv only logs a keyword that can't apply to the declared
  type, and the schema silently checks less than it says.
- `strictRequired: false`: otherwise a conditional can't require a field declared in
  its parent, which is how the event schema says "required with".
- When a type's `then` branch fails, `unevaluatedProperties` reports every field of
  that type as unknown. `validateEvent` drops those; a real unknown field is kept.

## 4. Check it

- `scripts/check.sh`. The tests that tie doc to schema: the doc's example validates,
  every schema field has a table row and every row a schema field (in the manifest's
  table, and in each event type's table and the common fields'), the stated defaults
  are the schema's, every event type has a section and an example line. Nothing ties
  the "Required" column to the schema: read it.
- Each length and range limit (`minLength`, `maxLength`, `minimum`,
  `exclusiveMinimum`, `maximum`) is listed in a test of its own format's, which
  checks each at its edge. Adding, changing or removing one fails that test until the
  list says so: update the list in the same commit. A limit the walk can't reach
  (under `$ref`, `allOf`, `if` or `then`), or of another kind (`maxItems`,
  `exclusiveMaximum`, ...), makes `src/schema-edges.test-helper.ts` throw: teach the
  helper that case rather than leave the limit unchecked. A pattern needs its own case in
  "each pattern in the schema holds at its edge" (manifest) or the wrong-shape cases.
- Break the new rule (remove it from the schema, or from the validator) and watch its
  test fail. Give each mutant a time limit.
- `git grep -n '<field>'` across the repo: the plan, the threat model and the README
  name fields too.
- `npm run -s keelson -- validate <file>` on a manifest that uses the field, and on
  one that gets it wrong. Read the error as a user would.
