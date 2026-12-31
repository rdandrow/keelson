import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pkg from "../package.json" with { type: "json" };
import schema from "../schemas/manifest.v0.schema.json" with { type: "json" };
import { validateManifest } from "./manifest.ts";
import { show } from "./schema.ts";
import { described, printed, schemaEdges, withValue } from "./schema-edges.test-helper.ts";

const MINIMAL = `version: 0
keelson: ">=0.1"
project:
  name: sample
  repo: https://github.com/example/sample
runtime: claude-code
image:
  base: node:22-bookworm
`;

// The errors for MINIMAL with `edit` applied to its text.
function errorsFor(edit: (text: string) => string, keelsonVersion = "0.1.0"): string[] {
  const r = validateManifest(edit(MINIMAL), keelsonVersion);
  return r.ok ? [] : r.errors;
}

// Each fenced yaml block in a doc.
function yamlBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
}

test("the smallest manifest is valid, and every default is filled in", () => {
  const r = validateManifest(MINIMAL, "0.1.0");
  assert.deepEqual(r, {
    ok: true,
    manifest: {
      version: 0,
      keelson: ">=0.1",
      project: { name: "sample", repo: "https://github.com/example/sample", base_branch: "main" },
      runtime: "claude-code",
      image: { base: "node:22-bookworm", setup: [], setup_inputs: [] },
      agent: { plugins: { marketplaces: [], enabled: [] }, mcp: [], model: { endpoint: "default" } },
      network: { egress_allow: [] },
      limits: {
        cpu: 2,
        memory: "4g",
        idle_timeout: "30m",
        run: { max_turns: 100, max_time: "1h" },
        max_lifetime: "24h",
        budget: {},
      },
    },
  });
});

test("the example in docs/manifest.md is valid for this Keelson", () => {
  const doc = readFileSync(new URL("../docs/manifest.md", import.meta.url), "utf8");
  const [example] = yamlBlocks(doc);
  assert.ok(example, "docs/manifest.md has a yaml example");
  const r = validateManifest(example, pkg.version);
  assert.deepEqual(r.ok ? [] : r.errors, []);
  // The example shows every field, so a field missing from the schema fails above
  // as unknown, and a field missing from the example fails here.
  assert.ok(r.ok);
  assert.deepEqual(Object.keys(r.manifest).sort(), [
    "agent", "github", "image", "keelson", "limits", "network", "policy", "project", "runtime", "test_env", "tracker", "version",
  ]);
  assert.deepEqual(r.manifest.limits.budget, { warn_usd: 5, pause_usd: 10 });
});

test("the defaults the doc's table states are the schema's", () => {
  const doc = readFileSync(new URL("../docs/manifest.md", import.meta.url), "utf8");
  const r = validateManifest(MINIMAL, "0.1.0");
  assert.ok(r.ok);
  const m = r.manifest;
  const stated: Record<string, unknown> = {
    "project.base_branch": m.project.base_branch,
    "agent.model.endpoint": m.agent.model.endpoint,
    "limits.cpu": m.limits.cpu,
    "limits.memory": m.limits.memory,
    "limits.idle_timeout": m.limits.idle_timeout,
    "limits.run.max_turns": m.limits.run.max_turns,
    "limits.run.max_time": m.limits.run.max_time,
    "limits.max_lifetime": m.limits.max_lifetime,
  };
  for (const [field, value] of Object.entries(stated)) {
    const row = doc.split("\n").find((line) => line.startsWith(`| \`${field}\` |`));
    assert.ok(row, `docs/manifest.md has a row for ${field}`);
    assert.equal(row.split("|")[3]?.trim(), `\`${String(value)}\``, `the default in the row for ${field}`);
  }
});

// The dotted path of every field in a schema that isn't itself a group of fields.
function leafFields(node: unknown, prefix = ""): string[] {
  const properties = (node as { properties?: Record<string, unknown> }).properties;
  if (properties === undefined) return [prefix];
  return Object.entries(properties).flatMap(([name, child]) =>
    leafFields(child, prefix === "" ? name : `${prefix}.${name}`),
  );
}

