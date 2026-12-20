// bun run bootstrap "<company>" "<function>" "<your name>" [email]
// Creates a workspace with its first function, person, harness and device key.
// That first person is the workspace admin: everything after this is done over
// MCP with the admin tools (function_create, person_add, device_enrol, ...).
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
console.log(`\nThe key is shown once. Connect with it: bun run zerg login --url <API plane url> --key <key>`);
console.log(`${name} is the workspace admin and sets up the rest of the company over MCP.`);
await sql.end();
