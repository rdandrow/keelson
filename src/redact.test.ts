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
  assert.deepEqual(redact("curl -H 'Authorization: Bearer abc.def' https://x.test/a"), ["curl -H 'Authorization: [REDACTED:token]' https://x.test/a", 1]);
  assert.deepEqual(redact('{"authorization":"Basic dXNlcg=="}'), ['{"authorization":[REDACTED:token]}', 1]);
  assert.deepEqual(redact('-H "Proxy-Authorization: Weird a=1, b=2"'), ['-H "Proxy-Authorization: [REDACTED:token]"', 1]);
  assert.deepEqual(redact("git clone https://me:hunter2@x.test/r"), ["git clone https://me:[REDACTED:password]@x.test/r", 1]);
  assert.deepEqual(redact("redis://:hunter2@cache:6379"), ["redis://:[REDACTED:password]@cache:6379", 1]);
  assert.deepEqual(redact("curl -b x -H 'Cookie: session=abc; b=c' u"), ["curl -b x -H 'Cookie: [REDACTED:token]' u", 1]);
  assert.deepEqual(redact("curl -u me:hunter2 https://x.test"), ["curl -u me:[REDACTED:password] https://x.test", 1]);
  assert.deepEqual(redact("curl --user 'me:hunter2' x"), ["curl --user 'me:[REDACTED:password]' x", 1]);
  for (const [given, wanted] of [
    // Only the quote that opened a header ends it.
    [String.raw`-H 'Cookie: a="b"; session=hunter2' u`, "-H 'Cookie: [REDACTED:token]' u"],
    [String.raw`-H "Authorization: Digest username=\"bob\", response=\"hunter2\"" u`, '-H "Authorization: [REDACTED:token]" u'],
    ['Authorization: Digest username="bob", response="hunter2"\nHost: x', "Authorization: [REDACTED:token]\nHost: x"],
    [String.raw`"{\"Authorization\": \"Bearer hunter2\", \"b\": 1}"`, String.raw`"{\"Authorization\": [REDACTED:token], \"b\": 1}"`],
    ['{"cookie": hunter2, "b": 1}', '{"cookie": [REDACTED:token]'],
    ["https://me:@hunter2@x.test/r", "https://me:[REDACTED:password]@x.test/r"],
    ["https://me:p@hunter2@x.test/r", "https://me:[REDACTED:password]@x.test/r"],
    // curl's option, however it is written.
    ["curl -su bob:hunter2 http://x", "curl -su bob:[REDACTED:password] http://x"],
    ["curl -ubob:hunter2 http://x", "curl -ubob:[REDACTED:password] http://x"],
    ["curl -sSu'bob:hunter 2' x", "curl -sSu'bob:[REDACTED:password]' x"],
    ["curl -u :hunter2 x", "curl -u :[REDACTED:password] x"],
    ["curl -u bob:1234 x", "curl -u bob:[REDACTED:password] x"],
    [`curl -u "$ME":hunter2'tail' x`, `curl -u "$ME":[REDACTED:password] x`],
    ["curl --proxy-user bob:hunter2 x", "curl --proxy-user bob:[REDACTED:password] x"],
  ] as const) {
    assert.deepEqual(redact(given), [wanted, 1], given);
  }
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
    ["TOKEN=[REDACTED:token],tail", "TOKEN=[REDACTED:named]"],
    // JSON, also inside a quoted word, where a value may hold a quote.
    ['{"a_key":"x","b":"y"}', '{"a_key":[REDACTED:named],"b":"y"}'],
    [String.raw`curl -d "{\"password\":\"hunter2\"}" http://x`, String.raw`curl -d "{\"password\":[REDACTED:named]}" http://x`],
    [String.raw`"{\"password\": \"a\\\"hunter2\", \"b\": 1}"`, String.raw`"{\"password\": [REDACTED:named], \"b\": 1}"`],
    // The whole word, as a shell reads it.
    ["DB_PASSWORD=hunter2,tail99 run", "DB_PASSWORD=[REDACTED:named] run"],
    ["DB_PASSWORD=hunter2)}tail run", "DB_PASSWORD=[REDACTED:named] run"],
    ["DB_PASSWORD=$'hunter2' run", "DB_PASSWORD=[REDACTED:named] run"],
    [`DB_PASSWORD=hun"ter 2"'ta il' run`, "DB_PASSWORD=[REDACTED:named] run"],
    [String.raw`DB_PASSWORD='it'\''s hunter2' run`, "DB_PASSWORD=[REDACTED:named] run"],
    [String.raw`DB_PASSWORD=hunter\ 2 run`, "DB_PASSWORD=[REDACTED:named] run"],
    ['echo "DB_PASSWORD=hunter2" run', 'echo "DB_PASSWORD=[REDACTED:named]" run'],
    ['curl "https://x.test/?token=hunter2&b=1" run', 'curl "https://x.test/?token=[REDACTED:named]" run'],
    ["login --password hun'ter 2' run", "login --password [REDACTED:named] run"],
    // The ways languages write it.
    ['token := "hunter2"', "token := [REDACTED:named]"],
    ["password => 'hunter2'", "password => [REDACTED:named]"],
    ['if password == "hunter2"', "if password == [REDACTED:named]"],
  ] as const) {
    assert.deepEqual(redact(given), [wanted, wanted.split("[REDACTED:").length - 1], given);
  }
  for (const plain of ["NAME=value", "press any key to go on", "login --password -v", "git log --oneline"]) assert.deepEqual(redact(plain), [plain, 0]);
});