test("every field in the schema has a row in the doc's table, and no row is for anything else", () => {
  const doc = readFileSync(new URL("../docs/manifest.md", import.meta.url), "utf8");
  const rows = [...doc.matchAll(/^\| `([a-z_.]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), leafFields(schema).sort());
});

test("a manifest for another schema version is refused before anything else", () => {
  assert.deepEqual(errorsFor((t) => t.replace("version: 0", "version: 1") + "new_field: 1\n"), [
    "version: this Keelson reads manifest version 0 only, and this manifest says 1",
  ]);
  assert.deepEqual(errorsFor((t) => t.replace("version: 0", 'version: "0"')), [
    'version: this Keelson reads manifest version 0 only, and this manifest says "0"',
  ]);
  assert.deepEqual(errorsFor((t) => t.replace("version: 0\n", "")), ["version: required"]);
});

test("a manifest that refers to itself is refused, not crashed on", () => {
  assert.deepEqual(validateManifest("version: &v [*v]\n", "0.1.0"), {
    ok: false,
    errors: ["version: this Keelson reads manifest version 0 only, and this manifest says a value that can't be shown as JSON"],
  });
  assert.deepEqual(errorsFor((t) => t + "agent: &a\n  mcp: [*a]\n"), ["agent.mcp[0]: contains itself"]);
});

test("a Keelson outside the manifest's range is refused", () => {
  assert.deepEqual(errorsFor((t) => t, "0.0.9"), ["keelson: needs Keelson >=0.1, and this is Keelson 0.0.9"]);
  assert.deepEqual(errorsFor((t) => t.replace(">=0.1", ">=0.1 <1"), "1.0.0"), [
    "keelson: needs Keelson <1, and this is Keelson 1.0.0",
  ]);
  assert.deepEqual(errorsFor((t) => t.replace(">=0.1", ">=0.1 <1"), "0.5.0"), []);
});

test("a range Keelson can't read is one error, with what's expected", () => {
  const errors = errorsFor((t) => t.replace(">=0.1", "^0.1"));
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /^keelson: not valid\. Expected: comparators/);
  // Unquoted, YAML reads 0.1 as a number.
  assert.deepEqual(errorsFor((t) => t.replace('">=0.1"', "0.1")), ["keelson: must be string"]);
});

test("unknown fields are refused at every level", () => {
  assert.deepEqual(errorsFor((t) => t + "colour: blue\n"), ["colour: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "limits:\n  cpus: 4\n"), ["limits.cpus: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "limits:\n  run:\n    max_turn: 4\n"), ["limits.run.max_turn: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "__proto__:\n  policy: x\n"), ["__proto__: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "constructor: x\n"), ["constructor: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "123: x\n"), ["123: unknown field"]);
  assert.deepEqual(errorsFor((t) => t + "'': x\n"), ['"": unknown field']);
  assert.deepEqual(errorsFor((t) => t.replace("version: 0", "version: .nan")), [
    "version: this Keelson reads manifest version 0 only, and this manifest says NaN",
  ]);
  assert.deepEqual(errorsFor((t) => t + "network:\n  egress_allow: [a1.example.com, xn--p1ai.xn--p1ai]\n"), []);
});

test("missing required fields are each named", () => {
  assert.deepEqual(errorsFor(() => "version: 0\n"), [
    "keelson: required",
    "project: required",
    "runtime: required",
    "image: required",
  ]);
  assert.deepEqual(errorsFor((t) => t.replace("  name: sample\n", "")), ["project.name: required"]);
  assert.deepEqual(errorsFor((t) => t + "test_env:\n  seed: npm run seed\n"), ["test_env.compose: required"]);
});

test("values of the wrong shape are refused with the field's path", () => {
  const cases: [string, RegExp][] = [
    ["limits:\n  cpu: 0\n", /^limits\.cpu: must be > 0$/],
    ["limits:\n  memory: 4gb\n", /^limits\.memory: not valid\. Expected: a whole number of mebibytes/],
    ["limits:\n  idle_timeout: 2 hours\n", /^limits\.idle_timeout: not valid\. Expected: a whole number of seconds/],
    ["limits:\n  run:\n    max_turns: 1.5\n", /^limits\.run\.max_turns: must be integer$/],
    ["limits:\n  budget:\n    pause_usd: -1\n", /^limits\.budget\.pause_usd: must be > 0$/],
    ["network:\n  egress_allow:\n    - ok.example.com\n    - https://example.com\n", /^network\.egress_allow\[1\]: not valid\. Expected: a lowercase domain/],
    ["network:\n  egress_allow:\n    - '*.example.com'\n", /^network\.egress_allow\[0\]: not valid/],
    ["network:\n  egress_allow:\n    - 10.0.0.1:80\n", /^network\.egress_allow\[0\]: not valid/],
    ["network:\n  egress_allow:\n    - 169.254.169.254\n", /^network\.egress_allow\[0\]: not valid/],
    ["network:\n  egress_allow:\n    - example.123\n", /^network\.egress_allow\[0\]: not valid/],
    ["test_env:\n  compose: c.yml\n  preview_port: 70000\n", /^test_env\.preview_port: must be <= 65535$/],
    ["agent:\n  plugins:\n    enabled:\n      - kit-dev\n", /^agent\.plugins\.enabled\[0\]: not valid\. Expected: <plugin>@<marketplace>$/],
    ["tracker:\n  kind: jira\n", /^tracker\.kind: must be one of \["github-issues"\]$/],
    ["image: node\n", /^image: must be object$/],
  ];
  for (const [extra, expected] of cases) {
    // The last case replaces MINIMAL's own image block.
    const errors = errorsFor((t) => (extra.startsWith("image:") ? t.replace(/image:\n  base: .*\n/, extra) : t + extra));
    assert.equal(errors.length, 1, `${JSON.stringify(extra)} gave ${JSON.stringify(errors)}`);
    assert.match(errors[0] ?? "", expected);
  }
  assert.deepEqual(errorsFor((t) => t.replace("runtime: claude-code", "runtime: other")), [
    'runtime: must be one of ["claude-code"]',
  ]);
  assert.match(errorsFor((t) => t.replace("name: sample", "name: My_App"))[0] ?? "", /^project\.name: not valid/);
});

// Every length and range limit in the schema, found by walking it, so one added later
// is checked too: the last value it accepts is valid, and the first it refuses is one
// error at that field.
test("every length and range limit in the schema holds at its edge", () => {
  const doc = readFileSync(new URL("../docs/manifest.md", import.meta.url), "utf8");
  const example = validateManifest(yamlBlocks(doc)[0] ?? "", pkg.version);
  assert.ok(example.ok);
  // Every field present, less the budget, which compares its two fields.
  const base = JSON.parse(JSON.stringify(example.manifest)) as Record<string, unknown>;
  delete (base["limits"] as Record<string, unknown>)["budget"];
  // A domain name is at most 253 characters, in labels of at most 63.
  const domain = (lastLabel: number) => `${"a".repeat(63)}.`.repeat(3) + "a".repeat(lastLabel);
  assert.equal(domain(61).length, 253);
  const edges = schemaEdges(schema).map((e) =>
    printed(e.path) === "network.egress_allow[0]" && e.rule === "maxLength"
      ? { ...e, accepted: domain(61), refused: domain(62) }
      : e,
  );
  // The limits this version of the manifest sets. A change here is a contract change.
  assert.deepEqual(described(edges), [
    "agent.context_budget_tokens maximum 9007199254740991",
    "agent.context_budget_tokens minimum 1",
    "agent.mcp[0] minLength 1",
    "github.repository_id maximum 9007199254740991",
    "github.repository_id minimum 1",
    "image.base minLength 1",
    "image.registry minLength 1",
    "image.setup[0] minLength 1",
    "image.setup_inputs[0] minLength 1",
    "limits.budget.pause_usd exclusiveMinimum 0",
    "limits.budget.warn_usd exclusiveMinimum 0",
    "limits.cpu exclusiveMinimum 0",
    "limits.run.max_turns maximum 9007199254740991",
    "limits.run.max_turns minimum 1",
    "network.egress_allow[0] maxLength 253",
    "policy minLength 1",
    "project.base_branch minLength 1",
    "test_env.compose minLength 1",
    "test_env.preview_port maximum 65535",
    "test_env.preview_port minimum 1",
    "test_env.ready_check minLength 1",
    "test_env.seed minLength 1",
  ]);
  for (const { path, rule, accepted, refused } of edges) {
    const name = `${printed(path)} ${rule}`;
    // JSON is YAML 1.2, so the changed manifest goes through the real parser.
    const ok = validateManifest(JSON.stringify(withValue(base, path, accepted)), pkg.version);
    assert.deepEqual(ok.ok ? [] : ok.errors, [], `${name} accepts ${show(accepted)}`);
    const bad = validateManifest(JSON.stringify(withValue(base, path, refused)), pkg.version);
    const errors = bad.ok ? [] : bad.errors;
    assert.equal(errors.length, 1, `${name} refuses ${show(refused)}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0]?.startsWith(`${printed(path)}: must`), `${name}: ${errors[0]}`);
  }
});

