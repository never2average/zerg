// The pieces together: a company set up from the bootstrap onwards with nothing
// but MCP calls, then worked across functions. Real Postgres (DATABASE_URL) and
// the real object store (test/env.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { dbNow } from "../src/common";
import { exportWorkspace } from "../src/export";
import { handle } from "../src/server";
import { addFunction, addPerson, createWorkspace, enrolDevice } from "../src/setup";
import { tools } from "../src/tools";

const usd = { enum: "unit", value: "usd" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
const tokens: Record<string, string> = {};
const fn: Record<string, string> = {};
const who: Record<string, { person_id: string; harness_id: string }> = {};

async function as(name: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens[name]!}` } } }));
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  // what "bun run bootstrap" does: a workspace, one function, its first person and their key
  ws = await createWorkspace(sql, "Platform Co");
  fn.Engineering = await addFunction(sql, ws, "Engineering");
  who.asha = await addPerson(sql, ws, { name: "asha", function_id: fn.Engineering });
  tokens.asha = (await enrolDevice(sql, ws, { person_id: who.asha.person_id, kind: "laptop" })).token;
});
afterAll(async () => {
  await server.stop(true);
});

test("every tool is registered once, says what it does, and is served over MCP", async () => {
  const names = tools.map((t) => t.name);
  expect(new Set(names).size).toBe(names.length);
  for (const t of tools) {
    expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(t.description.length).toBeGreaterThan(20);
  }
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.asha!}` } } }));
  const listed = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  expect(listed.sort()).toEqual([...names].sort());
});

test("the bootstrap's first person sets up the rest of the company over MCP", async () => {
  expect(await as("asha", "admin_list")).toEqual([{ id: who.asha!.person_id, name: "asha" }]);
  for (const name of ["Finance", "Infosec"]) fn[name] = (await as("asha", "function_create", { name })).id;
  for (const [name, f] of [["bo", "Finance"], ["cy", "Infosec"]] as const) {
    const p = await as("asha", "person_add", { name, function: fn[f] });
    who[name] = { person_id: p.person_id, harness_id: p.harness_id };
    tokens[name] = (await as("asha", "device_enrol", { person: p.person_id, kind: "laptop", label: `${name}'s laptop` })).token;
  }
  // the new people connect with the keys they were handed, each as their own harness
  expect((await as("bo", "whoami")).function_name).toBe("Finance");
  await expect(as("bo", "function_create", { name: "Shadow IT" })).rejects.toThrow(/only a workspace admin/);
  // cy breaks deadlocks for Engineering
  const eng = await as("asha", "function_update", { function: fn.Engineering, escalates_to: who.cy!.person_id });
  expect(eng.escalates_to).toBe(who.cy!.person_id);
});

let cloud: string;
let budget: string;

test("a function creates its own resource; a budget on it is created, drawn on and deleted through TODOs", async () => {
  // being admin gives asha no say over what Finance owns
  cloud = (await as("bo", "resource_create", { name: "Cloud spend", class: { enum: "resource_class", value: "money" } })).id;
  await expect(as("asha", "resource_update", { resource: cloud, name: "Mine now" })).rejects.toThrow(/belongs to/);

  const ask = await as("asha", "todo_raise", {
    type: "resource_budget_crud",
    payload: { op: "create", budget: { resource: cloud, members: [who.asha!.person_id], limit: { quantity: 1000, unit: usd }, period: { enum: "period", value: "month" } } },
  });
  expect(ask.to).toBe(fn.Finance);
  await as("bo", "todo_resolve", { id: ask.id, outcome: "approved" });
  budget = (await as("asha", "company", { function: fn.Finance })).functions[0].owns.allocations[0].id;
  expect((await as("asha", "draw", { resource: cloud, amount: { quantity: 400, unit: usd }, budget })).remaining).toBe(600);
  expect(await as("bo", "over_limit", { budget })).toEqual([]);

  const drop = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "delete", target: budget, reason: "experiment over" } });
  await as("bo", "todo_resolve", { id: drop.id, outcome: "approved" });
  // a deleted budget stays on record, ended: the draw above still cites it
  const [ended] = (await as("asha", "company", { function: fn.Finance })).functions[0].owns.allocations;
  expect(ended).toMatchObject({ id: budget, limit: { quantity: 1000, unit: usd }, created_by: ask.id });
  // read against the clock that stamped it: the database's can run ahead of this process's (Postgres in a VM)
  expect(new Date(ended.expires_at).getTime()).toBeLessThanOrEqual((await dbNow(sql)).getTime());
  // the deletion is in the change history as the expiry it set, with the TODO that caused it
  const history = await as("bo", "audit", { entity: budget });
  expect(history.changes).toContainEqual(expect.objectContaining({ field: "expires_at", to: ended.expires_at, cause: drop.id }));
  await expect(as("asha", "draw", { resource: cloud, amount: { quantity: 1, unit: usd }, budget })).rejects.toThrow();
});

