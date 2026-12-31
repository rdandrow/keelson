// The Docker commands behind each backend call, with a stand-in for Docker. What
// Docker does with them is tested in lifecycle.docker.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Labels } from "./backend.ts";
import { dockerBackend } from "./docker-backend.ts";
import { Failure, type ExecOptions, type ExecResult, type Tools } from "./tools.ts";

const LABELS: Labels = {
  instance: "sample-1", owner: "someone", ownerId: "7", project: "sample", repo: "https://github.com/example/sample", commit: "c0", created: "2026-01-01T00:00:00Z", version: "0.1.0",
  runMaxTurns: "100", runMaxTime: "1h", githubApp: "", githubRepository: "",
};
const SPEC = { labels: LABELS, image: "i:t@sha256:1", keeper: "k:t@sha256:2", cpu: 1.5, memory: "512m", command: ["/first", "a b", "c"], env: { A: "1", B: "x y" }, keeperEnv: { KEELSON_REPO: "https://github.com/example/sample" }, mount: { source: '/s,t"e/x', target: "/in", user: "501:20" } };

function docker(answer: (args: readonly string[]) => Partial<ExecResult> | undefined = () => undefined) {
  const calls: { args: readonly string[]; options: ExecOptions }[] = [];
  const tools: Tools = {
    async exec(command, args, options = {}) {
      assert.equal(command, "docker");
      calls.push({ args, options });
      return { code: 0, stdout: "", stderr: "", ...answer(args) };
    },
    fetchText: async () => "",
    log() {},
  };
  return { backend: dockerBackend(tools), calls, lines: () => calls.map((c) => c.args.join(" ")) };
}
const failure = (pattern: RegExp) => (e: unknown) => e instanceof Failure && pattern.test(e.message);

test("create makes three networks, only the keeper's leading outside, then the keeper and the agent's container", async () => {
  const d = docker();
  await d.backend.create(SPEC);
  const plain = d.calls.map(({ args }) => args.filter((a, i) => a !== "--label" && args[i - 1] !== "--label").join(" "));
  assert.deepEqual(plain, [
    "network create --internal keelson-sample-1-agent",
    "network create --internal keelson-sample-1-services",
    "network create keelson-sample-1-outside",
    "container create --pull never --init --name keelson-sample-1-keeper --restart on-failure --network keelson-sample-1-outside --env KEELSON_INSTANCE=sample-1 --env KEELSON_OWNER=someone --env KEELSON_REPO=https://github.com/example/sample --memory 512m --memory-swap 512m --user 501:20 --mount type=bind,\"source=/s,t\"\"e/x\",target=/in k:t@sha256:2",
    "network connect --alias keeper keelson-sample-1-agent keelson-sample-1-keeper",
    "container create --pull never --init --name keelson-sample-1-agent --restart no --network keelson-sample-1-agent --cpus 1.5 --memory 512m --memory-swap 512m --env A=1 --env B=x y --entrypoint /first i:t@sha256:1 a b c",
    "network connect keelson-sample-1-services keelson-sample-1-agent",
  ]);
  // Every object it makes carries the whole set of labels.
  for (const { args } of d.calls.filter((c) => c.args[1] === "create")) {
    for (const label of ["instance=sample-1", "owner=someone", "owner_id=7", "project=sample", "repo=https://github.com/example/sample", "commit=c0", "created=2026-01-01T00:00:00Z", "version=0.1.0", "run_max_turns=100", "run_max_time=1h"]) {
      assert.ok(args.includes(`keelson.${label}`), `${label} in ${args.join(" ")}`);
    }
  }
});

