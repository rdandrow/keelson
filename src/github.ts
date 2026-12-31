// What signing in to GitHub takes (plan step 1.5): a GitHub App's device flow, the
// renewal of the token it gives, and the two questions asked with a new token. The
// requests are as GitHub's pages give them (docs/credentials.md, "GitHub"); what GitHub
// was seen to do is in that page's trials.
//
// Nothing GitHub answers is repeated in an error: an answer can hold a token. An answer
// is read for the fields named here and refused when one isn't as documented.
import type { Repo } from "./broker.ts";
import type { Owner } from "./identity.ts";
import type { Credential } from "./keeper.ts";
import { Failure } from "./tools.ts";

export interface GitHubAddresses {
  // github.com, where the sign-in and Git are.
  web: string;
  // api.github.com.
  api: string;
}

export interface DeviceCode {
  deviceCode: string;
  // What the owner types on GitHub's page.
  userCode: string;
  verificationUri: string;
  // When the code stops working, in milliseconds since 1970.
  expiresAt: number;
  // Seconds to wait between two requests for the token.
  interval: number;
}

export interface Token {
  access: Required<Credential>;
  refresh: Required<Credential>;
}

export interface GitHub {
  requestCode(clientId: string): Promise<DeviceCode>;
  // Resolves once the owner has entered the code. `repositoryId` limits the token to
  // one repository, where GitHub can apply it: the caller checks (docs/credentials.md).
  waitForToken(clientId: string, code: DeviceCode, repositoryId: number, signal?: AbortSignal): Promise<Token>;
  refresh(clientId: string, refreshToken: string): Promise<Token>;
  user(token: string): Promise<Owner>;
  // The IDs of every repository the token reaches, in order. GitHub drops a sign-in's
  // one-repository limit without a word when it can't apply it, so this is how a caller
  // knows (docs/credentials.md, "Its life"). It rejects when the list is in doubt.
  reach(token: string): Promise<number[]>;
  // undefined for a repository GitHub doesn't show the asker.
  repository(repo: Repo, token?: string): Promise<{ id: number; private: boolean } | undefined>;
}

// A sign-in GitHub no longer takes: only a new one helps.
export class SignInAgain extends Failure {
  again = true;
}

// The one page a code is entered on. An answer that names another isn't shown.
const VERIFICATION_URI = "https://github.com/login/device";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
// GitHub's codes last fifteen minutes.
const LONGEST_CODE_S = 900;
const REQUEST_MS = 30_000;
// Of a hundred each. A token meant for one repository has one page of one.
const MOST_PAGES = 20;

interface Answer {
  status: number;
  // The body as JSON, or undefined when it isn't JSON.
  json: unknown;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const seconds = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined);
const tokenText = (value: unknown): string | undefined => (typeof value === "string" && /^[A-Za-z0-9_]{20,255}$/.test(value) ? value : undefined);
// An error's code, when it is one of GitHub's words and nothing else.
const errorCode = (json: unknown): string | undefined => {
  const { error } = record(json);
  return typeof error === "string" ? (/^[a-z_]{1,40}$/.test(error) ? error : "") : undefined;
};