// Each pattern the schema sets, at a value it accepts and a near one it refuses.
test("each pattern in the schema holds at its edge", () => {
  const cases: [string, string, RegExp][] = [
    ["limits:\n  idle_timeout: 1s\n", "limits:\n  idle_timeout: 0s\n", /^limits\.idle_timeout: not valid\. Expected: a whole number/],
    ["limits:\n  memory: 1m\n", "limits:\n  memory: 0g\n", /^limits\.memory: not valid\. Expected: a whole number/],
    // At most six digits, a bound for sanity. It isn't a timer's: a Node timer holds
    // 2^31 - 1 ms (about 24.8 days), and the steps that read a duration allow for that.
    ["limits:\n  max_lifetime: 999999h\n", "limits:\n  max_lifetime: 1000000h\n", /^limits\.max_lifetime: not valid\. Expected: a whole number/],
    ["limits:\n  memory: 999999m\n", "limits:\n  memory: 1000000m\n", /^limits\.memory: not valid\. Expected: a whole number/],
    [
      "agent:\n  plugins:\n    marketplaces:\n      - github: owner/repo\n",
      "agent:\n  plugins:\n    marketplaces:\n      - github: https://github.com/owner/repo\n",
      /^agent\.plugins\.marketplaces\[0\]\.github: not valid\. Expected: a GitHub repository/,
    ],
    [`github:\n  app_client_id: Iv${"a".repeat(10)}\n`, `github:\n  app_client_id: Iv${"a".repeat(9)}\n`, /^github\.app_client_id: not valid/],
    [`github:\n  app_client_id: Iv${"a".repeat(40)}\n`, `github:\n  app_client_id: Iv${"a".repeat(41)}\n`, /^github\.app_client_id: not valid/],
  ];
  for (const [accepted, refused, expected] of cases) {
    assert.deepEqual(errorsFor((t) => t + accepted), [], accepted);
    const errors = errorsFor((t) => t + refused);
    assert.equal(errors.length, 1, `${JSON.stringify(refused)} gave ${JSON.stringify(errors)}`);
    assert.match(errors[0] ?? "", expected);
  }
  assert.deepEqual(errorsFor((t) => t.replace("name: sample", `name: ${"a".repeat(63)}`)), []);
  assert.match(errorsFor((t) => t.replace("name: sample", `name: ${"a".repeat(64)}`))[0] ?? "", /^project\.name: not valid/);
});

