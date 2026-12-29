// A state store that is a map, for tests that don't need files.
import { validKey, type StateStore } from "./state-store.ts";
import { Failure } from "./tools.ts";

export function memoryStore(objects = new Map<string, Buffer>()): StateStore {
  const check = (key: string) => {
    if (!validKey(key.replace(/\/$/, ""))) throw new Failure(`not a name the state store takes: ${key}`);
    return key;
  };
  return {
    place: "/the/store",
    put: async (key, bytes) => void objects.set(check(key), bytes),
    append: async (key, bytes) => void objects.set(check(key), Buffer.concat([objects.get(key) ?? Buffer.alloc(0), bytes])),
    mount: async (prefix) => ({ source: `/the/store/${check(prefix)}`, user: "501:20" }),
    get: async (key) => objects.get(check(key)),
    list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(check(prefix))).sort(),
    async delete(key) {
      for (const k of [...objects.keys()]) if (k === check(key) || (key.endsWith("/") && k.startsWith(key))) objects.delete(k);
    },
  };
}
