// Writes an instance's event log (docs/event-log.md, plan step 1.6): numbers each line,
// takes out what mustn't be in it, and appends it. The keeper runs one for as long as it
// lives; the CLI makes one for a line about an instance that has no running keeper.
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { setImmediate as turn } from "node:timers/promises";
import { EVENT_VERSION, parseEventLine, validateEvent, type KeelsonEvent } from "./event-log.ts";
import { Redactor } from "./redact.ts";
import { message } from "./tools.ts";

// An event before the writer adds what is the writer's to say.
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewEvent = Without<KeelsonEvent, "v" | "seq" | "ts" | "instance" | "owner" | "redactions">;

export const LONGEST_LINE = 32 * 1024;
// Holds one whole line, however long, after one that was cut off.
export const TAIL_BYTES = 3 * LONGEST_LINE;

// Where the lines go.
export interface LogEnd {
  // The last TAIL_BYTES of what is there, or all of it. Empty when there is none yet.
  tail(): Promise<Buffer>;
  append(bytes: Buffer): Promise<void>;
  // Rejects when there is no room for one more line.
  room?(): Promise<void>;
  // Whether events are missing that no line says anything about, kept where a restart
  // finds it.
  missing?(): Promise<boolean>;
  setMissing?(missing: boolean): Promise<void>;
}

export class EventWriter {
  readonly #of: { instance: string; owner: string };
  readonly #end: LogEnd;
  readonly #now: () => Date;
  #credentials: Set<string> | undefined;
  // How many events of each type couldn't be written, since the last write that worked.
  #lost = new Map<string, number>();
  // Whether an earlier writer left some unsaid. Undefined until it is looked up.
  #before: boolean | undefined;
  #last: Promise<unknown> = Promise.resolve();
  // How many writes haven't ended.
  #waiting = 0;
  // Why the last write failed. Cleared by the next that works.
  problem: string | undefined;

  constructor({ instance, owner }: { instance: string; owner: string }, end: LogEnd, now = () => new Date()) {
    this.#of = { instance, owner };
    this.#end = end;
    this.#now = now;
  }

  // The values to look for in every string. Until this is called the first rule of
  // redaction can't be applied, and a tool's input isn't logged. Earlier ones are still
  // looked for: a token that was renewed may be valid yet.
  protect(credentials: readonly string[]): void {
    this.#credentials = new Set([...(this.#credentials ?? []), ...credentials]);
  }

  // Appends these events, after every one given before. Rejects if they aren't on record.
  // What was lost is then logged as such by the next write that works.
  write(events: readonly NewEvent[]): Promise<void> {
    this.#waiting++;
    const done = this.#last.then(() => this.#write(events)).finally(() => this.#waiting--);
    this.#last = done.catch(() => {});
    return done;
  }

