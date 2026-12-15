// The to-do list's rules, with no HTTP in them. Items live in memory, so they are
// gone when the process stops; Keelson's plan adds a database in Phase 2.

export const MAX_TITLE_LENGTH = 200;

export class TodoError extends Error {}

export function createTodoList() {
  const items = [];
  let nextId = 1;

  return {
    // Adds an item and returns it. The title is trimmed, and must have something
    // left in it.
    add(title) {
      if (typeof title !== "string") throw new TodoError("title must be text");
      const trimmed = title.trim();
      if (trimmed === "") throw new TodoError("title must not be empty");
      if (trimmed.length > MAX_TITLE_LENGTH) {
        throw new TodoError(`title must be at most ${MAX_TITLE_LENGTH} characters`);
      }
      const item = { id: nextId++, title: trimmed, done: false };
      items.push(item);
      return { ...item };
    },

    // Marks an item done and returns it, or returns undefined when there is none
    // with that ID.
    complete(id) {
      const item = items.find((i) => i.id === id);
      if (!item) return undefined;
      item.done = true;
      return { ...item };
    },

    // Every item, oldest first. The caller gets copies.
    all() {
      return items.map((i) => ({ ...i }));
    },
  };
}