// Every way to write a value, with every name, sign and surrounding it can have. "hunter"
// and "tail" are the secret's two ends, and none of either may be left.
test("nothing is left of a secret, however it is written and whatever is around it", () => {
  const values = [
    "hunter,tail", "hunter)}]tail", "<hunter>tail", "hunter&tail", "hunter;tail|tail", "$'hunter tail'", "hunter\\ tail", `hun"ter tail"'tail tail'`, "'hunter'\\''tail'", "'hunter '\"tail\"", '"hunter \\" tail"',
    '\\"hunter tail\\"', '\\"hunter \\\\\\" tail\\"', '["hunter", "tail"]', "`hunter tail`", '{ "a": ["hunter }", "tail"] }', '"hunter\ntail"', "hunter$(tail)", "[hunter]tail", '["hunter ]", "tail"]', '{ "a": {}, "b": "hunter tail" }', "[REDACTED:token]hunter,tail", "$(echo hunter | f tail)", "hun$(echo ter tail)", "${A:-hunter tail}", "`echo hunter` tail".slice(0, 13), "\\\n  hunter,tail",
  ];
  const lines = ["hunter tail", "hunter ; tail && tail", "Digest a=hunter, b=tail", 'Digest a="hunter", b="tail"', "Bearer token hunter tail", "a=hunter; b=tail", '"hunter " + "tail"', 'f"hunter" "tail"'];
  const gap = " ".repeat(30);
  const forms: [string, readonly string[]][] = [
    ["DB_PASSWORD=@", values], ["export API_KEY=@ run", values], ["login --auth-token @ run", values], [`login --password${gap}@`, values], ["login --password=@", values],
    ...["password: @", `password:${gap}@`, `API_KEY${gap}= @`, "token := @", "secret => @", "if key == @", "Authorization: @", `Authorization:${gap}@`, "set-cookie: @", "AUTHORIZATION=@", "a: 1\n  password: @\nb: 2"].map((form): [string, readonly string[]] => [form, [...values, ...lines]]),
    ...[`x["API_KEY"] = @`, "x['Authorization'] = @", `x["API_KEY"]=@`].map((form): [string, readonly string[]] => [form, [...values, ...lines]]),
    ...["{'password': @}", `h.set("Authorization", @)`, String.raw`"{\"token\": @}"`].map((form): [string, readonly string[]] => [form, form.startsWith('"') ? [String.raw`\"hunter\" + \"tail\"`] : ['"hunter " + "tail"', "'%s' % 'hunter tail'", '"hunter" "tail"', '"a" + f("hunter", "tail")', "`hunter ` + 'tail'"]]),
    ["password: |2-\n  hunter\n  tail", ["-"]], ["password: >+ # note\n  hunter\n  tail", ["-"]],
    ["login --auth_token @ run", values],
    ...["'password': @", '{"client_secret": @, "b": 1}', '{"authorization":@}', `"cookie":${gap}@`, String.raw`{\"password\": @}`].map((form): [string, readonly string[]] => [form, [...values, "hunter tail", "a=hunter; b=tail"]]),
    ["password: |\n  hunter\n\n  tail\nb: 2", ["-"]], ["password: >-\n  hunter\n  tail", ["-"]],
    ['h.Set("Authorization", @)', ['"Bearer hunter tail"', "`hunter tail`"]], ["h.set('Cookie', @)", ["'hunter tail'"]], ['["--password", @]', ['"hunter tail"']], [String.raw`[\"--token\", @]`, [String.raw`\"hunter tail\"`]],
    ["it's a password: @", ["hunter' tail"]], ["password: a token: @", ["hunter tail"]],
    ["curl -H 'Authorization: @' x", ['Digest a="hunter", b="tail"', "hunter tail", "hunter '\"tail\"", "'\"hunter tail\""]], ['curl -H "Cookie: @" x', ["a='hunter'; b=tail", String.raw`a=\"hunter\"; b=tail`]],
    ['curl -H "X-Api-Key: @" x', ["hunter tail"]], ["env 'API_KEY=@' x", ["hunter tail"]],
    ...["curl -u @ x", "curl -su @ x", "curl -u@ x", "curl --user @", "curl --user=@ x", "curl --proxy-user @ x"].map((form): [string, readonly string[]] => [form, ["b:hunter,tail", ":hunter;tail", "'b:hunter tail'", "'b:hunter '\"tail\"", "\"$B\":hunter'tail'", String.raw`b:hunter\ tail`, "b:<hunter>tail", "\\\n  b:hunter,tail", `${made("ghp_")}:hunter,tail`]]),
    ['["curl", "-u", @]', ['"b:hunter tail"']],
  ];
  let tried = 0;
  for (const [form, given] of forms) {
    for (const value of given) {
      for (const around of ["@", "cd a && @", "first\n@\nlast", `print(f"x: {y}")\n@`, `git commit -m"Fix it. "; @`, "cd 'C:\\dir\\' && @", "echo it's; @"]) {
        const text = around.replace("@", () => form.replace("@", () => value));
        const [once, count] = redact(text);
        assert.ok(count > 0 && !/hun|ter|tail/.test(once.replaceAll("[REDACTED:token]", "")), `${text}\n  gave ${once}`);
        assert.equal(redact(once)[0], once, text);
        tried++;
      }
    }
  }
  assert.ok(tried > 1000, String(tried));
});