test("agent.model.endpoint is the provider's own or an address with no credential in it, and the error doesn't repeat it", () => {
  const endpoint = (value: string) => errorsFor((t) => `${t}agent:\n  model:\n    endpoint: ${JSON.stringify(value)}\n`);
  for (const value of ["default", "https://gateway.example", "https://gateway.example:8443/anthropic/v2", "http://127.0.0.1:9100", "http://localhost/v", "http://[::1]:9100", "https://Gateway.example:443/v1", "https://10.0.0.5:8443", "https://gateway.example:65535"]) assert.deepEqual(endpoint(value), [], value);
  for (const value of [
    "https://user:s3cret@gateway.example", "https://s3cret@gateway.example", "https://gateway.example/?key=s3cret", "https://gateway.example/#s3cret",
    "https://gateway.example/a s3cret", "gateway.example", "http://gateway.example", "http://127.0.0.1.gateway.example", "http://127.0.0.1:9100@gateway.example", "http://localhost.gateway.example/v", "http://gateway.example/127.0.0.1", "https://api.anthropi\u0441.com", "https://api.anthropic.com%2eevil.example", "https://gateway.example\u0001", "https://gateway.example/\u00e9", "http://gateway.example:80/localhost:9100", "ftp://gateway.example", "Default", "HTTPS://gateway.example", "https://", " default",
    // No host, a port there isn't, and numbers that a machine reads as another address.
    "https:///gateway.example", "https:///", "https://:443", "https://a:b:c", "https://gateway.example:", "https://gateway.example:65536", "https://2130706433", "https://127.1", "https://0x7f.0.0.1", "http://127.0.0.1:99999",
  ]) {
    const errors = endpoint(value);
    assert.equal(errors.length, 1, value);
    assert.match(errors[0] ?? "", /^agent\.model\.endpoint: not valid\. Expected: "default", or an https:\/\/ address/, value);
    assert.ok(!errors[0]?.includes("s3cret"), value);
  }
});

