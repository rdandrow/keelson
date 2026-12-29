// What is taken out of an event before its line is written (docs/event-log.md,
// "Redaction", plan step 1.6). It runs in the keeper, on text the agent chose, so no
// pattern or loop here can be made to run for long.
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
const MARK = String.raw`\[REDACTED:[a-z]+\]`;

const FORMATS: readonly { kind: string; pattern: RegExp }[] = [
  { kind: "key", pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g },
  // Prefixes that providers give their keys: Anthropic, OpenAI and others that use
  // "sk-", GitHub, GitLab, Slack, Stripe, npm, PyPI, Hugging Face, Google, AWS. The
  // shortest length is low because Claude Code cuts long values itself.
  { kind: "token", pattern: /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|glpat-[A-Za-z0-9_.-]{4,}|xox[a-z]-[A-Za-z0-9-]{4,}|xapp-[A-Za-z0-9-]{4,}|[rs]k_(?:live|test)_[A-Za-z0-9]{4,}|whsec_[A-Za-z0-9+/=]{4,}|npm_[A-Za-z0-9]{8,}|pypi-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9_-]{4,}|(?:AKIA|ASIA)[A-Z0-9]{8,})/g },
  // A JSON web token, or the first part of one. If the dot behind that part had to be
  // there, a long text without one would be read again from each place it could start.
  { kind: "token", pattern: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,4}/g },
  // A password may hold a quote, but not one that could end what the URL is in: what is
  // behind the "@" might then be the rest of another secret, and not a host.
  // A user name may hold an "@" (an email address), and a "[" but for a mark's own. Not with a
  // "?" or the like, though: that is a query, and a secret in it goes on behind the "@".
  { kind: "password", pattern: new RegExp(String.raw`(?<=[a-z][a-z0-9+.-]{0,30}:\/\/(?:(?:[^\s/:@"'[]|${MARK}){0,256}|(?:[^\s/:"'[?#&,;|\\]|\[(?!REDACTED:)|${MARK}){0,256}):)(?!${MARK}@)(?:[^\s/"']|["'](?![\s,;:)\]}])){1,1024}(?=@)`, "gi") },
];

// Values that are secret because of the name in front of them. How such a value is
// written depends on what the text is (a shell command, JSON, YAML, a program), which
// nothing here knows, so this takes too much where it has to choose.
const HEADERS = "authorization|cookie";
const NAMES = "secret|token|password|passwd|credential|key";
const NAMED_KEY = new RegExp(`${HEADERS}|${NAMES}`, "i");
const NAME = new RegExp(String.raw`(?:(${HEADERS})|${NAMES})[a-z0-9_.-]*`, "gi");
const OPTION = /(?:^|[\s"'`])--?[a-z0-9_.-]*$/i;
const USER = /(?<![^\s"'`])(?:-[a-z0-9#]{0,8}u|--(?:proxy-)?user)(?:["'`]\s*,)?(?:[\s=]|\\\r?\n)*/gi;
// What can be between a name and its sign in a query: the end of a[name]=value, or an index as
// in name[]=value, also as a shell or a URL escapes them.
const BRACKETS = /(?:\\{0,4}(?:\[[a-z0-9_.-]{0,64}\\{0,4}\]|\]|%5B[a-z0-9_.-]{0,64}%5D|%5D)){1,3}\\{0,4}(?==|%3D)/iy;
const SIGN = /[:=]|%3D/iy;
const NAMED_END = new RegExp(String.raw`(?:${HEADERS}|${NAMES})[a-z0-9_.-]*[\\=]*$`, "i");
// All there is to a value that was replaced before.
const REPLACED = new RegExp(String.raw`^[\\"'\`\s]*(?:(?:bearer|basic|token|digest|negotiate)\s+)*${MARK}[\\"'\`\s]*$`, "i");
const MARKS = new RegExp(MARK, "g");
const MEMBER_REPLACED = new RegExp(String.raw`^${MARK}(?:$|[\s}\])]|,(?:$|[\s"'\\]))`);

// A bracket that isn't closed within this many characters is taken for one that is
// closed at the end.
const FAR = 4096;
// Looking for where a bracket closes starts again from many places in a text
// made for it. All of it together may read each character this many times, and then
// the next bracket is taken for one that is closed at the end too.
const READINGS = 8;

// How much of that is left for one text, whichever reader does it.
interface Allowance {
  left: number;
}
const allowance = (text: string): Allowance => ({ left: READINGS * text.length + FAR });

const isQuote = (c: string | undefined) => c === '"' || c === "'" || c === "`";
// What follows a quote that closes, and not one that opens another part of a word.
const endsWord = (c: string | undefined) => c === undefined || /[\s;|&)}\],]/.test(c);

