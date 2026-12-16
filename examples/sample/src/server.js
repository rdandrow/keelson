// The HTTP layer: routes, status codes and JSON. The rules are in todos.js.
import { createServer } from "node:http";
import { createTodoList, TodoError } from "./todos.js";

const MAX_BODY_BYTES = 10_000;

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

// Reads a request's JSON body. Rejects with a TodoError when it is too large or
// isn't JSON.
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new TodoError("request body is too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new TodoError("request body must be JSON");
  }
}

// Returns a server that isn't listening yet, with a to-do list of its own.
export function createApp(todos = createTodoList()) {
  return createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      const done = /^\/todos\/([1-9][0-9]{0,8})\/done$/.exec(pathname);

      if (req.method === "GET" && pathname === "/health") {
        return send(res, 200, { status: "ok" });
      }
      if (req.method === "GET" && pathname === "/todos") {
        return send(res, 200, todos.all());
      }
      if (req.method === "POST" && pathname === "/todos") {
        const body = await readJson(req);
        return send(res, 201, todos.add(body?.title));
      }
      if (req.method === "POST" && done) {
        const item = todos.complete(Number(done[1]));
        return item ? send(res, 200, item) : send(res, 404, { error: "no such to-do" });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof TodoError) return send(res, 400, { error: e.message });
      return send(res, 500, { error: "internal error" });
    }
  });
}
