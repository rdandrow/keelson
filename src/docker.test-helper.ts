// What the tests that need a real Docker share: whether they run, cleaning up the images
// they made, and looking into an instance.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Platform } from "./lock.ts";

// A program that isn't installed gives no output at all, not empty text.
export const sh = (command: string, args: string[], cwd?: string, input?: string) => {
  const r = spawnSync(command, args, { encoding: "utf8", cwd, input, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

// scripts/pre-push.test.ts runs check.sh, and so every test, several times over in
// throwaway clones. Those runs skip these files: they would build the same images at
// the same time under the same names, and the run that started them builds them anyway.
const nested = process.env["KEELSON_NESTED_CHECK"] === "1";
export const docker = sh("docker", ["version", "--format", "{{.Server.Arch}}"]);
// keelson build refuses a Docker without the containerd image store.
export const store = docker.status === 0 ? sh("docker", ["info", "--format", "{{json .DriverStatus}}"]) : docker;
export const dockerRuns = docker.status === 0 && store.stdout.includes("io.containerd.snapshotter");
// On CI's Linux runner, where Docker always is, a missing Docker fails the tests.
const mustRun = !nested && process.env["CI"] !== undefined && process.platform === "linux";
export const skip = nested ? "a nested check doesn't build images" : !dockerRuns && !mustRun && "Docker isn't running with the containerd image store";
export const platform: Platform = docker.stdout.trim() === "amd64" ? "linux/amd64" : "linux/arm64";

// The tags on this machine for a local image name. A test removes the ones it added.
export const tagsOf = (name: string) => sh("docker", ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", name]).stdout.split("\n").filter(Boolean);
export const removeNew = (name: string, before: string[]) => {
  const added = tagsOf(name).filter((tag) => !before.includes(tag));
  if (added.length > 0) sh("docker", ["image", "rm", "-f", ...added]);
};

// Docker Hub limits how many images a machine with no sign-in may ask for in six
// hours, and every build asks for the two base images. Off CI, a build refused for
// that reason says nothing about the code.
export const rateLimited = (r: { status: number | null; stderr: string }) => r.status !== 0 && !mustRun && r.stderr.includes("429 Too Many Requests");
export const RATE_LIMIT = "Docker Hub's rate limit was reached: run it again later, or sign in with docker login";

// Runs a script in a part of an instance.
export const inPart = (id: string, part: string, script: string) => {
  const r = sh("docker", ["exec", `keelson-${id}-${part}`, "sh", "-c", script]);
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};

// Starts the stand-in for the model in an instance, and points Claude Code at it by its
// user settings: an attached session takes no address from its own environment.
export function withModel(id: string): void {
  const stub = readFileSync(new URL("./model-stub.test-helper.ts", import.meta.url), "utf8");
  const env = { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9100", ANTHROPIC_AUTH_TOKEN: "placeholder" } };
  assert.equal(sh("docker", ["exec", "-i", `keelson-${id}-agent`, "sh", "-c", "cat > /tmp/stub.ts"], undefined, stub).status, 0);
  sh("docker", ["exec", "-d", `keelson-${id}-agent`, "node", "/tmp/stub.ts", "9100"]);
  const r = inPart(id, "agent", `echo '${JSON.stringify(env)}' > ~/.claude/settings.json; for i in $(seq 50); do node -e 'fetch("http://127.0.0.1:9100").then(()=>0,()=>process.exit(1))' && exit 0; sleep 0.1; done; exit 1`);
  assert.equal(r.code, 0, r.err);
}
