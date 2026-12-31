import { test } from "node:test";
import assert from "node:assert/strict";
import { createTools } from "./cli.ts";
import { readModelKey } from "./model-key.ts";
import { Failure } from "./tools.ts";

const tools = createTools({ write() {} });
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message) && !e.message.includes("SECRET");

test("the model key comes from the command the owner names, before the variable", async () => {
  assert.deepEqual(await readModelKey({ KEELSON_MODEL_KEY_COMMAND: "printf '%s\\n' sk-SECRET-from-command", ANTHROPIC_API_KEY: "sk-SECRET-from-variable" }, tools), { value: "sk-SECRET-from-command" });
  assert.deepEqual(await readModelKey({ ANTHROPIC_API_KEY: " sk-SECRET-from-variable\n" }, tools), { value: "sk-SECRET-from-variable" });
  // The command is the owner's own shell line.
  assert.deepEqual(await readModelKey({ KEELSON_MODEL_KEY_COMMAND: "echo sk-SECRET | tr a-z A-Z" }, tools), { value: "SK-SECRET" });
});

test("with neither named there is no key, and an empty one is the same", async () => {
  for (const env of [{}, { ANTHROPIC_API_KEY: "" }, { ANTHROPIC_API_KEY: "  " }, { KEELSON_MODEL_KEY_COMMAND: " " }]) assert.equal(await readModelKey(env, tools), undefined);
});

test("a command that fails or prints no key stops, and a variable isn't used in its place", async () => {
  const other = { ANTHROPIC_API_KEY: "sk-SECRET-from-variable" };
  await assert.rejects(readModelKey({ ...other, KEELSON_MODEL_KEY_COMMAND: "echo sk-SECRET; exit 3" }, tools), failure(/^KEELSON_MODEL_KEY_COMMAND failed \(exit 3\)/));
  await assert.rejects(readModelKey({ ...other, KEELSON_MODEL_KEY_COMMAND: "true" }, tools), failure(/printed nothing/));
  await assert.rejects(readModelKey({ ...other, KEELSON_MODEL_KEY_COMMAND: "/nonexistent/keelson-no-such-command" }, tools), failure(/failed \(exit 127\)/));
});

test("something that can't go into a header isn't taken for a key, and isn't repeated", async () => {
  for (const text of ["sk-SECRET with spaces", "sk-SECRET\\nsecond-line", "short", "sk-SECRET-\\033[31m"]) {
    await assert.rejects(readModelKey({ KEELSON_MODEL_KEY_COMMAND: `printf '${text}'` }, tools), failure(/^what KEELSON_MODEL_KEY_COMMAND gave isn't a model key/), text);
  }
  await assert.rejects(readModelKey({ ANTHROPIC_API_KEY: "sk-SECRET é" }, tools), failure(/^what ANTHROPIC_API_KEY gave isn't a model key/));
  await assert.rejects(readModelKey({ ANTHROPIC_API_KEY: "x".repeat(513) }, tools), failure(/isn't a model key/));
});