test("a project.repo that holds a credential is refused, and the error doesn't repeat it", () => {
  const repo = (url: string) => errorsFor((t) => t.replace(/^ {2}repo: .*$/m, `  repo: ${JSON.stringify(url)}`));
  for (const url of [
    "https://user:s3cret@github.com/example/sample", "https://s3cret@github.com/example/sample",
    "HTTPS://s3cret@github.com/example/sample", "http://:s3cret@example.com/x", "ssh://git:s3cret@example.com/x",
    "https://example.com/x.git?private_token=s3cret", "https://example.com/x#s3cret", " https://user:s3cret@example.com/x",
    "https://example.com/x s3cret", "https://github.com/example/sample?token=s3cret", "https://github.com/example/sample#s3cret",
    "https://github.com:s3cret@example.com/example/sample",
  ]) {
    const errors = repo(url);
    assert.equal(errors.length, 1, `${url}: ${JSON.stringify(errors)}`);
    assert.match(errors[0] ?? "", /^project\.repo: not valid\. Expected: a repository on GitHub, as https:\/\/github\.com\/<owner>\/<name>/);
    assert.ok(!errors[0]?.includes("s3cret"), errors[0]);
  }
});

test("project.repo is one repository on GitHub, written one way", () => {
  const repo = (url: string) => errorsFor((t) => t.replace(/^ {2}repo: .*$/m, `  repo: ${JSON.stringify(url)}`));
  for (const url of [
    "https://github.com/example/sample", "https://github.com/example/sample.git", "https://github.com/example/sample/", "https://github.com/Example-1/a.b_c-d",
    `https://github.com/${"a".repeat(39)}/${"b".repeat(100)}`,
    // A managed user's account: GitHub joins the name and the enterprise's with "_".
    "https://github.com/mona_acme/sample",
  ]) assert.deepEqual(repo(url), [], url);
  for (const url of [
    // Another host, another way there, or a name the broker would read as another host.
    "https://gitlab.com/example/sample", "https://example.com/@scope/app", "git@github.com:example/sample.git", "ssh://git@github.com/example/sample", "http://github.com/example/sample",
    "/a/path", "https://github.com.example/a/b", "https://githubxcom/example/sample", "https://GitHub.com/example/sample", "https://www.github.com/example/sample", "https://api.github.com/repos/example/sample",
    // Not one repository.
    "https://github.com/example", "https://github.com/example/", "https://github.com/example/sample/tree/main", "https://github.com//sample", "https://github.com/example/sample//",
    // Not names GitHub gives.
    "https://github.com/-example/sample", "https://github.com/_example/sample", "https://github.com/example/..", "https://github.com/example/.", "https://github.com/example/.git",
    "https://github.com/example/sam%70le", "https://github.com/example/s\u0430mple", `https://github.com/${"a".repeat(40)}/sample`, `https://github.com/example/${"b".repeat(101)}`,
  ]) {
    const errors = repo(url);
    assert.equal(errors.length, 1, `${url}: ${JSON.stringify(errors)}`);
    assert.match(errors[0] ?? "", /^project\.repo: not valid\. Expected: a repository on GitHub/, url);
  }
});

