import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSchema, escapeControls, MAX_DEPTH, show } from "./schema.ts";

test("a schema with a keyword Ajv doesn't know is refused when compiled", () => {
  assert.throws(() => compileSchema({ type: "object", requried: ["a"] }), /unknown keyword: "requried"/);
});

test("a schema with a keyword that can't apply to its type is refused when compiled", () => {
  assert.throws(() => compileSchema({ properties: { a: { type: "string" } } }), /missing type "object"/);
});

test("errors name the field by its path, with array positions", () => {
  const check = compileSchema({
    type: "object",
    required: ["list"],
    additionalProperties: false,
    properties: {
      list: {
        type: "array",
        items: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: { id: { type: "integer" }, "a/b": { const: 1 } },
        },
      },
    },
  });
  assert.deepEqual(check({ list: [{ id: 1 }] }), []);
  assert.deepEqual(check({}), ["list: required"]);
  assert.deepEqual(check([]), ["must be object"]);
  assert.deepEqual(check({ list: [{ id: 1 }, { id: "x", extra: 1 }, {}], other: 1 }), [
    "other: unknown field",
    "list[1].extra: unknown field",
    "list[1].id: must be integer",
    "list[2].id: required",
  ]);
  assert.deepEqual(check({ list: [{ id: 1, "a/b": 2 }] }), ["list[0].a/b: must be 1"]);
});

test("a key made of digits is printed as a key, not as an array position", () => {
  const check = compileSchema({
    type: "object",
    additionalProperties: false,
    properties: {
      group: { type: "object", additionalProperties: false, required: ["7"], properties: { "7": { type: "string" } } },
      list: { type: "array", items: { type: "object", additionalProperties: false } },
    },
  });
  assert.deepEqual(check({ 123: "x" }), ["123: unknown field"]);
  assert.deepEqual(check({ group: { 7: 1, 5: "x" } }), ["group.5: unknown field", "group.7: must be string"]);
  assert.deepEqual(check({ group: {} }), ["group.7: required"]);
  assert.deepEqual(check({ list: [{}, { 0: 1 }] }), ["list[1].0: unknown field"]);
});

test("a field required because another is present is named like any required field", () => {
  const check = compileSchema({
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" }, in: { type: "object", dependentRequired: { a: ["b"] } } },
    dependentRequired: { a: ["b"] },
  });
  assert.deepEqual(check({ a: 1 }), ["b: required with a"]);
  assert.deepEqual(check({ in: { a: 1 } }), ["in.b: required with a"]);
  assert.deepEqual(check({ a: 1, b: 2 }), []);
});

test("a value that isn't JSON is refused before the schema sees it", () => {
  // Without the check, each of these passes as an object with no fields.
  const check = compileSchema({ type: "object", properties: { o: { type: "object", additionalProperties: false } } });
  assert.deepEqual(check({ o: {} }), []);
  assert.deepEqual(check({ o: Object.create(null) }), []);
  assert.deepEqual(check({ o: new Date(0) }), ["o: not a plain JSON value (Date)"]);
  assert.deepEqual(check({ o: new Set() }), ["o: not a plain JSON value (Set)"]);
  assert.deepEqual(check({ o: new Map() }), ["o: not a plain JSON value (Map)"]);
  assert.deepEqual(check(new Date(0)), ["not a plain JSON value (Date)"]);
  assert.deepEqual(check({ x: [1, 2n] }), ["x[1]: not a plain JSON value (bigint)"]);
  assert.deepEqual(check({ x: () => 1 }), ["x: not a plain JSON value (function)"]);
  // JSON.stringify drops a field set to undefined, so it counts as absent. In a list
  // it would become null, so there it is refused, and so is a hole.
  assert.deepEqual(check({ x: undefined }), []);
  assert.deepEqual(check({ x: [undefined] }), ["x[0]: not a plain JSON value (undefined)"]);
  assert.deepEqual(check({ x: [1, , 2] }), ["x[1]: not a plain JSON value (undefined)"]);
  assert.deepEqual(check({ x: new Array(3) }), ["x[0]: not a plain JSON value (undefined)"]);
  assert.deepEqual(check({ x: Number.NaN }), ["x: not a plain JSON value (NaN)"]);
  assert.deepEqual(check({ x: Number.POSITIVE_INFINITY }), ["x: not a plain JSON value (Infinity)"]);
  const loop: Record<string, unknown> = {};
  loop["self"] = [loop];
  assert.deepEqual(check(loop), ["self[0]: contains itself"]);
  // The same value in two places is not a loop.
  const shared = { n: 1 };
  assert.deepEqual(check({ x: shared, y: [shared, shared] }), []);
});

test("show never throws, whatever it is given", () => {
  assert.equal(show(1), "1");
  assert.equal(show("0"), '"0"');
  assert.equal(show(null), "null");
  assert.equal(show([1, "a"]), '[1,"a"]');
  assert.equal(show(2n), "2 (bigint)");
  assert.equal(show(undefined), "undefined");
  const loop: unknown[] = [];
  loop.push(loop);
  assert.equal(show(loop), "a value that can't be shown as JSON");
  assert.equal(show([1n]), "a value that can't be shown as JSON");
  assert.equal(show(Number.NaN), "NaN");
  assert.equal(show(Number.NEGATIVE_INFINITY), "-Infinity");
  // JSON.stringify escapes only C0 control characters. The rest are escaped too.
  assert.equal(show("\u009b31m\u2028x\u202e"), '"\\u009b31m\\u2028x\\u202e"');
});

