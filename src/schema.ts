// JSON Schema validation for Keelson's contracts (the manifest, the event log, and
// the policy file from plan step 3.1). The schemas in schemas/ are the source of
// truth; this turns Ajv's errors into one readable line per problem.
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv/dist/2020.js";

export interface SchemaCheck {
  // Validates `data`, filling in the schema's defaults in place when `defaults` was
  // asked for. Returns one message per problem; an empty list means valid.
  (data: unknown): string[];
}

export interface CompileOptions {
  // Fill in each missing field that has a `default` in the schema.
  defaults?: boolean;
}

// `strict: true` makes Ajv throw here on anything doubtful in a schema (a keyword it
// doesn't know, a keyword that doesn't apply to the declared type), where its default
// only logs some of them. A typo in a schema can't silently validate nothing.
// `strictRequired` stays off: it refuses a conditional that requires a field declared
// in its parent, which is how the event schema says "required with".
export function compileSchema(schema: object, options: CompileOptions = {}): SchemaCheck {
  const ajv = new Ajv2020({
    strict: true,
    strictRequired: false,
    allErrors: true,
    verbose: true,
    useDefaults: options.defaults === true,
  });
  const validate = ajv.compile(schema);
  return (data) => {
    if (validate(data)) return [];
    const messages = (validate.errors ?? []).filter((e) => e.keyword !== "if").map(describe);
    // Never report "invalid" with nothing to show for it.
    return messages.length > 0 ? [...new Set(messages)] : ["doesn't match the schema"];
  };
}

// "/image/setup/0" becomes "image.setup[0]".
function fieldPath(instancePath: string, child?: string): string {
  const segments = instancePath
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (child !== undefined) segments.push(child);
  let path = "";
  for (const s of segments) {
    if (/^\d+$/.test(s)) path += `[${s}]`;
    else path += path === "" ? s : `.${s}`;
  }
  return path;
}

function describe(e: ErrorObject): string {
  const at = (path: string, message: string) => (path === "" ? message : `${path}: ${message}`);
  switch (e.keyword) {
    case "additionalProperties":
      return at(fieldPath(e.instancePath, String(e.params["additionalProperty"])), "unknown field");
    case "unevaluatedProperties":
      return at(fieldPath(e.instancePath, String(e.params["unevaluatedProperty"])), "unknown field");
    case "required":
      return at(fieldPath(e.instancePath, String(e.params["missingProperty"])), "required");
    case "enum":
      return at(fieldPath(e.instancePath), `must be one of ${JSON.stringify(e.params["allowedValues"])}`);
    case "const":
      return at(fieldPath(e.instancePath), `must be ${JSON.stringify(e.params["allowedValue"])}`);
    case "pattern": {
      // A patterned field says what it expects in its schema's description.
      const hint = (e.parentSchema as { description?: unknown } | undefined)?.description;
      const message = typeof hint === "string" ? `not valid. Expected: ${hint}` : (e.message ?? "not valid");
      return at(fieldPath(e.instancePath), message);
    }
    default:
      return at(fieldPath(e.instancePath), e.message ?? "not valid");
  }
}