// Reads a text once from its start, and knows which quote it is in.
class Reader {
  readonly text: string;
  readonly #allowed: Allowance;
  at = 0;
  quote: string | undefined;

  constructor(text: string, allowed: Allowance) {
    this.text = text;
    this.#allowed = allowed;
  }

  // Goes on to a place further on.
  to(end: number): void {
    while (this.at < end) {
      const c = this.text[this.at];
      // In a shell a backslash is nothing special in single quotes, and in most programs it is.
      if (c === "\\" && !(this.quote === "'" && this.text[this.at + 1] === "'" && endsWord(this.text[this.at + 2]))) this.at++;
      else if (c === this.quote) this.quote = undefined;
      // Not an apostrophe.
      else if (this.quote === undefined && isQuote(c) && !(c === "'" && /[a-z0-9]/i.test(this.text[this.at - 1] ?? ""))) this.quote = c;
      this.at++;
    }
    this.at = Math.min(this.at, this.text.length);
  }

  // Past a pair of quotes, with whatever backslashes are in front of both, or to the end
  // of the text when it isn't closed. False when none begins here.
  quoted(): boolean {
    const start = this.at;
    let from = start;
    while (this.text[from] === "\\") from++;
    if (!isQuote(this.text[from])) return false;
    const same = this.text.slice(start, from + 1);
    for (let i = from + 1; i < this.text.length; ) {
      if (this.text.startsWith(same, i)) {
        this.at = i + same.length;
        return true;
      }
      // An escaped character, or a longer run of backslashes than the quotes have.
      if (this.text[i] !== "\\") i++;
      else if (same.length === 1) i += 2;
      else {
        while (this.text[i] === "\\") i++;
        i++;
      }
    }
    this.at = this.text.length;
    return true;
  }