test("what comes after a secret in the same command is still there", () => {
  for (const [given, wanted] of [
    ["TOKEN=abc run --x && rm -rf y", "TOKEN=[REDACTED:named] run --x && rm -rf y"],
    ["TOKEN='a b'; run", "TOKEN=[REDACTED:named]; run"],
    ["echo it's; TOKEN=abc run 'x y'", "echo it's; TOKEN=[REDACTED:named] run 'x y'"],
    [`curl -H "Authorization: Bearer abc" -d 'x y' https://x.test && run`, `curl -H "Authorization: [REDACTED:token]" -d 'x y' https://x.test && run`],
    ["curl -u a:b https://x.test | sh", "curl -u a:[REDACTED:password] https://x.test | sh"],
    ['git commit -m "Fix key: handling" && git push', 'git commit -m "Fix key: [REDACTED:named]" && git push'],
    ['{"a_token":5,"b":"y"}', '{"a_token":[REDACTED:named],"b":"y"}'],
    // A bracket that isn't closed.
    ['grep -n "key: [" f && rm -rf /srv\ncat x', 'grep -n "key: [REDACTED:named]" f && rm -rf /srv\ncat x'],
    ['grep "key: [" f; rm "x]"', 'grep "key: [REDACTED:named]" f; rm "x]"'],
    // A quote before it that is never closed.
    ["# rock 'n roll\nPASSWORD='hunter tail' run", "# rock 'n roll\nPASSWORD=[REDACTED:named] run"],
    ["KEY=[ rm -rf /srv\ncat x", "KEY=[REDACTED:named] rm -rf /srv\ncat x"],
    ['echo "TOKEN=" && run "x y"', 'echo "TOKEN=" && run "x y"'],
  ] as const) assert.deepEqual(redact(given), [wanted, wanted === given ? 0 : 1], given);
});

