import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialForms, LONGEST_STRING, Redactor } from "./redact.ts";

function redact(text: string, ...credentials: string[]) {
  const r = new Redactor(credentials);
  return [r.text(text), r.count] as const;
}
// Written in pieces, so that no scanner of this repository takes them for real ones.
const made = (prefix: string, length = 24) => prefix + "a1B2c3D4".repeat(8).slice(0, length);

test("a credential the broker holds is replaced in every form it is likely to appear in", () => {
  const secret = "p@ss/w0rd+with\"odd?chars";
  assert.deepEqual(redact(`x${secret}y${secret}`, secret), ["x[REDACTED:credential]y[REDACTED:credential]", 2]);
  assert.deepEqual(redact(`q=${encodeURIComponent(secret)}&b`, secret), ["q=[REDACTED:credential]&b", 1]);
  assert.deepEqual(redact(JSON.stringify([secret]), secret), ['["[REDACTED:credential]"]', 1]);
  // In base64, wherever it starts in the text that was encoded.
  for (const before of ["", "a", "ab", "user:", "x-access-token:"]) {
    for (const encoding of ["base64", "base64url"] as const) {
      const [text, count] = redact(Buffer.from(`${before}${secret} after`).toString(encoding), secret);
      assert.equal(count, 1, `${before} ${encoding}`);
      const left = Buffer.from(text.replace("[REDACTED:credential]", ""), encoding).toString("latin1");
      assert.ok(!left.includes("w0rd"), left);
    }
  }
  assert.deepEqual(redact("nothing here", secret), ["nothing here", 0]);
  // One that holds another is replaced whole.
  assert.deepEqual(redact("abcdefgh-more", "abcdefgh", "abcdefgh-more"), ["[REDACTED:credential]", 1]);
  assert.deepEqual(credentialForms(""), []);
});

test("the start of a credential that Claude Code's own cut left behind is replaced", () => {
  const secret = "plain-looking-value-without-a-prefix";
  assert.deepEqual(redact(`see ${secret.slice(0, 9)}…[3000 chars]`, secret), ["see [REDACTED:credential]…[3000 chars]", 1]);
  assert.deepEqual(redact(`see ${secret.slice(0, 5)}…[3000 chars]`, secret)[1], 0);
  assert.deepEqual(redact(`see ${secret.slice(0, 9)}`, secret)[1], 0);
});

test("a key or token in a provider's format is replaced, and what looks like one isn't", () => {
  for (const token of [
    made("sk-ant-api03-"), made("sk-proj-"), made("ghp_"), made("gho_"), made("ghs_"), made("ghu_"), made("ghr_"), made("github_pat_"), made("glpat-"),
    made("xoxb-"), made("xapp-1-"), made("sk_live_"), made("rk_test_"), made("whsec_"), made("npm_"), made("pypi-"), made("hf_"), made("AIza"), made("ya29."),
    "AKIA" + "ABCDEFGHIJKLMNOP", "ASIA" + "ABCDEFGHIJKLMNOP", `${made("eyJ")}.${made("eyJ")}.${made("")}`,
    // Cut short.
    made("ghp_", 5), made("sk-ant-api03-", 1),
  ]) {
    assert.deepEqual(redact(`run ${token} now`), ["run [REDACTED:token] now", 1], token);
  }
  for (const plain of ["task-force-members", "git checkout ghp_", "disk-usage-report", "the AKIA prefix", "eyJ", "npm_config", "sk-1"]) assert.deepEqual(redact(plain), [plain, 0]);
});

test("a private key is replaced from its first line to its last, or to the end when that is missing", () => {
  const begin = `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----`;
  const end = `-----END OPENSSH ${"PRIVATE"} KEY-----`;
  assert.deepEqual(redact(`a\n${begin}\nAAAA\nBBBB\n${end}\nb`), ["a\n[REDACTED:key]\nb", 1]);
  assert.deepEqual(redact(`a\n${begin}\nAAAA\nBBBB`), ["a\n[REDACTED:key]", 1]);
  assert.equal(redact("-----BEGIN PUBLIC KEY-----\nAAAA")[1], 0);
});

test("a header that signs in, a password in a URL and curl's are replaced, and what is around them stays", () => {
  assert.deepEqual(redact("curl -H 'Authorization: Bearer abc.def' https://x.test/a"), ["curl -H 'Authorization: Bearer [REDACTED:token]' https://x.test/a", 1]);
  assert.deepEqual(redact('{"authorization":"Basic dXNlcg=="}'), ['{"authorization":"Basic [REDACTED:token]"}', 1]);
  assert.deepEqual(redact('-H "Proxy-Authorization: Weird a=1, b=2"'), ['-H "Proxy-Authorization: [REDACTED:token]"', 1]);
  assert.deepEqual(redact("git clone https://me:hunter2@x.test/r"), ["git clone https://me:[REDACTED:password]@x.test/r", 1]);
  assert.deepEqual(redact("redis://:hunter2@cache:6379"), ["redis://:[REDACTED:password]@cache:6379", 1]);
  assert.deepEqual(redact("curl -b x -H 'Cookie: session=abc; b=c' u"), ["curl -b x -H 'Cookie: [REDACTED:token]' u", 1]);
  assert.deepEqual(redact("curl -u me:hunter2 https://x.test"), ["curl -u me:[REDACTED:password] https://x.test", 1]);
  assert.deepEqual(redact("curl --user 'me:hunter2' x"), ["curl --user 'me:[REDACTED:password]' x", 1]);
  // A token there is one value, and what is around it stays.
  const token = made("ghp_");
  assert.deepEqual(redact(`git clone https://${token}@x.test/r`), ["git clone https://[REDACTED:token]@x.test/r", 1]);
  assert.deepEqual(redact(`git clone https://x-access-token:${token}@x.test/r`), ["git clone https://x-access-token:[REDACTED:token]@x.test/r", 1]);
  assert.deepEqual(redact(`-H "Authorization: Bearer ${token}"`), ['-H "Authorization: Bearer [REDACTED:token]"', 1]);
  for (const plain of ["docker run -u 1000:1000 x", "ssh://git@x.test/r", "http://x.test:8080/a@b", "https://x.test/a"]) assert.deepEqual(redact(plain), [plain, 0]);
});

