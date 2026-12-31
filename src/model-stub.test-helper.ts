#!/usr/bin/env node
// Stands in for the model's API, so tests and trials can run whole sessions with no real
// credential, no cost and no network (plan steps 1.4, 1.5 and 1.9). It is copied into an
// instance's keeper, where the broker sends on what the manifest's agent.model.endpoint
// names, and imports nothing of Keelson's. The last thing said to it decides what it
// answers:
//   CALL <Tool> <JSON input>   asks for that tool call, then reports its result
//   LOOP                       asks to read a file, forever
//   SLOW                       never answers
//   anything else              "HEARD" and every word that followed REMEMBER so far
// It listens on loopback at the port it is given. With a key given after the port, a
// request that carries another, or anything else that could be a credential, gets a 401.
// GET /seen answers with the headers of the last request it took.
import { createServer } from "node:http";

interface Block {
  type: string;
  text?: string;
}
interface Message {
  role: string;
  content: string | Block[];
}

const said = (m: Message) => (typeof m.content === "string" ? m.content : m.content.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : [])).join("\n"));
let calls = 0;

function reply(messages: Message[]): object | undefined {
  const users = messages.filter((m) => m.role === "user");
  const last = users.at(-1) as Message;
  const all = users.map(said).join("\n");
  const results = typeof last.content === "string" ? [] : last.content.filter((b) => b.type === "tool_result");
  const use = (name: string, input: unknown) => ({ type: "tool_use", id: `toolu_${process.pid}_${++calls}`, name, input });
  if (/^SLOW$/m.test(said(last))) return undefined;
  if (/^LOOP$/m.test(all)) return use("Read", { file_path: "/workspace/README.md" });
  if (results.length > 0) return { type: "text", text: `RESULT ${JSON.stringify(results)}` };
  const call = [...said(last).matchAll(/^CALL (\w+) (\{.*\})$/gm)].at(-1);
  if (call !== undefined) return use(call[1] as string, JSON.parse(call[2] as string));
  return { type: "text", text: `HEARD ${[...all.matchAll(/REMEMBER (\w+)/g)].map((m) => m[1]).join(" ")}` };
}

const key = process.argv[3];
let seen: object = {};

createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  if (req.method === "GET" && req.url === "/seen") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(seen));
  if (key !== undefined && (req.headers["x-api-key"] !== key || req.headers.authorization !== undefined || req.headers.cookie !== undefined)) {
    return void res.writeHead(401, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"authentication_error","message":"not the key"}}');
  }
  if (req.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(req.url ?? "")) return void res.writeHead(404).end("{}");
  const { model, messages } = JSON.parse(body) as { model: string; messages: Message[] };
  seen = req.headers;
  const block = reply(messages) as { type: string; text?: string; input?: unknown } | undefined;
  if (block === undefined) return;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const text = block.type === "text";
  send("message_start", { message: { id: `msg_${++calls}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send("content_block_start", { index: 0, content_block: text ? { type: "text", text: "" } : { ...block, input: {} } });
  send("content_block_delta", { index: 0, delta: text ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: text ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("ready"));