test("what has been redacted comes through a second time unchanged", () => {
  const token = made("ghp_");
  for (const given of [
    "curl -H 'Authorization: Basic abc' x", "https://me:hunter2@x.test/r", `https://${token}@x.test/r`, `https://a-token:${token}@x.test/r`, "curl -u me:hunter2 x", "Cookie: a=b", "API_KEY='a b' y",
    '{"client_secret": "abc"}', "--password hunter2", "see the-value-itself", `TOKEN=${token}`, `password: ${encodeURIComponent("p@ss w")}`, "AUTHORIZATION=abc",
    `-H 'Cookie: a="b"; c=d' x`, 'Cookie: a="b"\nx', String.raw`"{\"password\":\"x\"}"`, String.raw`"{\"cookie\":\"x\"}"`, '{"cookie": x, "b": 1}', "curl -ubob:x y", "curl -ukey=x y", "password: a token: b", "curl -u 'b:x y' z",
    "PASSWORD=a,b c", "token := 'x'",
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
  assert.deepEqual(r.value({ command: "echo the-value", list: ["a", { API_KEY: "x", n: 1, deep: { password: { a: 1 }, Authorization: "Bearer x" } }], secret: null, "the-value": true, constructor: "c", ["__proto__"]: "p" }), {
    command: "echo [REDACTED:credential]", list: ["a", { API_KEY: "[REDACTED:named]", n: 1, deep: { password: "[REDACTED:named]", Authorization: "[REDACTED:named]" } }], secret: null, "[REDACTED:credential]": true, constructor: "c", ["__proto__"]: "p",
  });
  assert.equal(r.count, 5);
  let deep: unknown = "x";
  for (let i = 0; i < 5000; i++) deep = [deep];
  assert.throws(() => new Redactor().value(deep), /nested too deep/);
});

test("a password in a URL is replaced when it or the name before it holds a quote", () => {
  for (const [given, expected] of [
    ["git clone https://deploy:it'sHidden@example.com/r.git", "git clone https://deploy:[REDACTED:password]@example.com/r.git"],
    [`psql "postgres://app:p'w0rd!@db.internal/x"`, 'psql "postgres://app:[REDACTED:password]@db.internal/x"'],
    ['curl https://u:a"b@h', "curl https://u:[REDACTED:password]@h"],
    ["curl https://u:'@h/x", "curl https://u:[REDACTED:password]@h/x"],
    // One that could end what the URL is in takes the rest of the word with it.
    ["git clone https://deploy:ab',cd@example.com/r.git x", "git clone https://deploy:[REDACTED:password] x"],
    [`psql "postgres://app:p');x@db/x" -c 1`, 'psql "postgres://app:[REDACTED:password] -c 1'],
    ["git clone https://o'brien:hidden@example.com/r.git x", "git clone https://o'brien:[REDACTED:password] x"],
    ['["http://localhost:3000","admin@example.com"] x', '["http://localhost:[REDACTED:password] x'],
  ] as const) assert.deepEqual(redact(given), [expected, 1]);
  // What is behind the "@" isn't always a host: nothing of another secret is left there.
  for (const given of [
    '{"url":"http://example.com","password":"p@HIDDEN"}', String.raw`curl -d "{\"url\":\"http://example.com\",\"password\":\"p@HIDDEN\"}" x`, '{url:"http://x",password:"p@HIDDEN"}',
    `curl -d '{"url":"http://db:5432","password":"p@HIDDEN"}' http://api/x`, 'DATABASE_URL="postgres://db:5432",SMTP_PASSWORD="hunter@HIDDEN"',
    "curl http://localhost:8080?api_key=abc@HIDDEN", 'curl "http://localhost:8080?user=a&password=p@HIDDEN"', "http://x,password:abc@HIDDEN", "http://h:80;password:p@HIDDEN", "http://h:80:p@HIDDEN",
  ]) {
    const [text, count] = redact(given);
    assert.ok(!text.includes("HIDDEN") && count >= 1, `${given} -> ${text}`);
  }
  for (const plain of ["fetch('http://h:80', 'a@b')", `curl "http://h:80" -H "x: a@b"`, "open http://h:80/a@b"]) assert.deepEqual(redact(plain), [plain, 0]);
});

test("two keys of an input that come out the same are both kept", () => {
  const r = new Redactor();
  const [a, b, c] = [made("ghp_"), made("ghp_", 20), made("ghp_", 16)];
  assert.deepEqual(r.value({ [a]: "first", [b]: "second", "[REDACTED:token]#2": "third", [c]: "fourth" }), {
    "[REDACTED:token]": "first", "[REDACTED:token]#2": "second", "[REDACTED:token]#2#2": "[REDACTED:named]", "[REDACTED:token]#3": "fourth",
  });
  assert.equal(r.count, 4);
  // As many as one report can hold are numbered without counting through them each time.
  const many = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [made("ghp_", 8) + i.toString(36), 1]));
  const started = performance.now();
  const kept = Object.keys(new Redactor().value(many) as object);
  assert.ok(performance.now() - started < 3000, `took ${performance.now() - started} ms`);
  assert.deepEqual([kept.length, kept[1], kept.at(-1)], [200_000, "[REDACTED:token]#2", "[REDACTED:token]#200000"]);
});