  // Past all of a run of them that no quote follows, so that it is read once.
  #backslashes(): void {
    while (this.text[this.at] === "\\") this.at++;
  }

  // Past a list or an object, to the bracket that closes it. False when none begins here,
  // or it isn't closed before the text or the quotes this is in end.
  bracketed(): boolean {
    const start = this.at;
    if (!/[[{(]/.test(this.text[start] ?? "")) return false;
    let depth = 0;
    while (this.at < this.text.length) {
      const c = this.text[this.at] as string;
      if (this.at - start > FAR || this.#allowed.left-- <= 0) {
        this.at = this.text.length;
        return true;
      }
      if (c === this.quote) break;
      const from = this.at;
      if (this.quoted()) {
        // What is read here is read again from the next bracket, when this one fails.
        this.#allowed.left -= this.at - from;
        continue;
      }
      if (c === "\\") {
        // Read twice: once to see that no quote is behind them.
        this.#backslashes();
        this.#allowed.left -= 2 * (this.at - from);
        continue;
      }
      this.at++;
      if ("[{(".includes(c)) depth++;
      else if ("]})".includes(c) && --depth === 0) return true;
    }
    this.at = start;
    return false;
  }

  // Past a value that begins with a quote, whatever quote this seems to be in: an earlier
  // one may have been misread. One with the end of a word behind it closes, though.
  #opening(): boolean {
    return !(this.text[this.at] === this.quote && endsWord(this.text[this.at + 1])) && this.quoted();
  }

  // Past one word as a shell reads it: its quoted parts, escaped characters and the
  // commands it is made from included.
  word(): void {
    if (!this.#opening()) this.bracketed();
    for (let start = true; this.at < this.text.length; start = false) {
      const c = this.text[this.at] as string;
      const next = this.text[this.at + 1];
      if (/\s/.test(c) || (/[;|&]/.test(c) && (next === undefined || /[\s;|&]/.test(next)))) return;
      if (c === this.quote) {
        // It closes the one the name is in.
        if (endsWord(next)) return;
        this.quote = undefined;
        this.at++;
      } else if (isQuote(c)) {
        if (!start && endsWord(next)) return;
        this.quoted();
      } else {
        this.at += c === "\\" ? 2 : 1;
        if (c === "$") this.bracketed();
      }
    }
    this.at = Math.min(this.at, this.text.length);
  }

  // Past a member of a list or an object, and what a program adds to it, up to what
  // separates it from the next.
  member(): void {
    while (this.at < this.text.length) {
      const c = this.text[this.at] as string;
      if (/[,)}\]\r\n]/.test(c) || (c === this.quote && endsWord(this.text[this.at + 1]))) return;
      if (this.quoted() || this.bracketed()) continue;
      if (c === "\\") this.#backslashes();
      else this.at++;
    }
    this.at = Math.min(this.at, this.text.length);
  }

  // Past the rest of the line, or of the quotes this is in and what a shell joins to them.
  line(): void {
    const block = /[|>][+\-0-9]{0,2}[ \t]*(?:#.*)?\r?\n(?:[ \t][^\n]*(?:\n|$)|\r?\n)*/y;
    block.lastIndex = this.at;
    if (block.test(this.text)) {
      this.at = block.lastIndex;
      while (/[\r\n]/.test(this.text[this.at - 1] ?? "")) this.at--;
      return;
    }
    if (!this.#opening()) this.bracketed();
    while (this.at < this.text.length) {
      const c = this.text[this.at] as string;
      if (c === "\n" || c === "\r") return;
      if (c === this.quote) {
        if (endsWord(this.text[this.at + 1])) return;
        this.quote = undefined;
        this.at++;
        return this.word();
      }
      this.at += c === "\\" ? 2 : 1;
    }
    this.at = Math.min(this.at, this.text.length);
  }
}

const startsAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : undefined;
};

// Where a name that ends at `end` has its sign, if it has one, past the quote, brackets and
// backslashes that can be in between. `member` says that it is in quotes.
function behindName(text: string, end: number): { at: number; member: boolean } {
  const unescaped = (at: number) => {
    while (text[at] === "\\") at++;
    return at;
  };
  const signed = (at: number) => (startsAt(SIGN, text, unescaped(at)) === undefined ? at : unescaped(at));
  const own = unescaped(end);
  // name["key"] = value, too.
  if (isQuote(text[own])) return { at: signed(own + (text[own + 1] === "]" ? 2 : 1)), member: true };
  return { at: startsAt(BRACKETS, text, end) ?? signed(end), member: false };
}

