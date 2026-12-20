// bun run bootstrap "<company>" "<function>" "<your name>" [email]
// Creates a workspace with its first function, person, harness and device key.
import { sql } from "@zerg/db";
import { addFunction, addPerson, createWorkspace, enrolDevice } from "./setup";

const [company, fn, name, email] = process.argv.slice(2);
if (!company || !fn || !name) {
  console.error('usage: bun run bootstrap "<company>" "<function>" "<your name>" [email]');
  process.exit(2);
}
const workspace_id = await createWorkspace(sql, company);
const function_id = await addFunction(sql, workspace_id, fn);
const { person_id, harness_id } = await addPerson(sql, workspace_id, { name, email, function_id });
const device = await enrolDevice(sql, workspace_id, { person_id, label: "first device", kind: "laptop" });
console.log(JSON.stringify({ workspace_id, function_id, person_id, harness_id, device_id: device.device_id, key: device.token }, null, 2));
console.log("\nThe key is shown once. Put it in the harness's MCP config as a Bearer token.");
await sql.end();