test("github.app_client_id is a GitHub App's client ID, and never a secret", () => {
  const id = (value: string) => errorsFor((t) => `${t}github:\n  app_client_id: ${JSON.stringify(value)}\n`);
  for (const value of ["Iv1.0123456789abcdef", "Iv23liAbCdEfGhIjKlMnOp"]) assert.deepEqual(id(value), [], value);
  // An OAuth app's ID, a secret, a private key's start, an app's numeric ID, and odd characters.
  for (const value of ["Ov23liAbCdEfGhIjKlMnOp", "0123456789abcdef0123", "ghs_0123456789abcdefghij0123456789abcdef", "-----BEGIN RSA PRIVATE KEY-----", "123456", "Iv1.", "Iv1.0123 456789abcdef", `Iv1.${"a".repeat(60)}`, "iv1.0123456789abcdef"]) {
    const errors = id(value);
    assert.equal(errors.length, 1, value);
    assert.match(errors[0] ?? "", /^github\.app_client_id: not valid\. Expected: a GitHub App's client ID, which starts with Iv/, value);
  }
  assert.match(errorsFor((t) => `${t}github:\n  app_client_id: Iv1.0123456789abcdef\n  client_secret: x\n`)[0] ?? "", /^github\.client_secret: unknown field/);
  assert.match(errorsFor((t) => `${t}github: {}\n`)[0] ?? "", /^github\.app_client_id: required/);
});

test("github.repository_id is the repository's number on GitHub, as a whole number", () => {
  const id = (value: string) => errorsFor((t) => `${t}github:\n  app_client_id: Iv1.0123456789abcdef\n  repository_id: ${value}\n`);
  for (const value of ["1", "1296269", "9007199254740991"]) assert.deepEqual(id(value), [], value);
  for (const value of ["0", "-5", "1.5", '"1296269"', "9007199254740992", "example/sample", "null"]) {
    const errors = id(value);
    assert.equal(errors.length, 1, value);
    assert.match(errors[0] ?? "", /^github\.repository_id: /, value);
  }
  const read = validateManifest(`${MINIMAL}github:\n  app_client_id: Iv1.0123456789abcdef\n  repository_id: 1296269\n`, "0.1.0");
  assert.equal(read.ok && read.manifest.github?.repository_id, 1296269);
  // It names no app, so it doesn't stand alone.
  assert.match(errorsFor((t) => `${t}github:\n  repository_id: 1\n`)[0] ?? "", /^github\.app_client_id: required/);
});

test("errors hold no control character from the file, for any caller", () => {
  const esc = String.fromCodePoint(0x1b);
  const r = validateManifest(MINIMAL + `x: !<a${esc}[31mred> 1\n`, "0.1.0");
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : (r.errors[0] ?? ""), /^YAML: Unresolved tag: a\\u001b\[31mred/);
  // An alias spelt with a real backslash reads differently from one holding ESC.
  const bs = String.fromCodePoint(92);
  const spelt = validateManifest(MINIMAL + `x: *a${bs}u001bb\n`, "0.1.0");
  const real = validateManifest(MINIMAL + `x: *a${esc}b\n`, "0.1.0");
  assert.notDeepEqual(spelt, real);
});

test("a warning at or above the pause limit is refused", () => {
  assert.deepEqual(errorsFor((t) => t + "limits:\n  budget:\n    warn_usd: 10\n    pause_usd: 10\n"), [
    "limits.budget.warn_usd: must be less than limits.budget.pause_usd",
  ]);
  assert.deepEqual(errorsFor((t) => t + "limits:\n  budget:\n    warn_usd: 5\n"), []);
});

test("YAML that can't be read, or that the parser had to guess at, is refused", () => {
  const cases: [string, RegExp][] = [
    ["version: 0\nversion: 0\n", /^YAML: Map keys must be unique/],
    ["version: [0\n", /^YAML: /],
    [MINIMAL + "policy: !!js/function 'x'\n", /^YAML: Unresolved tag/],
    [MINIMAL + "---\nversion: 0\n", /^YAML: /],
    // toJS throws on these two, after parsing reported nothing.
    [MINIMAL + "policy: *shared\n", /^YAML: Unresolved alias/],
    [`a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\n${MINIMAL}`, /^YAML: Excessive alias count/],
    // YAML 1.1 reads the same text differently: dates, sets, yes and no.
    // A list or a mapping as a key has no JSON form, and the parser would make one up.
    [MINIMAL + "? [a, b]\n: x\n", /^YAML: a key must be text, a number or true\/false, at line 9/],
    [MINIMAL + "limits:\n  ? {a: 1}\n  : x\n", /^YAML: a key must be text, a number or true\/false, at line 10/],
    [MINIMAL + "x: &k cpu\nlimits:\n  *k : 1\n", /^YAML: a key must be text, a number or true\/false, at line 11/],
    // A tag can make a scalar key into bytes, which the parser turns into text: this
    // one decodes to "runtime" and would stand in for that field.
    [MINIMAL.replace("runtime:", "!!binary cnVudGltZQ==:"), /^YAML: a key must be text, a number or true\/false, at line 6/],
    // A null key would become the empty one.
    [MINIMAL + "~: x\n", /^YAML: a key must be text, a number or true\/false, at line 9/],
    // Keys the parser sees as different (a number and a string) but that become one
    // key once read as text: the second would replace the first without a word.
    [MINIMAL + '1: a\n"1": b\n', /^YAML: the key "1" appears twice once keys are text, at line 10/],
    [MINIMAL + 'limits:\n  true: 1\n  "true": 2\n', /^YAML: the key "true" appears twice once keys are text, at line 11/],
    ["%YAML 1.1\n---\n" + MINIMAL, /^YAML: only YAML 1\.2 is read/],
    ["%YAML 1.1\n---\n" + MINIMAL + "agent: 2001-12-14\n", /^YAML: only YAML 1\.2 is read/],
    ["%YAML 1.1\n---\n" + MINIMAL + "limits: !!set {}\n", /^YAML: only YAML 1\.2 is read/],
  ];
  for (const [text, expected] of cases) {
    const r = validateManifest(text, "0.1.0");
    assert.equal(r.ok, false, JSON.stringify(text));
    assert.match(r.ok ? "" : (r.errors[0] ?? ""), expected);
  }
  assert.deepEqual(validateManifest("%YAML 1.2\n---\n" + MINIMAL, "0.1.0").ok, true);
  for (const text of ["", "- a\n- b\n", "just text\n", "null\n"]) {
    assert.deepEqual(validateManifest(text, "0.1.0"), {
      ok: false,
      errors: ["the manifest must be a YAML mapping of fields"],
    });
  }
});
