import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secretStore, type SecretStore } from "./secret-store.ts";
import { Failure, type ExecOptions, type ExecResult, type Tools } from "./tools.ts";

const SECRET = 'ghr_SECRET {"with": "quotes\'", and a\nline}';
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message) && !e.message.includes("SECRET");

interface Call {
  command: string;
  args: readonly string[];
  input: string | undefined;
}

// Stands in for the commands a store runs, and remembers what each was started with.
function fake(answer: (call: Call) => Partial<ExecResult> | undefined = () => undefined) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const tools: Tools = {
    async exec(command: string, args: readonly string[], options: ExecOptions = {}) {
      const call = { command, args, input: options.input };
      calls.push(call);
      return { code: 0, stdout: "", stderr: "", ...answer(call) };
    },
    fetchText: async () => "",
    log: (line) => void logs.push(line),
  };
  return { tools, calls, logs };
}

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "keelson-secrets-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "sign-ins");
}

// A keychain that keeps what the commands store, as macOS's `security` and
// libsecret's `secret-tool` do.
function keychain(kind: "security" | "secret-tool") {
  const held = new Map<string, string>();
  const f = fake(({ command, args, input }) => {
    if (command !== kind) return { code: 127 };
    if (kind === "security") {
      if (args[0] === "-i") {
        const m = /^add-generic-password -U -a (\S+) -s dev\.keelson\.sign-in -w (\S+)\n$/.exec(input ?? "");
        if (m === null) return { code: 1, stderr: "not a command" };
        held.set(m[1] as string, m[2] as string);
        return {};
      }
      const name = args[args.indexOf("-a") + 1] as string;
      if (!held.has(name)) return { code: 44, stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." };
      if (args[0] === "delete-generic-password") held.delete(name);
      if (args[0] === "delete-generic-password") return {};
      return { stdout: `${held.get(name)}\n` };
    }
    const name = args.at(-1) as string;
    if (args[0] === "store") held.set(name, input ?? "");
    if (args[0] === "clear") held.delete(name);
    if (args[0] !== "lookup") return {};
    return held.has(name) ? { stdout: held.get(name) as string } : { code: 1 };
  });
  return { ...f, held };
}

async function roundTrip(store: SecretStore) {
  assert.equal(await store.get("sample-1a2b3c4d"), undefined);
  await store.set("sample-1a2b3c4d", SECRET);
  await store.set("other-00000000", "another");
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  await store.set("sample-1a2b3c4d", `${SECRET} renewed`);
  assert.equal(await store.get("sample-1a2b3c4d"), `${SECRET} renewed`);
  await store.delete("sample-1a2b3c4d");
  assert.equal(await store.get("sample-1a2b3c4d"), undefined);
  // Deleting what isn't there is done.
  await store.delete("sample-1a2b3c4d");
  assert.equal(await store.get("other-00000000"), "another");
}

test("on macOS a secret goes to the keychain on a command's input, never in its arguments", async (t) => {
  const k = keychain("security");
  const store = await secretStore({ platform: "darwin", tools: k.tools, directory: directory(t) });
  assert.equal(store.kind, "keychain");
  await roundTrip(store);
  assert.ok(k.calls.length > 5);
  for (const call of k.calls) {
    assert.equal(call.command, "security");
    assert.ok(!call.args.join(" ").includes("SECRET") && !call.args.includes("-w") === (call.args[0] === "-i" || call.args[0] === "delete-generic-password"), call.args.join(" "));
    // What is typed to `security -i` is one line of plain characters, whatever the secret holds.
    if (call.input !== undefined) assert.match(call.input, /^add-generic-password -U -a [a-z0-9-]+ -s dev\.keelson\.sign-in -w [A-Za-z0-9+\/=]+\n$/);
  }
});

test("on Linux a secret goes to the keyring when one answers", async (t) => {
  const k = keychain("secret-tool");
  const store = await secretStore({ platform: "linux", tools: k.tools, directory: directory(t) });
  assert.equal(store.kind, "keyring");
  await roundTrip(store);
  for (const call of k.calls) assert.ok(!call.args.join(" ").includes("SECRET"), call.args.join(" "));
  assert.deepEqual(k.calls[0]?.args, ["lookup", "service", "dev.keelson.sign-in", "account", "keelson-probe"]);
  assert.deepEqual(k.logs, []);
});

test("with no keyring to ask, a file only the owner can read is used, and up says so", async (t) => {
  const dir = directory(t);
  const cases: [string, Tools][] = [
    // Not installed, no keyring service to talk to, and one that is locked.
    ["not installed", { ...fake().tools, exec: async () => { throw new Error("spawn secret-tool ENOENT"); } }],
    ["no service", fake(() => ({ code: 1, stderr: "secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY" })).tools],
    ["locked", fake(() => ({ code: 1, stderr: "secret-tool: Cannot create an item in a locked collection" })).tools],
  ];
  for (const [what, tools] of cases) {
    const logs: string[] = [];
    const store = await secretStore({ platform: "linux", tools: { ...tools, log: (line) => void logs.push(line) }, directory: dir });
    assert.equal(store.kind, "file", what);
    assert.deepEqual(logs, [`no keyring answers on this machine, so sign-ins are kept in files only you can read, in ${dir}`], what);
  }
  const store = await secretStore({ platform: "freebsd", tools: fake().tools, directory: dir });
  assert.equal(store.kind, "file");
  await roundTrip(store);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  await store.set("sample-1a2b3c4d", SECRET);
  assert.deepEqual(readdirSync(dir).sort(), ["other-00000000", "sample-1a2b3c4d"]);
  assert.equal(statSync(join(dir, "sample-1a2b3c4d")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dir, "sample-1a2b3c4d"), "utf8"), SECRET);
});