export function gitHub(options: { addresses: GitHubAddresses; now: () => number; sleep: (ms: number, signal?: AbortSignal) => Promise<void> }): GitHub {
  const { addresses, now, sleep } = options;

  async function ask(what: string, url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Answer> {
    let response: Response;
    try {
      // No redirect is followed: the next address would get the token.
      response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS) });
    } catch {
      throw new Failure(`GitHub couldn't be reached for ${what}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(await response.text()) as unknown;
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  }

  const form = (what: string, path: string, fields: Record<string, string>) =>
    ask(what, `${addresses.web}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  const api = (what: string, path: string, token: string | undefined) =>
    ask(what, `${addresses.api}${path}`, {
      method: "GET",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    });

  // What an error's code means for the owner, for the codes the device flow's page lists.
  function refusal(clientId: string, code: string): Failure {
    if (code === "access_denied") return new Failure("the sign-in was declined on GitHub's page");
    if (code === "expired_token") return new Failure("the code wasn't entered in time. Run the command again for a new one");
    if (code === "device_flow_disabled") return new Failure(`the GitHub App ${clientId} doesn't have the device flow turned on ("Enable Device Flow" in the app's settings)`);
    if (code === "incorrect_client_credentials") return new Failure(`GitHub doesn't know a GitHub App with the client ID ${clientId} (github.app_client_id in keelson.yaml)`);
    return new Failure(code === "" ? "GitHub refused the sign-in" : `GitHub refused the sign-in (${code})`);
  }

  function readToken(json: unknown, at: number): Token | undefined {
    const { access_token, expires_in, refresh_token, refresh_token_expires_in, token_type } = record(json);
    const [access, refresh, life, refreshLife] = [tokenText(access_token), tokenText(refresh_token), seconds(expires_in), seconds(refresh_token_expires_in)];
    if (access === undefined || refresh === undefined || life === undefined || refreshLife === undefined || token_type !== "bearer") return undefined;
    const until = (s: number) => new Date(at + s * 1000).toISOString();
    return { access: { value: access, expires_at: until(life) }, refresh: { value: refresh, expires_at: until(refreshLife) } };
  }

  return {
    async requestCode(clientId) {
      const what = "the sign-in's first request";
      const at = now();
      const r = await form(what, "/login/device/code", { client_id: clientId });
      const code = errorCode(r.json);
      if (code !== undefined) throw refusal(clientId, code);
      if (r.status !== 200) throw new Failure(`GitHub answered ${what} with ${r.status}`);
      const { device_code, user_code, verification_uri, expires_in, interval } = record(r.json);
      const life = seconds(expires_in);
      if (typeof device_code !== "string" || !/^[A-Za-z0-9_-]{8,255}$/.test(device_code) || typeof user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(user_code) || verification_uri !== VERIFICATION_URI || life === undefined) {
        throw new Failure(`GitHub's answer to ${what} isn't one Keelson knows`);
      }
      return {
        deviceCode: device_code,
        userCode: user_code,
        verificationUri: VERIFICATION_URI,
        expiresAt: at + Math.min(life, LONGEST_CODE_S) * 1000,
        interval: Math.min(60, Math.max(1, typeof interval === "number" && Number.isFinite(interval) ? Math.round(interval) : 5)),
      };
    },

    async waitForToken(clientId, code, repositoryId, signal) {
      let interval = code.interval;
      // Why the last request got no answer, if the code runs out that way.
      let trouble: string | undefined;
      const stopped = () => {
        if (signal?.aborted === true) throw new Failure("the sign-in was given up");
      };
      for (;;) {
        stopped();
        const left = code.expiresAt - now();
        if (left > 0) await sleep(Math.min(interval * 1000, left), signal);
        stopped();
        if (now() >= code.expiresAt) throw trouble === undefined ? refusal(clientId, "expired_token") : new Failure(trouble);
        const at = now();
        // One request that fails, or one answer from a server in trouble, doesn't end a
        // sign-in the owner is in the middle of: the code is good until its time is up.
        const r = await form("the sign-in", "/login/oauth/access_token", { client_id: clientId, device_code: code.deviceCode, grant_type: DEVICE_GRANT, repository_id: String(repositoryId) }).catch((e: unknown) => {
          if (e instanceof Failure) return undefined;
          throw e;
        });
        if (r === undefined || r.status >= 500) {
          trouble = r === undefined ? "GitHub couldn't be reached for the sign-in" : `GitHub answered the sign-in with ${r.status}`;
          continue;
        }
        const error = errorCode(r.json);
        if (error === "authorization_pending") continue;
        if (error === "slow_down") {
          // "adds 5 seconds to the minimum interval", and the answer may give the new one.
          const asked = seconds(record(r.json)["interval"]);
          interval = Math.min(60, asked === undefined ? interval + 5 : Math.max(asked, interval));
          continue;
        }
        if (error !== undefined) throw refusal(clientId, error);
        if (r.status !== 200) throw new Failure(`GitHub answered the sign-in with ${r.status}`);
        const token = readToken(r.json, at);
        if (token === undefined) throw new Failure(`GitHub's answer to the sign-in isn't one Keelson knows. The GitHub App must have "Expire user authorization tokens" turned on`);
        return token;
      }
    },

    async refresh(clientId, refreshToken) {
      const at = now();
      const r = await form("the renewal", "/login/oauth/access_token", { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken });
      const error = errorCode(r.json);
      if (error !== undefined) throw new SignInAgain(error === "" ? "GitHub no longer takes this sign-in" : `GitHub no longer takes this sign-in (${error})`);
      if (r.status !== 200) throw new Failure(`GitHub answered the renewal with ${r.status}`);
      const token = readToken(r.json, at);
      if (token === undefined) throw new Failure("GitHub's answer to the renewal isn't one Keelson knows");
      return token;
    },

    async user(token) {
      const what = "the question of who signed in";
      const r = await api(what, "/user", token);
      if (r.status !== 200) throw new Failure(`GitHub answered ${what} with ${r.status}`);
      const { login, id } = record(r.json);
      if (typeof login !== "string" || !/^[A-Za-z0-9_-]{1,39}$/.test(login) || seconds(id) === undefined) throw new Failure("GitHub's answer about who signed in isn't one Keelson knows");
      return { login, id: id as number };
    },

    async reach(token) {
      const what = "the question of what the sign-in reaches";
      const unclear = () => new Failure("GitHub didn't say clearly what the sign-in reaches");
      // Every page of a list, checked against the count GitHub gives with it.
      const all = async (path: string, field: string): Promise<number[]> => {
        const ids: number[] = [];
        for (let page = 1; ; page++) {
          if (page > MOST_PAGES) throw unclear();
          const r = await api(what, `${path}?per_page=100&page=${page}`, token);
          if (r.status !== 200) throw new Failure(`GitHub answered ${what} with ${r.status}`);
          const { total_count, [field]: list } = record(r.json);
          if (typeof total_count !== "number" || !Number.isSafeInteger(total_count) || total_count < 0 || !Array.isArray(list)) throw unclear();
          for (const item of list) {
            const id = seconds(record(item)["id"]);
            if (id === undefined) throw unclear();
            ids.push(id);
          }
          if (ids.length === total_count) return ids;
          if (ids.length > total_count || list.length === 0) throw unclear();
        }
      };
      const reached = new Set<number>();
      for (const installation of await all("/user/installations", "installations")) {
        for (const id of await all(`/user/installations/${installation}/repositories`, "repositories")) reached.add(id);
      }
      return [...reached].sort((a, b) => a - b);
    },

    async repository(repo, token) {
      const what = `the question of which repository ${repo.owner}/${repo.name} is`;
      const r = await api(what, `/repos/${repo.owner}/${repo.name}`, token);
      if (r.status === 404) return undefined;
      if (r.status !== 200) throw new Failure(`GitHub answered ${what} with ${r.status}`);
      const { id, private: hidden } = record(r.json);
      if (seconds(id) === undefined || typeof hidden !== "boolean") throw new Failure(`GitHub's answer about ${repo.owner}/${repo.name} isn't one Keelson knows`);
      return { id: id as number, private: hidden };
    },
  };
}