test("a create that fails at any command removes what it made and says what failed", async () => {
  const whole = docker();
  await whole.backend.create(SPEC);
  for (const [i] of whole.calls.entries()) {
    let n = 0;
    const d = docker(() => (n++ === i ? { code: 1, stderr: "no room\nmore" } : undefined));
    await assert.rejects(d.backend.create(SPEC), failure(/^can't (make|connect) .*: no room$/));
    assert.match(d.lines()[i + 1] ?? "", /^container ls --all --quiet --no-trunc --filter label=keelson\.instance=sample-1$/);
  }
});

test("destroy removes every kind of object with the instance's label, and says what it couldn't", async () => {
  const there = new Map([["container", "c1\nc2"], ["network", "n1"], ["image", "i1\ni1"]]);
  const stuck = new Set<string>();
  const d = docker(([kind, verb]) => {
    if (verb === "ls") return { stdout: there.get(kind as string) ?? "" };
    if (stuck.has(kind as string)) return { code: 1, stderr: "in use" };
    there.delete(kind as string);
    return {};
  });
  stuck.add("network");
  await assert.rejects(d.backend.destroy("sample-1"), failure(/^couldn't remove all of sample-1: 1 network\(s\) \(in use\)$/));
  // The rest is removed all the same.
  assert.deepEqual([...there.keys()], ["network"]);
  stuck.clear();
  await d.backend.destroy("sample-1");
  assert.deepEqual(d.lines().filter((l) => / rm /.test(l)), [
    "container rm --force --volumes c1 c2", "network rm n1", "image rm --force i1", "network rm n1",
  ]);
  assert.ok(d.lines().filter((l) => / ls /.test(l)).every((l) => l.endsWith("--filter label=keelson.instance=sample-1")));
});

test("list builds groups from labels and states, leftovers of a broken up included", async () => {
  const labels = (id: string, created: string, part?: string) => ({
    "keelson.instance": id, "keelson.owner": "o", "keelson.owner_id": "7", "keelson.project": "p", "keelson.repo": "r", "keelson.commit": "c", "keelson.created": created, "keelson.version": "v", "keelson.run_max_turns": "3", "keelson.run_max_time": "1h",
    ...(part === undefined ? {} : { "keelson.part": part }),
  });
  const container = (id: string, created: string, part: string, Status: string) => ({ Config: { Labels: labels(id, created, part) }, State: { Status } });
  const objects: Record<string, object[]> = {
    container: [
      container("b", "2026-02", "agent", "exited"), container("b", "2026-02", "keeper", "running"),
      container("a", "2026-01", "agent", "a state nobody has heard of"), container("a", "2026-01", "keeper", "restarting"),
    ],
    network: [{ Labels: labels("a", "2026-01") }, { Labels: labels("only-a-network", "2026-03") }],
    image: [{ Config: { Labels: labels("only-an-image", "2026-04") } }],
  };
  // One was removed between the two commands: inspect fails and prints the others.
  const d = docker(([kind, verb]) => (verb === "ls" ? { stdout: "x\ny" } : { code: 1, stderr: "Error response from daemon: No such container: y\n", stdout: JSON.stringify(objects[kind as string]) }));
  const groups = await d.backend.list();
  assert.deepEqual(groups.map((g) => [g.labels.instance, g.parts.agent, g.parts.keeper]), [
    ["a", "paused", "restarting"], ["b", "stopped", "running"], ["only-a-network", "missing", "missing"], ["only-an-image", "missing", "missing"],
  ]);
  assert.deepEqual(groups[0]?.labels, { instance: "a", owner: "o", ownerId: "7", project: "p", repo: "r", commit: "c", created: "2026-01", version: "v", runMaxTurns: "3", runMaxTime: "1h", githubApp: "", githubRepository: "" });
  assert.deepEqual(await docker().backend.list(), []);
  // With nothing printed because Docker went away, there isn't "no instance".
  const noSocket = "failed to connect to the docker API at unix:///x.sock; check if the path is correct and if the daemon is running: dial unix /x.sock: connect: no such file or directory";
  for (const stderr of ["Cannot connect to the Docker daemon", noSocket, "dial tcp: lookup x: no such host", "", "No such object: x\nCannot connect to the Docker daemon"]) {
    await assert.rejects(docker(([, verb]) => (verb === "ls" ? { stdout: "x" } : { code: 1, stdout: "[]", stderr })).backend.list(), failure(/can't read the instances/));
  }
  for (const stderr of ["Error response from daemon: No such container: x\n", "Error response from daemon: network x not found\n", "Error response from daemon: No such image: x:latest\n"]) {
    assert.deepEqual(await docker(([, verb]) => (verb === "ls" ? { stdout: "x" } : { code: 1, stdout: "[]", stderr })).backend.list(), []);
  }
  await assert.rejects(docker(([, verb]) => (verb === "ls" ? { stdout: "x" } : { stdout: "not json" })).backend.list(), failure(/can't be read/));
  await assert.rejects(docker(() => ({ code: 1, stderr: "Cannot connect to the Docker daemon" })).backend.list(), failure(/Cannot connect/));
});

test("a command's input goes to its standard input, and never into its arguments", async () => {
  const d = docker(() => ({ stdout: "out", code: 4 }));
  assert.deepEqual(await d.backend.exec("sample-1", "keeper", ["node", "x"], "SECRET"), { code: 4, stdout: "out", stderr: "" });
  await d.backend.exec("sample-1", "agent", ["ls"]);
  assert.deepEqual(d.lines(), ["container exec --interactive keelson-sample-1-keeper node x", "container exec keelson-sample-1-agent ls"]);
  assert.deepEqual(d.calls.map((c) => c.options.input), ["SECRET", undefined]);
  assert.equal(await d.backend.attach("sample-1", "agent", ["claude"]), 4);
  assert.equal(d.calls.at(-1)?.options.interactive, true);
});

test("the platform is Docker's, and one there are no images for is refused", async () => {
  assert.equal(await docker(() => ({ stdout: "linux/arm64\n" })).backend.platform(), "linux/arm64");
  await assert.rejects(docker(() => ({ stdout: "windows/amd64\n" })).backend.platform(), failure(/runs windows\/amd64/));
  // The engine's own ID, which another engine on the same machine doesn't share.
  const asked = docker(() => ({ stdout: "22c09359-0c16-4b81-9dbb-a953fbc48957\n" }));
  assert.equal(await asked.backend.engine(), "docker:22c09359-0c16-4b81-9dbb-a953fbc48957");
  assert.equal(asked.lines().at(-1), "info --format {{.ID}}");
  for (const odd of ["", "two words", "a\nb", "x".repeat(200)]) await assert.rejects(docker(() => ({ stdout: odd })).backend.engine(), failure(/Docker didn't say which engine this is/), odd);
  await assert.rejects(docker(() => ({ code: 1, stderr: "no daemon" })).backend.platform(), failure(/can't reach Docker: no daemon/));
});

test("the copy part is made from the agent's image with the group's labels, and has no network and few rights", async () => {
  const d = docker(([, verb]) => (verb === "inspect" ? { stdout: "sha256:1\n536870912\nkeelson.instance=sample-1\nkeelson.part=agent\nkeelson.project=a b\nother=x\n" } : verb === "rm" ? { code: 1, stderr: "Error response from daemon: No such container: keelson-sample-1-copy\n" } : undefined));
  await d.backend.openCopy("sample-1");
  assert.deepEqual(d.lines().slice(2), [
    "container create --pull never --init --name keelson-sample-1-copy --label keelson.instance=sample-1 --label keelson.project=a b --label keelson.part=copy --network none --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges --memory 536870912 --memory-swap 536870912 --workdir /keelson-copy --entrypoint sleep sha256:1 infinity",
    "container start keelson-sample-1-copy",
  ]);
  // An image can declare a volume, which has no label that finds it later.
  assert.ok(d.lines().includes("container rm --force --volumes keelson-sample-1-copy"));
  await assert.rejects(docker(() => ({ code: 1, stderr: "in use" })).backend.closeCopy("sample-1"), failure(/can't remove the copy of the instance's files: in use/));
});

test("a copy goes from container to container, and only a file that isn't there is told apart from a failure", async () => {
  const d = docker();
  assert.equal(await d.backend.copy("sample-1", "/workspace"), true);
  assert.deepEqual([d.lines(), d.calls[0]?.options.from], [["container cp - keelson-sample-1-copy:/keelson-copy"], { command: "docker", args: ["container", "cp", "keelson-sample-1-agent:/workspace", "-"] }]);
  assert.equal(await docker(() => ({ code: 1, stderr: "Error response from daemon: Could not find the file /x in container keelson-sample-1-agent" })).backend.copy("sample-1", "/x"), false);
  await assert.rejects(docker(() => ({ code: 1, stderr: "no space left" })).backend.copy("sample-1", "/x"), failure(/can't copy \/x out of the instance: no space left/));
});
