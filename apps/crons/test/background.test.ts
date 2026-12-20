// Crons master queues a run; the compute area carries it out as the harness.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "@zerg/db";
import { runNext } from "../../compute/src/index";
import { handle } from "../../api/src/server";
import { addFunction, addHarness, createWorkspace } from "../../api/src/setup";
import { addSchedule, tick } from "../src/index";

let server: ReturnType<typeof Bun.serve>;
let ws: string;
let agent: string;

// stands in for the model: a "harness" that asks the API plane who it is
const stub = `
const r = await fetch(process.env.ZERG_API_URL + "/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + process.env.ZERG_KEY },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
});
const me = JSON.parse((await r.json()).result.content[0].text);
console.log(JSON.stringify({ harness: me.harness_id, device: me.device_id, person: me.person_id, prompt: process.argv.at(-1) }));
`;

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Background Co");
  agent = await addHarness(sql, ws, { name: "Nightly budget check", function_id: await addFunction(sql, ws, "Finance") });
});
afterAll(async () => {
  await server.stop(true);
});

test("a due schedule becomes one run, carried out as its harness", async () => {
  const id = await addSchedule(sql, { workspace_id: ws, harness_id: agent, cron: "0 2 * * *", prompt: "Check budgets near their limit" });
  expect(await tick(sql)).toBe(0); // not due yet
  await sql`update schedules set next_run_at = now() - interval '3 days' where id = ${id}`;
  expect(await tick(sql)).toBe(1);
  expect(await tick(sql)).toBe(0); // three missed nights still mean one run
  const [s] = await sql`select next_run_at from schedules where id = ${id}`;
  expect(new Date(s.next_run_at).getTime()).toBeGreaterThan(Date.now());

  const run = await runNext(sql, { api_url: server.url.toString().replace(/\/$/, ""), command: ["bun", "-e", stub] });
  const [row] = await sql`select status, exit_code, output, harness_id from runs where id = ${run}`;
  expect(row.status).toBe("succeeded");
  const said = JSON.parse(row.output.trim());
  expect(said).toMatchObject({ harness: agent, person: null, prompt: "Check budgets near their limit" });
  expect(said.device).toMatch(/^DEV-/);
  const [key] = await sql`select revoked_at from api_keys where harness_id = ${agent}`;
  expect(key.revoked_at).not.toBeNull(); // the run's key dies with the run
  expect(await runNext(sql, { api_url: "" })).toBeNull();
});

test("a failing agent is recorded as failed", async () => {
  await sql`insert into runs (workspace_id, harness_id, prompt) values (${ws}, ${agent}, 'x')`;
  const run = await runNext(sql, { api_url: "", command: ["bun", "-e", "console.error('boom'); process.exit(3)"] });
  const [row] = await sql`select status, exit_code, output from runs where id = ${run}`;
  expect(row).toMatchObject({ status: "failed", exit_code: 3 });
  expect(row.output).toContain("boom");
});
