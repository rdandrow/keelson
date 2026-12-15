# keelson-sample

A small to-do API on Node's standard library, with no dependencies. `README.md` lists
the routes.

- `src/todos.js`: the rules. No HTTP here.
- `src/server.js`: routes, status codes and JSON. No rules here.
- `test/`: one test file per source file, run with `npm test` (`node --test`).
- `keelson.yaml`: the project's facts for Keelson. A change to it takes effect only
  once it is merged to `main`.

Write the test first, keep the two layers apart, and add no dependency without a
reason in the PR.