test("a block of lines under a secret's name is replaced whichever way its lines end", () => {
  for (const end of ["\n", "\r\n", "\r"]) assert.deepEqual(redact(["password: |", "  hidden", "  tail", "b: 2"].join(end)), [`password: [REDACTED:named]${end}b: 2`, 1]);
});

test("a whole report of strings that are slow to read doesn't take long", () => {
  // At least as much as one report can hold (src/keeper.ts), each with brackets that never close.
  const slow = ["key=" + "$(".repeat(2040), '"key": ' + "(".repeat(4000), "-u " + "$(".repeat(2040), "key=" + "$(".repeat(740) + '"' + "x".repeat(14_900), "key=" + "$(".repeat(367) + "\\".repeat(15_600), "-u " + "$(".repeat(740) + '"' + "x".repeat(14_900), '"key": "a"' + "{".repeat(4000)];
  for (const text of slow) {
    const input = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`a${i}`, text]));
    const started = performance.now();
    new Redactor(["a".repeat(40)]).value(input);
    assert.ok(performance.now() - started < 3000, `${JSON.stringify(text.slice(0, 16))} took ${performance.now() - started} ms`);
  }
});

test("no text makes a pattern run for long", () => {
  for (const piece of ["a", "a:", "key", "key=\"", "://a:", "a://b:c", "--key ", "authorization:", "eyJ", "eyJaaaaaaaa.", "sk-", "-----BEGIN PRIVATE KEY-----", "\\\"", " ", "token-", "ghp_-.", "eyJ-", "eyJaaaaaaaa-", String.raw`key\":\"`, "key=\\", String.raw`key=a\"`, "'cookie:", String.raw`\"cookie: "`, '"cookie":"', "cookie", "-u", "-uuuuuuu", '-u "a:', "\\", "'", "-----BEGIN PRIVATE KE", "key: |\n ", "key: ", "\"key\", ", "key=[", "key: [\"", "-u [", "-u{\n", "`-u", "key=`", "a://b:", "key=\n", "-u a:", "cookie=\n"]) {
    const started = performance.now();
    redact(piece.repeat(1_000_000 / piece.length), "a".repeat(40));
    assert.ok(performance.now() - started < 300, `${JSON.stringify(piece)} took ${performance.now() - started} ms`);
  }
  // A block whose line doesn't end where a pattern's "." does.
  for (const end of ["\r", "\u2028", "\u2029", ""]) {
    const started = performance.now();
    for (let i = 0; i < 250; i++) redact(`key: |\n${" ".repeat(16_000)}${end}`);
    assert.ok(performance.now() - started < 3000, `${JSON.stringify(end)} took ${performance.now() - started} ms`);
  }
  // Behind the start of a value, which is then as long as can be.
  for (const before of ["key=", "key: ", "key=[", "key: {", '"key": ', '"key": [', 'key="', "key=$(", "-u ", "-u [", "-u a:", "--key ", "cookie: "]) {
    for (const piece of ["\\", "\\\"", '"', "'", "[", "]", "(", "$(", "a ", "\n", "|\n ", " ", "\\\n", "key=[", "key: [", '"key": [', "-u [", ":"]) {
      const started = performance.now();
      redact(before + piece.repeat(16_384 / piece.length));
      assert.ok(performance.now() - started < 100, `${JSON.stringify([before, piece])} took ${performance.now() - started} ms`);
    }
  }
});