  // Resolves once no write is left, those given meanwhile included.
  async settled(): Promise<void> {
    while (this.#waiting > 0) await this.#last;
  }

  // For a writer that has to end now: marks what it leaves unwritten as missing.
  async abandon(): Promise<void> {
    if (this.#waiting > 0) await this.#end.setMissing?.(true).catch(() => {});
  }

  // Finds out whether a line could be written now. It doesn't wait for the writes given
  // before it, except to try one that failed again.
  async check(): Promise<void> {
    if (this.problem !== undefined) return this.write([]);
    try {
      await this.#read();
      await this.#end.room?.();
    } catch (e) {
      this.problem = message(e);
      throw e;
    }
  }

  async #write(events: readonly NewEvent[]): Promise<void> {
    try {
      this.#before ??= (await this.#end.missing?.()) ?? false;
      // Read each time: the CLI adds lines too, while the keeper isn't running.
      const { next, torn } = await this.#read();
      const lines: string[] = [];
      // The rest of the keeper gets a turn after each: a report can hold very many.
      for (const event of [...this.#unsaid(), ...events]) {
        lines.push(this.#line(event, next + lines.length));
        await turn();
      }
      if (lines.length > 0) await this.#end.append(Buffer.from(`${torn ? "\n" : ""}${lines.join("")}`));
      else await this.#end.room?.();
      // They are on record now, whatever comes of the mark.
      const marked = this.#before || this.#lost.size > 0;
      this.#before = false;
      this.#lost.clear();
      this.problem = undefined;
      if (marked) await this.#end.setMissing?.(false).catch(() => {});
    } catch (e) {
      for (const { type } of events) this.#lost.set(type, (this.#lost.get(type) ?? 0) + 1);
      this.problem = message(e);
      if (this.#lost.size > 0) await this.#end.setMissing?.(true).catch(() => {});
      throw e;
    }
  }

  // What was lost and no line says yet: by this writer, or by one before a restart, which
  // took what they were with it.
  #unsaid(): NewEvent[] {
    const lost = [...this.#lost].map(([type, times]): NewEvent => ({
      type: "log_error", original_type: type, reason: `the log couldn't be written when it happened${times > 1 ? ` (${times} times)` : ""}`,
    }));
    if (!this.#before) return lost;
    return [{ type: "log_error", original_type: "unknown", reason: "the log couldn't be written, and its writer was restarted before it could say what is missing" }, ...lost];
  }

  // The next line's number, and whether a crash cut the last line off. That one is ended,
  // not changed: a reader reports it.
  async #read(): Promise<{ next: number; torn: boolean }> {
    const text = (await this.#end.tail()).toString("utf8");
    if (text === "") return { next: 0, torn: false };
    const lines = text.split("\n");
    const torn = lines.at(-1) !== "";
    for (const line of lines.reverse()) {
      const r = parseEventLine(line);
      if (r.ok) return { next: r.event.seq + 1, torn };
    }
    // The first line of all, cut off.
    if (torn && lines.length === 1) return { next: 0, torn };
    throw new Error("the end of the event log can't be read as one, so it isn't added to");
  }

  #line(event: NewEvent, seq: number): string {
    const line = this.#clean(event, seq);
    if (typeof line === "string") return line;
    const instead = this.#clean({ type: "log_error", original_type: event.type, reason: line.why }, seq);
    if (typeof instead !== "string") throw new Error(instead.why);
    return instead;
  }

  // The event's whole line, or why it has none. The reason repeats nothing of the event.
  #clean({ type, ...fields }: NewEvent, seq: number): string | { why: string } {
    const own = { v: EVENT_VERSION, seq, ts: this.#now().toISOString(), ...this.#of, type };
    const redactor = new Redactor([...(this.#credentials ?? [])]);
    let dropped = 0;
    let clean: Record<string, unknown>;
    try {
      const { input, ...rest } = fields as Record<string, unknown>;
      clean = Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, typeof value === "string" ? redactor.text(value) : value]));
      if (input !== undefined) {
        if (this.#credentials === undefined) dropped = 1;
        else clean["input"] = redactor.value(input);
      }
    } catch {
      return { why: "redaction failed" };
    }
    const whole = () => ({ ...own, ...clean, ...(redactor.count + dropped > 0 ? { redactions: redactor.count + dropped } : {}) });
    const text = () => `${JSON.stringify(whole())}\n`;
    const long = () => Buffer.byteLength(text()) > LONGEST_LINE;
    if (!validateEvent(whole()).ok) return { why: "it didn't match the event log's format" };
    if (long() && clean["input"] !== undefined) {
      delete clean["input"];
      dropped = 1;
    }
    return long() ? { why: "it was too long, even without its input" } : text();
  }
}

// The name of the mark beside a log that says events are missing from it.
export const missingMark = (log: string) => `${log}.missing`;

// A log that is a file, as the keeper has it, with two more beside it: one that is there
// only while room is looked for, and one of a single character, "1" when events are
// missing. That one is made while there is room and then written over, which a full disk
// allows more often than a new file.
export function logFile(path: string): LogEnd {
  const using = <T>(flags: string, act: (file: number) => T): T => {
    const file = openSync(path, flags, 0o600);
    try {
      return act(file);
    } finally {
      closeSync(file);
    }
  };
  const [space, missing] = [`${path}.room`, missingMark(path)];
  return {
    async room() {
      try {
        writeFileSync(space, Buffer.alloc(LONGEST_LINE, " "), { mode: 0o600 });
      } finally {
        rmSync(space, { force: true });
      }
    },
    async missing() {
      try {
        return readFileSync(missing, "utf8") === "1";
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        writeFileSync(missing, "0", { mode: 0o600 });
        return false;
      }
    },
    async setMissing(is) {
      const mark = is ? "1" : "0";
      let file: number;
      try {
        file = openSync(missing, "r+");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        return writeFileSync(missing, mark, { mode: 0o600 });
      }
      try {
        writeSync(file, mark, 0);
      } finally {
        closeSync(file);
      }
    },
    async tail() {
      return using("a+", (file) => {
        const { size } = fstatSync(file);
        const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES));
        return bytes.subarray(0, readSync(file, bytes, 0, bytes.length, size - bytes.length));
      });
    },
    async append(bytes) {
      using("a", (file) => {
        for (let at = 0; at < bytes.length; ) at += writeSync(file, bytes, at);
      });
    },
  };
}
