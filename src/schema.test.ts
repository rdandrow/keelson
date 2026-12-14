import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSchema } from "./schema.ts";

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

test("defaults are filled in only when asked for", () => {
  const schema = { type: "object", properties: { n: { type: "integer", default: 3 } } };
  const plain: Record<string, unknown> = {};
  assert.deepEqual(compileSchema(schema)(plain), []);
  assert.deepEqual(plain, {});
  const filled: Record<string, unknown> = {};
  assert.deepEqual(compileSchema(schema, { defaults: true })(filled), []);
  assert.deepEqual(filled, { n: 3 });
});
