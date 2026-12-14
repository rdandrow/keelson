// For tests: every length and range limit a schema sets, with the last value it
// accepts and the first it refuses, so a test can check each limit at its edge. The
// test also lists the limits it expects (`described`), since a limit removed from the
// schema would otherwise just drop out of the walk.

// A field's place: object keys, and "[]" for an item of a list.
export type FieldPath = readonly string[];

export interface Edge {
  path: FieldPath;
  rule: string;
  limit: number;
  accepted: unknown;
  refused: unknown;
}

const RULES = ["minLength", "maxLength", "minimum", "exclusiveMinimum", "maximum"] as const;

type Node = {
  type?: string;
  properties?: Record<string, Node>;
  items?: Node;
} & Partial<Record<(typeof RULES)[number], number>>;

// `pointer` is where `node` sits in the schema, so a limit the walk reaches can be
// told from one it doesn't (see schemaEdges).
function edgesOf(node: Node, path: FieldPath, pointer: string, reached: Set<string>): Edge[] {
  const edges: Edge[] = [];
  const text = (n: number) => "x".repeat(n);
  const limit = (rule: (typeof RULES)[number]) => node[rule];
  for (const rule of RULES) {
    const n = limit(rule);
    if (n === undefined) continue;
    reached.add(`${pointer}/${rule}`);
    const at = (accepted: unknown, refused: unknown) => edges.push({ path, rule, limit: n, accepted, refused });
    if (rule === "minLength") at(text(n), text(n - 1));
    else if (rule === "maxLength") at(text(n), text(n + 1));
    else if (rule === "minimum") at(n, n - 1);
    else if (rule === "exclusiveMinimum") at(n + 1, n);
    else at(n, n + 1);
  }
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    edges.push(...edgesOf(child, [...path, name], `${pointer}/properties/${name}`, reached));
  }
  if (node.items !== undefined) edges.push(...edgesOf(node.items, [...path, "[]"], `${pointer}/items`, reached));
  return edges;
}

// Limit keywords this helper doesn't check. One in a schema is an error, so a new
// kind of limit can't go unchecked.
const UNCHECKED = [
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains",
];

// Every limit keyword in `value`, wherever it sits: a $defs entry reached by $ref,
// a branch of allOf, if or then. A keyword counts only with a number as its value,
// so a field that happens to be named "minimum" doesn't.
// Each as the JSON pointer of the keyword ("/properties/seq/minimum").
function limitKeywords(value: unknown, pointer = ""): string[] {
  if (typeof value !== "object" || value === null) return [];
  const found: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "number" && ([...RULES, ...UNCHECKED] as string[]).includes(key)) found.push(`${pointer}/${key}`);
    found.push(...limitKeywords(child, `${pointer}/${key}`));
  }
  return found;
}

// The limits in `schema`'s own fields. `defs` names $defs entries to walk too, each
// as fields of the same object (the event schema keeps each type's fields there).
// Throws when the schema has a limit the walk doesn't reach, or of a kind it doesn't
// check: the test that uses it then fails, instead of passing with a limit unchecked.
export function schemaEdges(schema: object, defs: readonly string[] = []): (Edge & { def?: string })[] {
  const root = schema as Node & { $defs?: Record<string, Node> };
  const reached = new Set<string>();
  const edges: (Edge & { def?: string })[] = edgesOf({ properties: root.properties ?? {} }, [], "", reached);
  for (const def of defs) {
    const node = root.$defs?.[def];
    if (node === undefined) throw new Error(`no $defs entry "${def}"`);
    edges.push(...edgesOf({ properties: node.properties ?? {} }, [], `/$defs/${def}`, reached).map((e) => ({ ...e, def })));
  }
  const all = limitKeywords(schema);
  const unchecked = all.filter((at) => UNCHECKED.includes(at.slice(at.lastIndexOf("/") + 1)));
  if (unchecked.length > 0) throw new Error(`the schema uses limits this helper doesn't check: ${unchecked.join(", ")}`);
  const missed = all.filter((at) => !reached.has(at));
  if (missed.length > 0) throw new Error(`limits the walk doesn't reach, so no test checks them: ${missed.join(", ")}`);
  return edges;
}

// A copy of `base` with `value` at `path`, making each object and list on the way.
export function withValue(base: Record<string, unknown>, path: FieldPath, value: unknown): Record<string, unknown> {
  const copy = structuredClone(base);
  let here: Record<string, unknown> | unknown[] = copy;
  path.forEach((step, i) => {
    const last = i === path.length - 1;
    const next = path[i + 1];
    const make = () => (next === "[]" ? [] : {});
    if (Array.isArray(here)) {
      if (last) here[0] = value;
      else here = (here[0] ??= make()) as Record<string, unknown> | unknown[];
      return;
    }
    if (last) here[step] = value;
    else here = (here[step] ??= make()) as Record<string, unknown> | unknown[];
  });
  return copy;
}

// One line per limit, "<path> <rule> <limit>", for comparing with a test's own list:
// a test can't learn from the schema which limits the schema should have.
export function described(edges: readonly (Edge & { def?: string })[]): string[] {
  return edges.map((e) => `${e.def === undefined ? "" : `${e.def}: `}${printed(e.path)} ${e.rule} ${e.limit}`).sort();
}

// The path as an error message prints it, with the item of a list at [0].
export function printed(path: FieldPath): string {
  return path.reduce((out, step) => (step === "[]" ? `${out}[0]` : out === "" ? step : `${out}.${step}`), "");
}