test("a question asked at a line of a session is answered in the session, and the requester gives a verdict", async () => {
  const s = await as("asha", "session_start");
  await as("asha", "session_append", { id: s.id, lines: ['{"role":"user","text":"plan the rollout"}', '{"role":"assistant","text":"which regions are cleared?"}'] });
  const q = await as("asha", "todo_raise", { type: "context_clarification", to: fn.Infosec, payload: { question: "Which regions are cleared?" }, about: [{ session: s.id, entry: 2 }] });
  // the function asked reads the session through the TODO, with no share
  expect((await as("cy", "session_read", { id: s.id })).lines.length).toBe(2);
  await expect(as("bo", "session_read", { id: s.id })).rejects.toThrow(/not been shared/);

  const done = await as("cy", "todo_resolve", { id: q.id, outcome: "answered", answer: "EU and US" });
  expect(done.resolution.entry).toBe(3);
  const { lines } = await as("asha", "session_read", { id: s.id, from: 3 });
  expect(lines).toHaveLength(1);
  expect(lines[0].by).toBe(who.cy!.harness_id);
  expect(JSON.parse(lines[0].content)).toEqual({ type: "todo_resolution", todo: q.id, in_reply_to: 2, outcome: "answered", answer: "EU and US" });

  // the verdict values are seeded with the workspace
  const verdict = { enum: "todo_verdict", value: "sufficient" };
  expect((await as("asha", "todo_accept", { id: q.id, verdict })).resolution.accepted.verdict).toEqual(verdict);
  await as("asha", "session_end", { id: s.id });
});

test("an approval is stamped with the version it was given on, so it goes stale only when that version moves", async () => {
  const art = await as("asha", "artifact_create", { title: "Rollout plan", is_initiative: true, sections: [{ key: "plan", owner: fn.Engineering, content: "v1" }] });
  const approval = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Roll out" }, about: [{ artifact: art.id, section: "plan", version: 1 }], initiatives: [art.id] });
  // the plan moves on before Infosec looks at it: what they approve is version 2
  await as("asha", "artifact_write_section", { artifact: art.id, key: "plan", content: "v2" });
  const approved = await as("cy", "todo_resolve", { id: approval.id, outcome: "approved" });
  expect(approved.about).toEqual([{ artifact: art.id, section: "plan", version: 2 }]);
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([]);

  await as("asha", "artifact_write_section", { artifact: art.id, key: "plan", content: "v3" });
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([
    { todo: approval.id, type: "approach_approval", to: fn.Infosec, requester: who.asha!.harness_id, artifact: art.id, section: "plan", approved_version: 2, current_version: 3 },
  ]);

  // a new request revises the stale decision; the old one holds until the new one is approved
  const again = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Roll out, v3" }, about: [{ artifact: art.id, section: "plan" }], links: [{ rel: "revises", todo: approval.id }] });
  expect((await as("asha", "todo_get", { id: approval.id })).resolution.voided).toBeUndefined();
  await as("cy", "todo_resolve", { id: again.id, outcome: "approved" });
  const old = await as("asha", "todo_get", { id: approval.id });
  expect(old.resolution.voided).toMatchObject({ by: who.cy!.harness_id, cause: again.id });
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([]);

  const rolled = await as("bo", "initiative", { id: art.id });
  expect(rolled.id).toBe(art.id);
});

test("a TODO raised to replace another makes that one void; links that record an action are not written by hand", async () => {
  const first = await as("asha", "todo_raise", { type: "context_clarification", to: fn.Finance, payload: { question: "What is the cap?" } });
  await expect(as("bo", "todo_raise", { type: "context_clarification", to: fn.Infosec, payload: { question: "Mine now" }, links: [{ rel: "supersedes", todo: first.id }] })).rejects.toThrow(
    /only its requester/,
  );
  const second = await as("asha", "todo_raise", { type: "context_clarification", to: fn.Finance, payload: { question: "What is the cap for Q3?" }, links: [{ rel: "supersedes", todo: first.id }] });
  const gone = await as("asha", "todo_get", { id: first.id });
  expect(gone.state.value).toBe("withdrawn");
  expect(gone.events.at(-1)).toMatchObject({ cause: second.id });
  expect((await as("bo", "inbox")).map((t: any) => t.id)).not.toContain(first.id);

  for (const rel of ["escalation_of", "invalidated_by"])
    await expect(as("asha", "todo_raise", { type: "context_clarification", to: fn.Finance, payload: { question: "x" }, links: [{ rel, todo: second.id }] })).rejects.toThrow(/use todo_/);

  // stuck: Engineering's deadlock-breaker is cy, so the escalation lands in Infosec's inbox
  const esc = await as("asha", "todo_escalate", { id: second.id, question: "Finance has not answered; what cap do we plan with?" });
  expect(esc.to).toBe(fn.Infosec);
  expect((await as("asha", "waiting", { id: second.id })).waits_on).toContainEqual(expect.objectContaining({ todo: esc.id, rel: "escalation_of" }));
});

test("a background agent is scheduled and queued by its own function", async () => {
  const agent = await as("asha", "harness_create", { name: "Nightly budget check", function: fn.Finance });
  await expect(as("asha", "schedule_create", { harness: agent.id, cron: "0 2 * * *", prompt: "Check budgets" })).rejects.toThrow();
  const schedule = await as("bo", "schedule_create", { harness: agent.id, cron: "0 2 * * *", prompt: "Check budgets" });
  const run = await as("bo", "run_now", { schedule: schedule.id });
  expect(run.status).toBe("queued");
  expect((await as("bo", "run_list", { schedule: schedule.id })).map((r: any) => r.id)).toEqual([run.id]);
  // taken off the queue again, so no other test's compute area picks it up
  await sql`delete from runs where id = ${run.id}`;
  await as("bo", "schedule_delete", { schedule: schedule.id });
});

test("the company built this way exports in the shape of the schema", async () => {
  const doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  expect(doc.people.filter((p: any) => p.admin).map((p: any) => p.id)).toEqual([who.asha!.person_id]);
  expect(doc.enums.map((e: any) => e.key)).toContain("todo_verdict");
});
