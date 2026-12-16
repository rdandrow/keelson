# keelson-sample

A small to-do API with no dependencies. It is the sample project
[Keelson](https://github.com/rdandrow/keelson) is built and tested against, and the
project its quickstart uses.

It lives in Keelson's repository under `examples/sample/`, where Keelson's own checks
run its tests and validate its manifest. Keelson's plan publishes it as a repository
of its own (the one `keelson.yaml` names) for the quickstart, in step 1.10.

## What it is for

- **`keelson.yaml`** is a working manifest: a base image, one setup command, the
  files that command depends on, and one plugin.
- **The app** is small enough to read in a minute and real enough for an agent to add
  a feature to: there are rules (`src/todos.js`), an HTTP layer (`src/server.js`), and
  tests for both.

To-dos are kept in memory and are gone when the process stops. Keelson's plan gives
the sample a database with its test environment (Phase 2).

## Run it

You need Node 24 or later.

```sh
npm ci
npm test
npm start          # serves on PORT, 3000 by default
```

| Request | Answer |
|---|---|
| `GET /health` | `200` `{"status":"ok"}` |
| `GET /todos` | `200` and every to-do, oldest first |
| `POST /todos` with `{"title":"..."}` | `201` and the new to-do; `400` for a title that is empty, over 200 characters or not text |
| `POST /todos/<id>/done` | `200` and the completed to-do; `404` when there is none |

## License

Apache-2.0, as Keelson is.