test("a value whose name says it is a secret is replaced, once", () => {
  for (const [given, wanted] of [
    ["API_KEY=abc run", "API_KEY=[REDACTED:named] run"],
    ["export db_password='a b' x", "export db_password=[REDACTED:named] x"],
    ['MyToken="a \\" b" x', "MyToken=[REDACTED:named] x"],
    ['MyToken="a b', "MyToken=[REDACTED:named]"],
    ['{"client_secret": "abc", "id": 1}', '{"client_secret": [REDACTED:named], "id": 1}'],
    ["x-api-key: abc", "x-api-key: [REDACTED:named]"],
    ["login --password hunter2 -v", "login --password [REDACTED:named] -v"],
    ["login --auth-token hunter2", "login --auth-token [REDACTED:named]"],
    ["PASSWD=a CREDENTIALS=b", "PASSWD=[REDACTED:named] CREDENTIALS=[REDACTED:named]"],
    [`TOKEN=${made("ghp_")}`, "TOKEN=[REDACTED:token]"],
    ["TOKEN=[REDACTED:token]abc", "TOKEN=[REDACTED:named]"],
  ] as const) {
    assert.deepEqual(redact(given), [wanted, wanted.split("[REDACTED:").length - 1], given);
  }
  for (const plain of ["NAME=value", "press any key to go on", "login --password -v", "git log --oneline"]) assert.deepEqual(redact(plain), [plain, 0]);
});

test("what has been redacted comes through a second time unchanged", () => {
  const token = made("ghp_");
  for (const given of [
    "curl -H 'Authorization: Basic abc' x", "https://me:hunter2@x.test/r", `https://${token}@x.test/r`, `https://a-token:${token}@x.test/r`, "curl -u me:hunter2 x", "Cookie: a=b", "API_KEY='a b' y",
    '{"client_secret": "abc"}', "--password hunter2", "see the-value-itself", `TOKEN=${token}`, `password: ${encodeURIComponent("p@ss w")}`, "AUTHORIZATION=abc",
  ]) {
    const [once, count] = redact(given, "the-value-itself");
    assert.equal(count, 1, given);
    assert.deepEqual(redact(once, "the-value-itself"), [once, 0]);
  }
});

test("a long string is cut, and says by how much", () => {
  const whole = "x".repeat(LONGEST_STRING);
  assert.deepEqual(redact(whole), [whole, 0]);
  assert.deepEqual(redact(`${whole}yz`), [`${whole}…[+2 chars]`, 1]);
  assert.deepEqual(redact("x".repeat(100_000)), [`${whole}…[+${100_000 - LONGEST_STRING} chars]`, 1]);
  // Not in the middle of a character.
  assert.equal(redact(`${"x".repeat(LONGEST_STRING - 1)}😀`)[0], `${"x".repeat(LONGEST_STRING - 1)}…[+2 chars]`);
});

test("a secret is replaced before the cut, so none is left in part", () => {
  const token = made("ghp_", 40);
  for (let at = LONGEST_STRING - 50; at < LONGEST_STRING + 5; at++) assert.ok(!redact("x ".repeat(at / 2) + token)[0].includes("ghp_"), String(at));
  // Nor one that the first cut, before the patterns run, went through: here replacing the
  // rest leaves so little that it would come within what is kept.
  const long = `K_KEY=${"y".repeat(16 * 1024 - 20)} plain-secret-value-of-the-broker-xyz`;
  assert.ok(!redact(long)[0].includes("plain"), redact(long)[0]);
});

test("a tool's input is redacted at every depth, by its keys' names too", () => {
  const r = new Redactor(["the-value"]);
  assert.deepEqual(r.value({ command: "echo the-value", list: ["a", { API_KEY: "x", n: 1, deep: { password: { a: 1 } } }], secret: null, "the-value": true, constructor: "c", ["__proto__"]: "p" }), {
    command: "echo [REDACTED:credential]", list: ["a", { API_KEY: "[REDACTED:named]", n: 1, deep: { password: "[REDACTED:named]" } }], secret: null, "[REDACTED:credential]": true, constructor: "c", ["__proto__"]: "p",
  });
  assert.equal(r.count, 4);
  let deep: unknown = "x";
  for (let i = 0; i < 5000; i++) deep = [deep];
  assert.throws(() => new Redactor().value(deep), /nested too deep/);
});

test("no text makes a pattern run for long", () => {
  for (const piece of ["a", "a:", "key", "key=\"", "://a:", "a://b:c", "--key ", "authorization:", "eyJ", "eyJaaaaaaaa.", "sk-", "-----BEGIN PRIVATE KEY-----", "\\\"", " ", "token-", "ghp_-.", "a://b:", "key=\n", "-u a:", "cookie=\n"]) {
    const started = performance.now();
    redact(piece.repeat(1_000_000 / piece.length), "a".repeat(40));
    assert.ok(performance.now() - started < 1000, `${JSON.stringify(piece)} took ${performance.now() - started} ms`);
  }
});