test("nesting past the limit is refused, however deep it goes", () => {
  const check = compileSchema({ type: "object" });
  const nest = (depth: number): unknown => {
    let value: unknown = 1;
    for (let i = 0; i < depth; i++) value = i % 2 === 0 ? [value] : { a: value };
    return value;
  };
  assert.deepEqual(check({ a: nest(MAX_DEPTH - 1) }), []);
  assert.match(check({ a: nest(MAX_DEPTH) })[0] ?? "", /: nested more than 64 levels deep$/);
  assert.match(check({ a: nest(200_000) })[0] ?? "", /: nested more than 64 levels deep$/);
});

test("a field whose name is empty is still named", () => {
  const check = compileSchema({
    type: "object",
    additionalProperties: false,
    properties: { in: { type: "object", additionalProperties: false } },
  });
  assert.deepEqual(check({ "": 1 }), ['"": unknown field']);
  assert.deepEqual(check({ in: { "": 1 } }), ['in."": unknown field']);
});

test("a field name can't break an error onto a new line or send control codes", () => {
  const check = compileSchema({ type: "object", additionalProperties: false, properties: {} });
  // Printed raw, the newline would start a line that looks like the command's own.
  assert.deepEqual(check({ "a\nk.yaml: valid": 1 }), ['"a\\u000ak.yaml: valid": unknown field']);
  assert.deepEqual(check({ "\u001b[31mred": 1 }), ['"\\u001b[31mred": unknown field']);
  assert.deepEqual(check({ "a\u2028b\u0085c": 1 }), ['"a\\u2028b\\u0085c": unknown field']);
  // Characters that reorder or hide text are escaped too (the "Trojan Source" trick).
  assert.deepEqual(check({ "a\u202eb\u200bc\ufeff": 1 }), ['"a\\u202eb\\u200bc\\ufeff": unknown field']);
  // Ordinary names, including ones with spaces or other scripts, are printed as they are.
  assert.deepEqual(check({ "two words": 1, "名前": 2 }), ["two words: unknown field", "名前: unknown field"]);
});

test("every character that hides or reorders text is escaped, whatever its range", () => {
  // One from each kind: C0 and C1 controls, soft hyphen, Arabic letter mark,
  // Mongolian vowel separator, zero-width space and joiners, direction marks,
  // line and paragraph separators, embeddings and overrides, word joiner and
  // invisible operators, isolates, deprecated format controls, byte order mark,
  // interlinear annotations, a tag character, and a lone surrogate.
  const codePoints = [
    0x00, 0x1b, 0x7f, 0x85, 0x9b, 0xad, 0x61c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028,
    0x2029, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x2069, 0x206a, 0x206f, 0xfeff, 0xfff9, 0xfffb,
    0xe0001, 0xe0041, 0xd800, 0xdfff,
    // Invisible, though not in those categories (Unicode's default-ignorable code
    // points): combining grapheme joiner, variation selectors, Hangul fillers, and two
    // Khmer vowels.
    0x34f, 0xfe00, 0xfe0f, 0xe0100, 0xe01ef, 0x115f, 0x1160, 0x3164, 0xffa0, 0x17b4, 0x17b5,
  ];
  for (const cp of codePoints) {
    const ch = String.fromCodePoint(cp);
    const hex = cp.toString(16).padStart(4, "0");
    const expected = cp > 0xffff ? `a\\u{${hex}}b` : `a\\u${hex}b`;
    assert.equal(escapeControls(`a${ch}b`), expected, `U+${hex}`);
  }
  // Text in any script, and emoji, stay as they are.
  for (const text of ["名前", "Ελληνικά", "עברית", "café", "🙂"]) assert.equal(escapeControls(text), text);
});

test("each printed field name stands for one key", () => {
  const check = compileSchema({ type: "object", additionalProperties: false, properties: {} });
  // A key that spells out an escape, or a quote, is quoted itself, so it can't read
  // as another key's escaped form or as the empty key.
  assert.deepEqual(check({ '"a\\u000ab"': 1 }), ['"\\"a\\\\u000ab\\"": unknown field']);
  assert.deepEqual(check({ "a\nb": 1 }), ['"a\\u000ab": unknown field']);
  assert.deepEqual(check({ '""': 1 }), ['"\\"\\"": unknown field']);
  assert.deepEqual(check({ "": 1 }), ['"": unknown field']);
  // A dot or a bracket in a key would read as a path.
  assert.deepEqual(check({ "a.b": 1, "c[0]": 2 }), ['"a.b": unknown field', '"c[0]": unknown field']);
});

test("defaults are filled in only when asked for", () => {
  const schema = { type: "object", properties: { n: { type: "integer", default: 3 } } };
  const plain: Record<string, unknown> = {};
  assert.deepEqual(compileSchema(schema)(plain), []);
  assert.deepEqual(plain, {});
  const filled: Record<string, unknown> = {};
  assert.deepEqual(compileSchema(schema, { defaults: true })(filled), []);
  assert.deepEqual(filled, { n: 3 });
});
