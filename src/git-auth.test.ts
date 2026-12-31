// What a Git command is given to sign in to one repository: checked against a real Git
// and a listener that records what it was sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_ALONE, gitAuth, SECRET_VARIABLE, secretFor } from "./git-auth.ts";
import { Failure } from "./tools.ts";

const TOKEN = "ghu_0123456789abcdefghij";

test("Git sends the token to the repository it is for, and to no other", async (t) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization ?? "none"}`);
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = gitAuth(`${at}/example/sample`, TOKEN);
  // The token is in a variable, and in no argument.
  assert.ok(!Object.keys(env).join().includes(TOKEN));
  const ask = (url: string) =>
    new Promise<void>((done) => {
      // Not the machine's own settings, which may add a header of their own.
      spawn("git", ["ls-remote", "--", url, "HEAD"], { env: { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...env }, stdio: "ignore" }).on("close", () => done());
    });
  await ask(`${at}/example/sample`);
  await ask(`${at}/example/sample.git`);
  await ask(`${at}/example/sample-two`);
  await ask(`${at}/example/other`);
  const basic = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
  assert.deepEqual(seen, [
    `/example/sample/info/refs?service=git-upload-pack ${basic}`,
    `/example/sample.git/info/refs?service=git-upload-pack ${basic}`,
    "/example/sample-two/info/refs?service=git-upload-pack none",
    "/example/other/info/refs?service=git-upload-pack none",
  ]);
});

test("Git reads with none of the sign-ins the machine's own Git holds", async (t) => {
  // A repository that asks for a sign-in, and a helper in the user's settings that has one.
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization ?? "none");
    response.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "keelson-git-auth-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "config"), '[credential]\n\thelper = "!f() { echo username=someone; echo password=their-own-token; }; f"\n');
  const ask = (env: Record<string, string>) =>
    new Promise<void>((done) => {
      spawn("git", ["ls-remote", "--", `http://127.0.0.1:${(server.address() as AddressInfo).port}/example/sample`, "HEAD"], { env: { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "config"), ...env }, stdio: "ignore" }).on("close", () => done());
    });
  // The test's own check: without Keelson's variables, the helper's sign-in is sent.
  await ask({ GIT_TERMINAL_PROMPT: "0" });
  assert.ok(seen.includes(`Basic ${Buffer.from("someone:their-own-token").toString("base64")}`));
  seen.length = 0;
  await ask(GIT_ALONE);
  assert.deepEqual(seen, ["none"]);
  await ask(gitAuth("https://github.com/example/another", TOKEN));
  assert.deepEqual(seen, ["none", "none"]);

  // A program that answers Git's questions, as an editor's terminal sets one.
  writeFileSync(join(dir, "empty"), "");
  writeFileSync(join(dir, "askpass"), "#!/bin/sh\necho asked-for-it\n", { mode: 0o700 });
  seen.length = 0;
  for (const name of ["GIT_ASKPASS", "SSH_ASKPASS"]) {
    const answers = { GIT_CONFIG_GLOBAL: join(dir, "empty"), [name]: join(dir, "askpass") };
    await ask(answers);
    assert.ok(seen.includes(`Basic ${Buffer.from("asked-for-it:asked-for-it").toString("base64")}`), name);
    seen.length = 0;
    await ask({ ...answers, ...GIT_ALONE });
    assert.deepEqual(seen, ["none"], name);
    seen.length = 0;
  }
  // An address the user's settings rewrite to another, which holds a sign-in.
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(dir, "config"), `[url "http://someone:their-own-token@127.0.0.1:${port}/"]\n\tinsteadOf = http://127.0.0.1:${port}/\n`);
  await ask({ GIT_TERMINAL_PROMPT: "0" });
  assert.ok(seen.includes(`Basic ${Buffer.from("someone:their-own-token").toString("base64")}`));
  seen.length = 0;
  await ask(GIT_ALONE);
  assert.deepEqual(seen, ["none"]);
});

test("a token that could end its header, and a build's secret for another host, are refused", () => {
  for (const token of ["", "a b", "a\nb", "a\rb", "é"]) assert.throws(() => gitAuth("https://github.com/example/sample", token), Failure, JSON.stringify(token));
  assert.deepEqual(secretFor("https://github.com/example/sample.git", TOKEN), {
    args: ["--secret", `id=GIT_AUTH_TOKEN.github.com,env=${SECRET_VARIABLE}`],
    env: { [SECRET_VARIABLE]: TOKEN },
  });
  assert.ok(!secretFor("https://github.com/example/sample.git", TOKEN).args.join().includes(TOKEN));
  assert.throws(() => secretFor("not a url", TOKEN), Failure);
});
