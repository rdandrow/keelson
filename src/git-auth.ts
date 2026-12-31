// How a Git command, and a build that clones, are given the owner's GitHub token for one
// repository (plan step 1.5). The token goes in a variable of the command's own, never
// in an argument, which anyone on the machine can read, and never in a file.
import { Failure } from "./tools.ts";

// The variable a build reads its secret from.
export const SECRET_VARIABLE = "KEELSON_GIT_TOKEN";

function check(token: string): void {
  // One that held a line break would add a header of its own.
  if (!/^[A-Za-z0-9_]{1,255}$/.test(token)) throw new Failure("the GitHub token isn't one a Git request can carry");
}

// Variables for every Git command that reads a repository for Keelson: it asks no
// question, by a terminal or by a program, and reads none of the user's or the
// machine's Git settings, so none of their sign-ins, helpers or rewritten addresses
// (the empty value clears helpers set any other way). What Git can read is then what a
// build's clone can, which has none of those, and a private repository is read with
// Keelson's own sign-in or not at all. A proxy is still taken from the environment.
// Not covered: a ~/.netrc, which Git's HTTP library reads by itself.
export const GIT_ALONE: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  // Set and empty, it also keeps Git from SSH_ASKPASS (a test shows both).
  GIT_ASKPASS: "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "",
};

// The same, and they make it send the token to the repository at `url`:
// not to another repository on the same host, or to where a redirect leads on another.
// GitHub takes a sign-in's token as the password of the user x-access-token.
export function gitAuth(url: string, token: string): Record<string, string> {
  check(token);
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const repository = url.replace(/\/+$/, "").replace(/\.git$/, "");
  // Both spellings: Git matches a URL by whole parts of its path.
  return {
    ...GIT_ALONE,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_1: `http.${repository}.extraheader`,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
    GIT_CONFIG_KEY_2: `http.${repository}.git.extraheader`,
    GIT_CONFIG_VALUE_2: `Authorization: Basic ${basic}`,
  };
}

// Arguments and variables for `docker buildx build`, which give the builder the token for
// Git sources on the host of `url`. It is a build secret: no layer, argument or label of
// the image holds it (docs.docker.com/build/building/secrets, "Git authentication for
// remote contexts").
export function secretFor(url: string, token: string): { args: string[]; env: Record<string, string> } {
  check(token);
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    host = "";
  }
  if (!/^[A-Za-z0-9.-]+(:[0-9]+)?$/.test(host)) throw new Failure("the repository's address names no host to sign in to");
  return { args: ["--secret", `id=GIT_AUTH_TOKEN.${host},env=${SECRET_VARIABLE}`], env: { [SECRET_VARIABLE]: token } };
}