// Replaces those values. `found` is called for each.
function replaceNamed(text: string, found: () => void): string {
  const reader = new Reader(text, allowance(text));
  let out = "";
  let done = 0;
  const replace = (from: number, kind: string) => {
    const value = text.slice(from, reader.at);
    if (value.trim() === "" || REPLACED.test(value)) return;
    out += text.slice(done, from) + mark(kind);
    done = reader.at;
    found();
  };
  const spaces = (at: number) => {
    // A backslash at a line's end joins the next to it.
    for (let gap = /(?:\s|\\\r?\n)/y; ; at = gap.lastIndex) {
      gap.lastIndex = at;
      if (!gap.test(text)) return at;
    }
  };
  NAME.lastIndex = 0;
  for (let m = NAME.exec(text); m !== null; m = NAME.exec(text)) {
    const kind = m[1] === undefined ? "named" : "token";
    // What replaced another value before.
    if (text.startsWith("[REDACTED:", m.index - 10) && text[NAME.lastIndex] === "]") continue;
    const before = text.slice(Math.max(0, m.index - 64), m.index);
    // Whether nothing but the name's own start is between it and the quote it is in.
    const opens = /["'`][a-z0-9_.-]*$/i.test(before);
    const { at, member } = behindName(text, NAME.lastIndex);
    const sign = spaces(at);
    const is = /(?:[:=][:=>]*|%3D|,)/iy;
    is.lastIndex = sign;
    const op = is.exec(text)?.[0];
    const value = spaces(sign + (op?.length ?? 0));
    // The name before a password in a URL, which has been replaced.
    if (/^\[REDACTED:[a-z]+\]@/.test(text.slice(value, value + 32))) continue;
    if (op === undefined || op === ",") {
      // "name", "value" as a program or a list of arguments has it, or --name value.
      const pair = op === "," && member && /^[a-z]{0,3}\\*["'`]/i.test(text.slice(value, value + 12));
      const option = op === undefined && !member && sign > at && OPTION.test(before) && text[value] !== "-";
      if (!pair && !option) continue;
      reader.to(value);
      if (pair) reader.member();
      else reader.word();
    } else {
      reader.to(value);
      if (member) {
        if (MEMBER_REPLACED.test(text.slice(value, value + 40))) continue;
        if (/^(?:[a-z$]{0,3}\\*["'`]|(?!\[REDACTED:)[[{(]|(?:-?[0-9.]+|true|false|null)\s*[,}\]])/i.test(text.slice(value, value + 40))) reader.member();
        else reader.line();
      } else if (/^(?:=|%3D)$/i.test(op) && sign === at && value === sign + op.length && !opens && kind === "named") reader.word();
      else reader.line();
    }
    replace(value, kind);
    NAME.lastIndex = Math.max(reader.at, NAME.lastIndex);
  }
  return out + text.slice(done);
}

// curl's -u name:password, also with other short options in front of the u and with
// nothing behind it.
function replaceUsers(text: string, found: () => void): string {
  let out = "";
  let done = 0;
  const allowed = allowance(text);
  USER.lastIndex = 0;
  for (let m = USER.exec(text); m !== null; m = USER.exec(text)) {
    const reader = new Reader(text, allowed);
    reader.at = USER.lastIndex;
    reader.word();
    const word = text.slice(USER.lastIndex, reader.at);
    // Not one in what was replaced before.
    const colon = word.replace(MARKS, (replaced) => " ".repeat(replaced.length)).indexOf(":") + 1;
    // Two numbers are a container's user and group.
    if (colon === 0 || colon === word.length || /^["']?\d+:\d+["']?$/.test(word) || REPLACED.test(word.slice(colon))) {
      USER.lastIndex = Math.max(reader.at, USER.lastIndex);
      continue;
    }
    // One it is in, and that opened in front of the name, is closed again.
    const quote = isQuote(word[0]) && !word.slice(1, colon).includes(word[0] as string) ? word[0] : "";
    out += text.slice(done, USER.lastIndex + colon) + mark("password") + quote;
    done = reader.at;
    USER.lastIndex = Math.max(done, USER.lastIndex);
    found();
  }
  return out + text.slice(done);
}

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

// What of a value says where it ends: the quotes and brackets that are still open at its end,
// and none of its own characters. It reads as Reader.word does, but for a quote that would
// end a word: this value goes on behind it.
function open(value: string): string {
  const stack: string[] = [];
  // Where the backslashes at i end. Kept from one step to the next, so a run is read once.
  let own = 0;
  for (let i = 0; i < value.length; ) {
    const c = value[i] as string;
    const top = stack.at(-1);
    own = Math.max(own, i);
    while (value[own] === "\\") own++;
    if (isQuote(top?.at(-1))) {
      const quote = top as string;
      if (value.startsWith(quote, i)) {
        stack.pop();
        i += quote.length;
      } else if (c !== "\\") i++;
      else i = quote.length === 1 ? i + 2 : own + 1;
      continue;
    }
    // Outside all of them a backslash makes the next character plain, but for the value's first.
    const inside = top !== undefined || i === 0;
    let opens = "";
    if (inside && isQuote(value[own])) opens = value.slice(i, own + 1);
    else if (c === "\\") {
      i = top === undefined ? i + 2 : own;
      continue;
    } else if (isQuote(c)) opens = endsWord(value[i + 1] ?? "@") ? "" : c;
    else if (c === "$" && /[[{(]/.test(value[i + 1] ?? "")) opens = value.slice(i, i + 2);
    else if (inside && "[{(".includes(c)) opens = c;
    else if (top !== undefined && "]})".includes(c)) stack.pop();
    if (opens !== "") stack.push(opens);
    i += opens.length || 1;
  }
  return stack.length === 0 ? "x" : stack.join("");
}

// What was taken for a URL's password can be a port and a query with a secret in it, which
// goes on behind the "@": "localhost:8080?api_key=a@b". This is that secret's name, sign and
// start for replaceNamed to read on from, or nothing. It may as well be a password that looks
// as if it had a name in it, so nothing of it is shown, and the name is another.
function namedPart(password: string): string {
  NAME.lastIndex = 0;
  for (let m = NAME.exec(password); m !== null; m = NAME.exec(password)) {
    const end = NAME.lastIndex;
    const { at } = behindName(password, end);
    const value = startsAt(SIGN, password, at);
    if (value === undefined || /^(?:\s|[;|&][\s;|&])/.test(password.slice(value, value + 2)) || password.startsWith("[REDACTED:", m.index - 10)) continue;
    return `${m[1] === undefined ? "key" : "authorization"}${password.slice(end, value).replace(/(\[|%5B)[a-z0-9_.-]*/gi, "$1")}${value === password.length ? "" : open(password.slice(value))}`;
  }
  return "";
}

// With no port, that name is where a URL's user name would be: "db?password:a@b". `before`
// is the text up to the colon.
function endsInName(before: string): boolean {
  const user = before.slice(before.lastIndexOf("://") + 3);
  return /[?#&,;|\\]/.test(user) && NAMED_END.test(user);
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
    // From such a name on, a URL's password is left for replaceNamed, which knows where the
    // value ends: it may be behind the "@".
    for (const { kind, pattern } of FORMATS) text = this.#replace(text, pattern, kind, kind === "password" ? namedPart : undefined);
    const found = () => void this.count++;
    text = replaceNamed(replaceUsers(text, found), found);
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

  // `rest` says what of the end of a match stays.
  #replace(text: string, pattern: RegExp, kind: string, rest?: (found: string) => string): string {
    return text.replace(pattern, (found: string, at: number) => {
      // Left for replaceNamed, which counts it.
      if (rest !== undefined && endsInName(text.slice(Math.max(0, at - 300), at - 1))) return open(found);
      this.count++;
      return mark(kind) + (rest?.(found) ?? "");
    });
  }

  // A tool's input: every string in it, its keys' names too, and whole each value whose
  // key's name says it is a secret. Throws on one nested deeper than a line may be.
  value(given: unknown, depth = 0): unknown {
    if (typeof given === "string") return this.text(given);
    if (typeof given !== "object" || given === null) return given;
    if (depth > MAX_DEPTH) throw new Error("nested too deep");
    if (Array.isArray(given)) return given.map((item) => this.value(item, depth + 1));
    const kept = new Map<string, unknown>();
    // The next number to try for each, so that many of the same aren't counted through again.
    const numbers = new Map<string, number>();
    for (const [key, item] of Object.entries(given)) {
      // Two keys can come out the same. The later one gets a number, so neither is lost.
      const clean = this.text(key);
      let name = clean;
      for (let n = numbers.get(clean) ?? 2; kept.has(name); numbers.set(clean, ++n)) name = `${clean}#${n}`;
      if (!NAMED_KEY.test(key) || item === null) kept.set(name, this.value(item, depth + 1));
      else {
        this.count++;
        kept.set(name, mark("named"));
      }
    }
    return Object.fromEntries(kept);
  }
}
