// What is taken out of an event before its line is written (docs/event-log.md,
// "Redaction", plan step 1.6). It runs in the keeper, on text the agent chose, so every
// pattern here has bounded parts: none can be made to run for long.
import { MAX_DEPTH } from "./schema.ts";

export const LONGEST_STRING = 1024;

// The patterns see at most this much of a string, and what follows is cut off anyway. A
// secret that this first cut splits may not be recognized, so when it was made, the last
// SPLIT characters of what is left are never kept.
const SCANNED = 16 * 1024;
const SPLIT = 512;

// How much of a credential has to be in front of a cut to be taken for it.
const SHORTEST_START = 6;

const mark = (kind: string) => `[REDACTED:${kind}]`;
// Something an earlier rule replaced, whole: a later one leaves it alone.
const DONE = String.raw`(?!\[REDACTED:[a-z]+\](?:[\s"'&;|,)}\]\\@]|$))`;
const NAMES = "secret|token|password|passwd|credential|key";
// A value: quoted, up to its closing quote or the end, or one word.
const VALUE = String.raw`(?:"(?:[^"\\]|\\.)*"?|'[^']*'?|[^\s"'&;|,)}\\]+)`;

const SCHEME = String.raw`(?:bearer|basic|token|digest|negotiate)\s{1,8}`;

// The group in each pattern, where there is one, is kept in front of the mark.
const FORMATS: readonly { kind: string; pattern: RegExp }[] = [
  { kind: "key", pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g },
  // Prefixes that providers give their keys: Anthropic, OpenAI and others that use
  // "sk-", GitHub, GitLab, Slack, Stripe, npm, PyPI, Hugging Face, Google, AWS. The
  // shortest length is low because Claude Code cuts long values itself.
  { kind: "token", pattern: /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|glpat-[A-Za-z0-9_.-]{4,}|xox[a-z]-[A-Za-z0-9-]{4,}|xapp-[A-Za-z0-9-]{4,}|[rs]k_(?:live|test)_[A-Za-z0-9]{4,}|whsec_[A-Za-z0-9+/=]{4,}|npm_[A-Za-z0-9]{8,}|pypi-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9_-]{4,}|(?:AKIA|ASIA)[A-Z0-9]{8,})/g },
  // A JSON web token.
  { kind: "token", pattern: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?/g },
  // The rest of the header, since a scheme Keelson doesn't know may have several parts.
  { kind: "token", pattern: new RegExp(String.raw`((?:authorization|cookie)["']?\s{0,8}[:=](?!\s{0,8}["']?(?:${SCHEME})?\[REDACTED:[a-z]+\](?:["'\r\n]|$))\s{0,8}["']?(?:${SCHEME})?)[^"'\r\n]+`, "gi") },
  { kind: "password", pattern: new RegExp(String.raw`([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@"'[]{0,256}:)${DONE}[^\s/@"']{1,1024}(?=@)`, "gi") },
  // curl's -u name:password. Two numbers are a container's user and group.
  { kind: "password", pattern: new RegExp(String.raw`((?<![^\s"'])(?:-u|--user)[\s=]{1,8}["']?[^\s:"'[]{1,256}:)(?!\d+(?:\s|$))${DONE}[^\s"']+`, "g") },
];
const NAMED = [
  // NAME=value, name: value, "name": "value".
  new RegExp(String.raw`((?:${NAMES})[a-z0-9_.-]{0,64}["']?\s{0,8}[=:]\s{0,8})${DONE}${VALUE}`, "gi"),
  // --name value
  new RegExp(String.raw`((?<![^\s"'])--?[a-z0-9-]{0,64}(?:${NAMES})[a-z0-9-]{0,64}\s{1,8})(?!-)${DONE}${VALUE}`, "gi"),
];
const NAMED_KEY = new RegExp(NAMES, "i");

// Every way a credential the broker holds is looked for: as it is, URL-encoded, and in
// base64 at each of the three places it can start in a longer encoded text (`user:token`
// in a Basic header), where only the characters it alone decides are compared.
export function credentialForms(value: string): string[] {
  const forms = new Set([value, encodeURIComponent(value.toWellFormed()), JSON.stringify(value).slice(1, -1)]);
  const bytes = Buffer.from(value);
  for (const before of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64");
    const own = text.slice(Math.ceil((before * 8) / 6), Math.floor(((before + bytes.length) * 8) / 6));
    // A few characters would match by chance.
    if (own.length >= 8) for (const form of [own, own.replaceAll("+", "-").replaceAll("/", "_")]) forms.add(form);
  }
  // The longest first, so none is left half replaced by another it holds.
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

export class Redactor {
  readonly #forms: readonly string[];
  // How many values were replaced or cut.
  count = 0;

  constructor(credentials: readonly string[] = []) {
    this.#forms = [...new Set(credentials.flatMap(credentialForms))].sort((a, b) => b.length - a.length);
  }

  text(given: string): string {
    let text = this.#cutShort(given);
    for (const form of this.#forms) {
      const parts = text.split(form);
      this.count += parts.length - 1;
      text = parts.join(mark("credential"));
    }
    const { length } = text;
    if (length > SCANNED) text = text.slice(0, SCANNED);
    for (const { kind, pattern } of FORMATS) text = this.#replace(text, pattern, kind);
    for (const pattern of NAMED) text = this.#replace(text, pattern, "named");
    let kept = length > SCANNED ? Math.max(0, Math.min(LONGEST_STRING, text.length - SPLIT)) : LONGEST_STRING;
    if (length <= SCANNED && text.length <= LONGEST_STRING) return text;
    // Never half of a character that takes two places.
    if (/[\uD800-\uDBFF]/.test(text.charAt(kept - 1))) kept--;
    this.count++;
    return `${text.slice(0, kept)}…[+${text.length - kept + Math.max(0, length - SCANNED)} chars]`;
  }

  // Claude Code cuts a long value itself, and leaves "…[3000 chars]". A credential cut
  // there is no longer whole, so the start of one is looked for in front of that mark.
  #cutShort(text: string): string {
    const cut = /…\[\d{1,16} chars\]$/.exec(text);
    if (cut === null) return text;
    const before = text.slice(0, cut.index);
    for (const form of this.#forms) {
      for (let n = Math.min(form.length - 1, before.length); n >= SHORTEST_START; n--) {
        if (!before.endsWith(form.slice(0, n))) continue;
        this.count++;
        return `${before.slice(0, -n)}${mark("credential")}${cut[0]}`;
      }
    }
    return text;
  }

  #replace(text: string, pattern: RegExp, kind: string): string {
    return text.replace(pattern, (_whole, before: unknown) => {
      this.count++;
      return `${typeof before === "string" ? before : ""}${mark(kind)}`;
    });
  }

  // A tool's input: every string in it, its keys' names too, and whole each value whose
  // key's name says it is a secret. Throws on one nested deeper than a line may be.
  value(given: unknown, depth = 0): unknown {
    if (typeof given === "string") return this.text(given);
    if (typeof given !== "object" || given === null) return given;
    if (depth > MAX_DEPTH) throw new Error("nested too deep");
    if (Array.isArray(given)) return given.map((item) => this.value(item, depth + 1));
    return Object.fromEntries(
      Object.entries(given).map(([key, item]) => {
        if (!NAMED_KEY.test(key) || item === null) return [this.text(key), this.value(item, depth + 1)];
        this.count++;
        return [this.text(key), mark("named")];
      }),
    );
  }
}
