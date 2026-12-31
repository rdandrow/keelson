// The owner's model API key (plan step 1.5, D18; docs/credentials.md, "The model"). Keelson
// never stores it: it is read where the owner keeps it, each time a keeper is handed it, and
// held only in that keeper's memory.
import type { Credential } from "./keeper.ts";
import { escapeText } from "./schema.ts";
import { Failure, message, type Tools } from "./tools.ts";

// A command that prints the key, such as a password manager's. It comes first.
export const KEY_COMMAND = "KEELSON_MODEL_KEY_COMMAND";
// Where the key itself is read when no command is named.
export const KEY_VARIABLE = "ANTHROPIC_API_KEY";

export const HOW_TO_SET = `Set ${KEY_COMMAND} to a command that prints your model API key, or ${KEY_VARIABLE} to the key`;

// Returns the key, or undefined when the owner has named none. A command that fails, or
// prints something that can't be a key, ends with a message that repeats nothing it
// printed.
export async function readModelKey(env: Record<string, string | undefined>, tools: Tools): Promise<Credential | undefined> {
  const command = env[KEY_COMMAND];
  let value: string;
  if (command !== undefined && command.trim() !== "") {
    let r;
    try {
      // Through a shell, as the owner wrote it. What it prints is the key, and nothing it
      // says is repeated: run it by hand to see why it failed.
      r = await tools.exec("sh", ["-c", command]);
    } catch (e) {
      throw new Failure(`can't run ${KEY_COMMAND}: ${escapeText(message(e))}`);
    }
    if (r.code !== 0) throw new Failure(`${KEY_COMMAND} failed (exit ${r.code}), so there is no model key`);
    value = r.stdout.trim();
    if (value === "") throw new Failure(`${KEY_COMMAND} printed nothing, so there is no model key`);
  } else {
    value = (env[KEY_VARIABLE] ?? "").trim();
    if (value === "") return undefined;
  }
  // One line of printable characters: it goes into a header.
  if (!/^[\x21-\x7e]{8,512}$/.test(value)) throw new Failure(`what ${command === undefined || command.trim() === "" ? KEY_VARIABLE : KEY_COMMAND} gave isn't a model key: it has a space, a line break or another character a key can't have, or isn't the length of one`);
  return { value };
}