test("a file someone else could read or write isn't trusted, and what it holds isn't shown", async (t) => {
  const dir = directory(t);
  const store = await secretStore({ platform: "freebsd", tools: fake().tools, directory: dir });
  await store.set("sample-1a2b3c4d", SECRET);
  for (const mode of [0o640, 0o604, 0o620, 0o602]) {
    chmodSync(join(dir, "sample-1a2b3c4d"), mode);
    await assert.rejects(store.get("sample-1a2b3c4d"), failure(/sample-1a2b3c4d can be read or changed by others on this machine/), mode.toString(8));
  }
  chmodSync(join(dir, "sample-1a2b3c4d"), 0o600);
  chmodSync(dir, 0o755);
  await assert.rejects(store.set("other-00000000", SECRET), failure(/can be read or changed by others/));
  await assert.rejects(store.get("sample-1a2b3c4d"), failure(/can be read or changed by others/));
  chmodSync(dir, 0o700);
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  // A write that fails part way leaves the old one whole, and nothing beside it.
  writeFileSync(join(dir, "sample-1a2b3c4d"), "old", { mode: 0o600 });
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(store.set("sample-1a2b3c4d", SECRET), failure(/can't keep the sign-in of sample-1a2b3c4d/));
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(await store.get("sample-1a2b3c4d"), "old");
  assert.deepEqual(readdirSync(dir), ["sample-1a2b3c4d"]);
  // So does one that fails at its last step, here because a directory has the name.
  mkdirSync(join(dir, "taken-00000000"));
  await assert.rejects(store.set("taken-00000000", SECRET), failure(/can't keep the sign-in of taken-00000000/));
  assert.deepEqual(readdirSync(dir).sort(), ["sample-1a2b3c4d", "taken-00000000"]);
  // What an earlier command left beside it, open to others, isn't written into.
  writeFileSync(join(dir, `fresh-00000000.${process.pid}.next`), "", { mode: 0o666 });
  chmodSync(join(dir, `fresh-00000000.${process.pid}.next`), 0o666);
  await store.set("fresh-00000000", SECRET);
  assert.equal(statSync(join(dir, "fresh-00000000")).mode & 0o777, 0o600);
});

test("a name that isn't an instance's is refused before any command or file", async (t) => {
  for (const platform of ["darwin", "linux", "freebsd"] as const) {
    const k = keychain(platform === "darwin" ? "security" : "secret-tool");
    const store = await secretStore({ platform, tools: k.tools, directory: directory(t) });
    const before = k.calls.length;
    for (const name of ["", "../x", "a b", "a\nadd-generic-password", "-a", "A", "a".repeat(100), "x/y", "."]) {
      for (const act of [() => store.get(name), () => store.set(name, "v"), () => store.delete(name)]) await assert.rejects(act(), failure(/isn't an instance's name/), name);
    }
    assert.equal(k.calls.length, before);
  }
});

test("a value longer than the keychain's command takes is refused, not cut short", async (t) => {
  for (const platform of ["darwin", "linux", "freebsd"] as const) {
    const k = keychain(platform === "darwin" ? "security" : "secret-tool");
    const store = await secretStore({ platform, tools: k.tools, directory: directory(t) });
    await store.set("sample-1a2b3c4d", "x".repeat(2000));
    assert.equal((await store.get("sample-1a2b3c4d"))?.length, 2000);
    const before = k.calls.length;
    await assert.rejects(store.set("sample-1a2b3c4d", "x".repeat(2001)), failure(/^the sign-in of sample-1a2b3c4d is longer than can be kept$/), platform);
    assert.equal(k.calls.length, before);
    assert.equal((await store.get("sample-1a2b3c4d"))?.length, 2000);
  }
});

test("a keychain that fails says so without the secret, and a missing one isn't a failure", async (t) => {
  const broken = fake(({ args }) => (args[0] === "find-generic-password" ? { code: 36, stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed. SECRET" } : { code: 1, stderr: "SECRET in an error" }));
  const store = await secretStore({ platform: "darwin", tools: broken.tools, directory: directory(t) });
  await assert.rejects(store.get("sample-1a2b3c4d"), failure(/^can't read the sign-in of sample-1a2b3c4d from the keychain \(security exited with 36\)$/));
  await assert.rejects(store.delete("sample-1a2b3c4d"), failure(/^can't delete the sign-in of sample-1a2b3c4d from the keychain \(security exited with 1\)$/));
});

test("a keychain that doesn't take a sign-in leaves it to a file, and a sign-in is found and deleted wherever it is", async (t) => {
  // A Mac reached over SSH: the keychain is there, and locked for the session.
  let locked = true;
  const k = keychain("security");
  const plain = k.tools.exec;
  k.tools.exec = async (command, args, options) => (locked ? { code: 36, stdout: "", stderr: "User interaction is not allowed. SECRET" } : plain(command, args, options));
  const dir = directory(t);
  const store = await secretStore({ platform: "darwin", tools: k.tools, directory: dir });
  await store.set("sample-1a2b3c4d", SECRET);
  assert.deepEqual(k.logs, [`the keychain didn't take the sign-in of sample-1a2b3c4d (security exited with 36), so it is kept in a file only you can read, in ${dir}`]);
  assert.equal(readFileSync(join(dir, "sample-1a2b3c4d"), "utf8"), SECRET);
  // It is read back while the keychain still refuses, and at the desk, where it answers.
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  // And removed there too: the keychain's refusal to delete what it never took stops nothing.
  await store.delete("sample-1a2b3c4d");
  assert.deepEqual(readdirSync(dir), []);
  assert.match(k.logs.at(-1) ?? "", /^the keychain wasn't asked to delete the sign-in of sample-1a2b3c4d \(security exited with 36\): it was kept in a file, which is deleted$/);
  // A file that others could reach isn't read, and is deleted all the same.
  await store.set("sample-1a2b3c4d", SECRET);
  chmodSync(dir, 0o755);
  await store.delete("sample-1a2b3c4d");
  assert.deepEqual(readdirSync(dir), []);
  chmodSync(dir, 0o700);
  // With nothing in a file, the keychain may hold one it won't delete, and that is said.
  await assert.rejects(store.delete("sample-1a2b3c4d"), failure(/^can't delete the sign-in of sample-1a2b3c4d from the keychain/));
  await store.set("sample-1a2b3c4d", SECRET);
  locked = false;
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  // A file is there only when the keychain refused a later sign-in than its own, so the file's is the one.
  k.held.set("sample-1a2b3c4d", Buffer.from("an older one").toString("base64"));
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  // Kept again where the keychain answers, it is in the keychain alone.
  await store.set("sample-1a2b3c4d", "renewed");
  assert.deepEqual([k.held.size, readdirSync(dir)], [1, []]);
  assert.equal(await store.get("sample-1a2b3c4d"), "renewed");
  // Deleting takes it from both: a file left behind would hold a token good for months.
  locked = true;
  await store.set("sample-1a2b3c4d", SECRET);
  locked = false;
  await store.delete("sample-1a2b3c4d");
  assert.deepEqual([k.held.size, readdirSync(dir)], [0, []]);
  assert.equal(await store.get("sample-1a2b3c4d"), undefined);
});

test("on Linux a file left by a session with no keyring is found and deleted from one that has it", async (t) => {
  const dir = directory(t);
  const none = await secretStore({ platform: "linux", tools: fake(() => ({ code: 127 })).tools, directory: dir });
  await none.set("sample-1a2b3c4d", SECRET);
  const k = keychain("secret-tool");
  const store = await secretStore({ platform: "linux", tools: k.tools, directory: dir });
  assert.equal(store.kind, "keyring");
  assert.equal(await store.get("sample-1a2b3c4d"), SECRET);
  await store.delete("sample-1a2b3c4d");
  assert.deepEqual(readdirSync(dir), []);
});
