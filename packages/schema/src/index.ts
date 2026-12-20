import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import schema from "../platform.schema.json";

export { schema };

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const check = ajv.compile(schema);

/**
 * Shape check only. References, enum-registry membership, id uniqueness and
 * ledger rules are the API plane's job.
 */
export function validateWorkspace(doc: unknown): { path: string; message: string }[] {
  if (check(doc)) return [];
  return (check.errors ?? []).map((e) => ({ path: e.instancePath || "(root)", message: e.message ?? "" }));
}
