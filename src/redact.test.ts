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
  // What replaced a value before is no name, whatever is behind it.
  assert.deepEqual(redact("echo eyJmb28iOiJiYXIifQ== | base64 -d && npm test"), ["echo [REDACTED:token]== | base64 -d && npm test", 1]);
  assert.deepEqual(redact("DATA=eyJmb28iOiJiYXIifQ==\nnpm test"), ["DATA=[REDACTED:token]==\nnpm test", 1]);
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

test("a password in a URL is replaced when it holds a quote", () => {
  for (const [given, expected] of [
    ["git clone https://deploy:it'sHidden@example.com/r.git", "git clone https://deploy:[REDACTED:password]@example.com/r.git"],
    [`psql "postgres://app:p'w0rd!@db.internal/x"`, 'psql "postgres://app:[REDACTED:password]@db.internal/x"'],
    ['curl https://u:a"b@h', "curl https://u:[REDACTED:password]@h"],
    ["curl https://u:'@h/x", "curl https://u:[REDACTED:password]@h/x"],
  ] as const) assert.deepEqual(redact(given), [expected, 1]);
  // A quote that could end what the URL is in isn't part of a password.
  for (const plain of ['["http://localhost:3000","admin@example.com"]', "fetch('http://h:80', 'a@b')", `curl "http://h:80" -H "x: a@b"`, "('http://h:80');a@b"]) assert.deepEqual(redact(plain), [plain, 0]);
  // So a secret behind such a URL is replaced whole, and by its own name.
  for (const given of [
    '{"url":"http://example.com","password":"p@HIDDEN"}', String.raw`curl -d "{\"url\":\"http://example.com\",\"password\":\"p@HIDDEN\"}" x`, '{url:"http://x",password:"p@HIDDEN"}',
    `curl -d '{"url":"http://db:5432","password":"p@HIDDEN"}' http://api/x`, 'DATABASE_URL="postgres://db:5432",SMTP_PASSWORD="hunter@HIDDEN"',
    '{"url":"http://db:5432","email":"a@b.c","password": "HIDDEN"}', '{"url":"http://db:5432","password":"p@ss HIDDEN"}', '{"http://h:80":"password=p@HIDDEN"}',
  ]) {
    const [text, count] = redact(given);
    assert.ok(!text.includes("HIDDEN") && count >= 1, `${given} -> ${text}`);
  }
});

test("a password in a URL is replaced when the user name holds an @ or a bracket", () => {
  for (const [given, expected] of [
    ["git clone https://me@corp.test:hunter@h.test/r", "git clone https://me@corp.test:[REDACTED:password]@h.test/r"],
    ["psql postgres://me@corp.test:hun@ter@db:5432/x", "psql postgres://me@corp.test:[REDACTED:password]@db:5432/x"],
    ["https://m[e]:hunter@h.test/r", "https://m[e]:[REDACTED:password]@h.test/r"],
  ] as const) {
    assert.deepEqual(redact(given), [expected, 1]);
    assert.deepEqual(redact(expected), [expected, 0]);
  }
  // Not where a query can be in front of the colon: the secret in it goes on behind the "@".
  for (const [given, expected] of [
    ["http://h?user[password]=:b@tail x", "http://h?user[password]=:[REDACTED:named]"],
    ["http://h?user[password]=a:b'c@d tail' x", "http://h?user[password]=[REDACTED:named] x"],
    ["http://me@h?token=a:b'c@d tail' x", "http://me@h?token=[REDACTED:named] x"],
    ["http://me@h#token=a:b'c@d tail' x", "http://me@h#token=[REDACTED:named] x"],
    ["http://me@h,token=a:b'c@d tail' x", "http://me@h,token=[REDACTED:named] x"],
    ["http://me@h;token=a:b'c@d tail' x", "http://me@h;token=[REDACTED:named] x"],
    ["http://me@h&token=a:b'c@d tail' x", "http://me@h&token=[REDACTED:named] x"],
    ["http://me@h|token=a:b'c@d tail' x", "http://me@h|token=[REDACTED:named] x"],
    [String.raw`http://me@h\?token=a:b'c@d tail' x`, String.raw`http://me@h\?token=[REDACTED:named] x`],
    [String.raw`http://me@h\ntoken=a:b'c@d tail' x`, String.raw`http://me@h\ntoken=[REDACTED:named] x`],
  ] as const) assert.deepEqual(redact(given), [expected, 1]);
  // What replaced a user name before isn't read as one with a password in it.
  assert.deepEqual(redact(`https://${made("ghp_")}@h.test/r`), ["https://[REDACTED:token]@h.test/r", 1]);
  for (const plain of ["git clone ssh://git@h.test:22/r@v1", "https://me@h.test/r", "http://[::1]:80/a@b"]) assert.deepEqual(redact(plain), [plain, 0]);
});

