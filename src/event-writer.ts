// Writes an instance's event log (docs/event-log.md, plan step 1.6): numbers each line,
// takes out what mustn't be in it, and appends it. The keeper runs one for as long as it
// lives; the CLI makes one for a line about an instance that has no running keeper.
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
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
}

// Events that couldn't be written are remembered up to here.
const MOST_LOST = 1000;

export class EventWriter {
  readonly #of: { instance: string; owner: string };
  readonly #end: LogEnd;
  readonly #now: () => Date;
  #credentials: Set<string> | undefined;
  #lost: string[] = [];
  #last: Promise<unknown> = Promise.resolve();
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
    const done = this.#last.then(() => this.#write(events));
    this.#last = done.catch(() => {});
    return done;
  }

  async #write(events: readonly NewEvent[]): Promise<void> {
    try {
      // Read each time: the CLI adds lines too, while the keeper isn't running.
      const { next, torn } = await this.#read();
      const lost = this.#lost.map((type): NewEvent => ({ type: "log_error", original_type: type, reason: "the log couldn't be written when it happened" }));
      const lines = [...lost, ...events].map((event, i) => this.#line(event, next + i));
      if (lines.length > 0) await this.#end.append(Buffer.from(`${torn ? "\n" : ""}${lines.join("")}`));
      this.#lost = [];
      this.problem = undefined;
    } catch (e) {
      this.#lost = [...this.#lost, ...events.map((event) => event.type)].slice(0, MOST_LOST);
      this.problem = message(e);
      throw e;
    }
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

// A log that is a file, as the keeper has it.
export function logFile(path: string): LogEnd {
  const using = <T>(flags: string, act: (file: number) => T): T => {
    const file = openSync(path, flags, 0o600);
    try {
      return act(file);
    } finally {
      closeSync(file);
    }
  };
  return {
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
