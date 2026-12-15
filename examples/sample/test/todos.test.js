import { test } from "node:test";
import assert from "node:assert/strict";
import { createTodoList, MAX_TITLE_LENGTH, TodoError } from "../src/todos.js";

test("a new item gets the next ID, a trimmed title and isn't done", () => {
  const todos = createTodoList();
  assert.deepEqual(todos.add("  buy rope "), { id: 1, title: "buy rope", done: false });
  assert.deepEqual(todos.add("mend sail"), { id: 2, title: "mend sail", done: false });
});

test("a title that is empty, too long or not text is refused", () => {
  const todos = createTodoList();
  assert.throws(() => todos.add("   "), TodoError);
  assert.throws(() => todos.add(42), TodoError);
  assert.throws(() => todos.add("x".repeat(MAX_TITLE_LENGTH + 1)), TodoError);
  assert.equal(todos.add("x".repeat(MAX_TITLE_LENGTH)).title.length, MAX_TITLE_LENGTH);
  assert.deepEqual(todos.all(), [{ id: 1, title: "x".repeat(MAX_TITLE_LENGTH), done: false }]);
});

test("completing an item marks that item only", () => {
  const todos = createTodoList();
  todos.add("one");
  todos.add("two");
  assert.deepEqual(todos.complete(2), { id: 2, title: "two", done: true });
  assert.deepEqual(todos.all().map((i) => i.done), [false, true]);
  assert.equal(todos.complete(3), undefined);
});

test("a caller can't change the list through what it was given", () => {
  const todos = createTodoList();
  const item = todos.add("one");
  item.title = "changed";
  todos.all()[0].done = true;
  assert.deepEqual(todos.all(), [{ id: 1, title: "one", done: false }]);
});