// "localhost:8080?api_key=abc@" reads as a name and a password too.
test("a secret in a URL's query, or behind a URL, is replaced to its own end when it holds an @", () => {
  for (const [given, wanted] of [
    ["curl http://localhost:8080?api_key=hunter@tail", "curl http://localhost:[REDACTED:password]key=[REDACTED:named]"],
    [`curl "http://localhost:8080?a=1&token=hunter@tail" -d x && run`, `curl "http://localhost:[REDACTED:password]key=[REDACTED:named]" -d x && run`],
    [String.raw`printf 'http://db:5432\npassword:hunter@tail'`, String.raw`printf 'http://db:[REDACTED:password]key:[REDACTED:named]'`],
    // A password that has such a name in it: nothing in front of the name is left either.
    ["git clone https://me:hunter?key=x@tail/r", "git clone https://me:[REDACTED:password]key=[REDACTED:named]"],
    // What looks like the name may be the password's own middle.
    ["https://me:xkeyHunter9=@x.test/r", "https://me:[REDACTED:password]key=[REDACTED:named]"],
    ["https://me:cookieHunter:9@x.test/r", "https://me:[REDACTED:password]authorization:[REDACTED:token]"],
    ["https://me:x?key=b;;tail@x.test/r", "https://me:[REDACTED:password]key=[REDACTED:named]"],
    [`curl "http://h:80?key='hunter@tail tail'" x`, `curl "http://h:[REDACTED:password]key=[REDACTED:named]" x`],
    // As zsh pastes a URL.
    [String.raw`curl http://localhost:8080\?api_key\=hunter@tail`, String.raw`curl http://localhost:[REDACTED:password]key\=[REDACTED:named]`],
    [String.raw`curl http://localhost\?api_key\=hunter`, String.raw`curl http://localhost\?api_key\=[REDACTED:named]`],
    // With no port, the name is where a user's would be.
    [String.raw`printf 'http://db\npassword:hunter@tail'`, String.raw`printf 'http://db\npassword:[REDACTED:named]'`],
    ["http://h?token:;;hunter@tail x", "http://h?token:[REDACTED:named]"],
    [`curl "http://h?token:a"|hunter@tail" x`, `curl "http://h?token:[REDACTED:named]" x`],
    [String.raw`curl http://h:80?key=it\"s"hunter@tail two" && run`, "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    [String.raw`curl http://h:80?key=a\"b$(hunter@tail two) && run`, "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    [String.raw`curl http://h:80?key=a\\$(hunter@tail two) && run`, "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    ["https://me:keyA[hunter]=b@tail/r", "https://me:[REDACTED:password]key[]=[REDACTED:named]"],
    ["https://me:keyA%5Bhunter%5D=b@tail/r", "https://me:[REDACTED:password]key%5B%5D=[REDACTED:named]"],
    ["http://h/x?user[password][first]=hunter x", "http://h/x?user[password][first]=[REDACTED:named] x"],
    ["http://h:80?token=;hunter@tail x", "http://h:[REDACTED:password]key=[REDACTED:named] x"],
    [`https://${made("ghp_")}:hunter@x.test/r`, "https://[REDACTED:token]:[REDACTED:password]@x.test/r"],
    [String.raw`curl http://h:80?key='a\'b@tail two' && run`, "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    ["curl http://h:80?key=[a,b@tail two] && run", "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    // No more than the value goes.
    ["(curl http://h:80?key=$(a)b@tail && run)", "(curl http://h:[REDACTED:password]key=[REDACTED:named] && run)"],
    ["(curl http://h:80?key=a(b@tail && run)", "(curl http://h:[REDACTED:password]key=[REDACTED:named] && run)"],
    [`curl http://h:80?key=a"|b@tail && run`, "curl http://h:[REDACTED:password]key=[REDACTED:named] && run"],
    [`https://me:${made("ghp_")}=@x.test/r`, "https://me:[REDACTED:password]@x.test/r"],
    ["https://my-token:hunter@x.test/r", "https://my-token:[REDACTED:password]@x.test/r"],
    [String.raw`curl http://localhost\?user\[password\]\=hunter`, String.raw`curl http://localhost\?user\[password\]\=[REDACTED:named]`],
    [String.raw`curl http://localhost:80\?user\[password\]\=hunter@tail`, String.raw`curl http://localhost:[REDACTED:password]key\]\=[REDACTED:named]`],
    ["http://h?token[]=hunter&token[0]=tail", "http://h?token[]=[REDACTED:named]"],
    ["http://h:80?token%3Dhunter@tail x", "http://h:[REDACTED:password]key%3D[REDACTED:named] x"],
    ["http://db,password:hunter@tail", "http://db,password:[REDACTED:named]"],
    ["http://h?token=:hunter@tail", "http://h?token=:[REDACTED:named]"],
    [`http://h:80?key${"a".repeat(70)}=hunter@tail`, "http://h:[REDACTED:password]key=[REDACTED:named]"],
    ["http://h:80?key=[a]b)hunter@tail", "http://h:[REDACTED:password]key=[REDACTED:named]"],
    ["http://localhost:3000?user[password]=hunter@tail", "http://localhost:[REDACTED:password]key]=[REDACTED:named]"],
    ["http://localhost:3000/x?user%5Bpassword%5D=hunter@tail&a=b", "http://localhost:3000/x?user%5Bpassword%5D=[REDACTED:named]"],
    ["http://h:80?key=a`)hunter@tail", "http://h:[REDACTED:password]key=[REDACTED:named]"],
    [`curl "http://h:80?key='a'&b=hunter@tail" -d y`, `curl "http://h:[REDACTED:password]key=[REDACTED:named]" -d y`],
    // Each of what can be in front of a name with no port.
    ...["?", "#", "&", ",", ";", "|", "\\"].map((c) => [`http://h${c}token:hunter@tail x`, `http://h${c}token:[REDACTED:named]`] as const),
    ["http://h#token%3dhunter x", "http://h#token%3d[REDACTED:named] x"],
    ["http://h:80?token%3dhunter@tail x", "http://h:[REDACTED:password]key%3d[REDACTED:named] x"],
    // The name is as long as can be.
    [`http://h?key${"a".repeat(250)}:hunter@tail x`, `http://h?key${"a".repeat(250)}:[REDACTED:named]`],
    // A quote right in front of the "@" opens another part of the value.
    ["http://h:80?key=[a]'@tail tail' x", "http://h:[REDACTED:password]key=[REDACTED:named] x"],
    // With no value of its own behind the sign, it is a password like any other.
    ["https://me:hunterkey=;;tail@x.test/r", "https://me:[REDACTED:password]@x.test/r"],
    ["https://me:my-secret-key@x.test/r", "https://me:[REDACTED:password]@x.test/r"],
  ] as const) {
    const [once] = redact(given);
    assert.equal(once, wanted, given);
    assert.equal(redact(once)[0], once, given);
  }
  for (const name of ["api_key", "TOKEN", "password", "client_secret", "Authorization", "my.credential"]) {
    for (const sign of ["=", ":", ":=", '\\":\\"', "==", "\\=", "]=", "%5D=", "[]=", "%5B0%5D%3D", "\\]\\=", "%3D"]) {
      for (const value of ["hunter@tail", "hunter@a@tail", "@tail", "hunter@tail:80/x", "hunter:x@tail", "it'hunter@tail", "a`)hunter@tail", 'a"|hunter@tail', "$c(d)hunter@tail", "[a]b)hunter@tail", "$(hunter@tail tail)", String.raw`it\'s'hunter@tail tail'`, String.raw`a\\$(hunter@tail tail)`]) {
        for (const around of ["http://h:80?#", "http://h:80?a=b&#", "http://h:80#", String.raw`http://h:80\n#`, String.raw`http://h\n#`, "http://h?#", "x=http://u:p?#", 'curl "http://h:80?#" x']) {
          // With no port, only a colon makes the name look like a user's.
          if (!/:\w+[?#\\]|:80/.test(around) && !sign.startsWith(":")) continue;
          const text = around.replace(/#(?=("| x|$))/, () => `${name}${sign}${value}`);
          const [once] = redact(text);
          assert.ok(!/hunter|tail|xx/.test(once), `${text}\n  gave ${once}`);
          assert.equal(redact(once)[0], once, text);
        }
      }
    }
  }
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
  for (const end of ["\n", "\r\n"]) assert.deepEqual(redact(["password: |", "  hidden", "  tail", "b: 2"].join(end)), [`password: [REDACTED:named]${end}b: 2`, 1]);
});

test("a whole report of strings that are slow to read doesn't take long", () => {
  // At least as much as one report can hold (src/keeper.ts), each with brackets that never close.
  const slow = ["key=" + "$(".repeat(2040), '"key": ' + "(".repeat(4000), "-u " + "$(".repeat(2040), "key=" + "$(".repeat(740) + '"' + "x".repeat(14_900), "key=" + "$(".repeat(367) + "\\".repeat(15_600), "-u " + "$(".repeat(740) + '"' + "x".repeat(14_900), `http://${"?".repeat(118)}${"key".repeat(44)}%:a@ `.repeat(61), `http://h:${"key".repeat(340)}@`.repeat(15), `http://h:key=${"[(".repeat(500)}@`.repeat(15), `http://h:key=a${"\\".repeat(1010)}@`.repeat(15), `http://h:key='${"\\".repeat(1010)}@`.repeat(15), "a://[REDACTED:token]".repeat(800), `http://h:key[${"a".repeat(64)}`.repeat(200), '"key": "a"' + "{".repeat(4000)];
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
