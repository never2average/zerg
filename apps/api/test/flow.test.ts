// End to end through MCP over HTTP against a real Postgres (DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { exportWorkspace } from "../src/export";
import { handle } from "../src/server";
import { addFunction, addHarness, addPerson, addResource, createWorkspace, enrolDevice } from "../src/setup";
import { verifyGrant } from "../src/todos";

process.env.ZERG_GRANT_SECRET = "test-secret";
process.env.ZERG_OBJECT_STORE_URL = "s3://zerg-sessions";

const usd = { enum: "unit", value: "usd" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
const fn: Record<string, string> = {};
const who: Record<string, { person_id: string; harness_id: string; token: string }> = {};
const res: Record<string, string> = {};

async function connect(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
/** Call a tool as someone; returns the parsed result, or throws the refusal text. */
async function as(name: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = await connect(who[name]!.token);
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Test Co");
  for (const f of ["Engineering", "Finance", "Infosec"]) fn[f] = await addFunction(sql, ws, f);
  for (const [name, f] of [["asha", "Engineering"], ["bo", "Finance"], ["cy", "Infosec"]] as const) {
    const p = await addPerson(sql, ws, { name, function_id: fn[f]! });
    const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
    who[name] = { ...p, token: d.token };
  }
  res.cloud = await addResource(sql, ws, { function_id: fn.Finance!, name: "Cloud spend", class: "money" });
  res.data = await addResource(sql, ws, { function_id: fn.Infosec!, name: "Customer dataset", class: "data", access_levels: ["read"] });
});
afterAll(async () => {
  await server.stop(true);
  await sql.end();
});

test("a bad key is turned away", async () => {
  const r = await fetch(`${server.url}mcp`, { method: "POST", headers: { authorization: "Bearer zk_KEY-1_nope" }, body: "{}" });
  expect(r.status).toBe(401);
});

test("whoami and the company graph", async () => {
  const me = await as("asha", "whoami");
  expect(me.harness_id).toBe(who.asha!.harness_id);
  expect(me.function_name).toBe("Engineering");
  expect(me.device_id).toMatch(/^DEV-/);
  const c = await as("asha", "company");
  expect(c.functions.map((f: any) => f.name)).toEqual(["Engineering", "Finance", "Infosec"]);
  expect(c.functions[1].owns.resources[0].id).toBe(res.cloud);
});

let spend: string;
test("consumption approval: routed to the owner, decided only by the owner", async () => {
  const t = await as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: res.cloud, amount: { quantity: 5000, unit: usd }, purpose: "training run" } });
  spend = t.id;
  expect(t.to).toBe(fn.Finance);
  expect(t.state.value).toBe("open");
  expect((await as("bo", "inbox")).map((x: any) => x.id)).toContain(spend);
  expect((await as("cy", "inbox")).map((x: any) => x.id)).not.toContain(spend);
  expect(as("asha", "todo_resolve", { id: spend, outcome: "approved" })).rejects.toThrow(/another function/);
  expect(as("cy", "todo_get", { id: spend })).rejects.toThrow(/neither yours/);
  const done = await as("bo", "todo_resolve", { id: spend, outcome: "approved" });
  expect(done.state.value).toBe("resolved");
  expect(done.resolution.person).toBe(who.bo!.person_id);
  const claims = verifyGrant(done.resolution.grant.token)!;
  expect(claims.resource).toBe(res.cloud);
  expect(claims.harness).toBe(who.asha!.harness_id);
  expect(as("bo", "todo_resolve", { id: spend, outcome: "declined" })).rejects.toThrow(/not open/);
});

test("draws under the approval stop at the approved amount; refunds are contra rows", async () => {
  const d1 = await as("asha", "draw", { resource: res.cloud, amount: { quantity: 3000, unit: usd }, todo: spend });
  expect(d1.remaining).toBe(2000);
  expect(as("asha", "draw", { resource: res.cloud, amount: { quantity: 2500, unit: usd }, todo: spend })).rejects.toThrow(/exceeds/);
  expect(as("bo", "draw", { resource: res.cloud, amount: { quantity: 1, unit: usd }, todo: spend })).rejects.toThrow(/not approved for this harness/);
  expect(as("asha", "draw", { resource: res.cloud, amount: { quantity: 1, unit: { enum: "unit", value: "doubloon" } }, todo: spend })).rejects.toThrow(/not a value/);
  const r = await as("asha", "refund", { consumption: d1.id, quantity: 1000 });
  expect(r.refunded).toBe(1000);
  expect((await as("asha", "draw", { resource: res.cloud, amount: { quantity: 2500, unit: usd }, todo: spend })).remaining).toBe(500);
  expect(as("asha", "refund", { consumption: d1.id, quantity: 2500 })).rejects.toThrow(/left to refund/);
  expect(sql`update consumptions set quantity = 1 where id = ${d1.id}`.execute()).rejects.toThrow(/append-only/);
});

test("budget: created by an approved TODO, then drawn on without asking, up to its limit", async () => {
  const t = await as("asha", "todo_raise", {
    type: "resource_budget_crud",
    payload: { op: "create", budget: { resource: res.cloud, members: [who.asha!.person_id], limit: { quantity: 1000, unit: usd }, period: { enum: "period", value: "month" } }, reason: "small experiments" },
  });
  expect(t.to).toBe(fn.Finance);
  await as("bo", "todo_resolve", { id: t.id, outcome: "approved" });
  const c = await as("asha", "company", { function: fn.Finance });
  const budget = c.functions[0].owns.allocations[0];
  expect(budget.limit.quantity).toBe(1000);
  expect(budget.members).toEqual([who.asha!.person_id]);
  expect((await as("asha", "draw", { resource: res.cloud, amount: { quantity: 600, unit: usd }, budget: budget.id })).remaining).toBe(400);
  expect(as("asha", "draw", { resource: res.cloud, amount: { quantity: 600, unit: usd }, budget: budget.id })).rejects.toThrow(/over its limit/);
  expect(as("cy", "draw", { resource: res.cloud, amount: { quantity: 1, unit: usd }, budget: budget.id })).rejects.toThrow(/not a member/);
  const up = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: budget.id, budget: { limit: { quantity: 2000, unit: usd } } } });
  await as("bo", "todo_resolve", { id: up.id, outcome: "approved" });
  expect((await as("asha", "draw", { resource: res.cloud, amount: { quantity: 600, unit: usd }, budget: budget.id })).remaining).toBe(800);
  const [chg] = await sql`select from_value, to_value, cause from changes where entity = ${budget.id} and field = 'limit'`;
  expect(chg.from_value.quantity).toBe(1000);
  expect(chg.cause).toBe(up.id);
});

test("data access: asked for by level, granted by the owning function", async () => {
  expect(as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: res.data, access: { enum: "access_level", value: "admin" }, purpose: "x" } })).rejects.toThrow(/does not offer/);
  const t = await as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: res.data, access: { enum: "access_level", value: "read" }, purpose: "eval set" } });
  expect(t.to).toBe(fn.Infosec);
  const done = await as("cy", "todo_resolve", { id: t.id, outcome: "approved" });
  expect(done.resolution.grant.access.value).toBe("read");
  expect(verifyGrant(done.resolution.grant.token)!.access).toEqual({ enum: "access_level", value: "read" });
});

test("context clarification, hold and withdraw", async () => {
  expect(as("asha", "todo_raise", { type: "context_clarification", payload: { question: "Where may this data live?" } })).rejects.toThrow(/which function/);
  const q = await as("asha", "todo_raise", { type: "context_clarification", to: fn.Infosec, payload: { question: "Where may this data live?" } });
  expect((await as("cy", "todo_set_state", { id: q.id, state: "on_hold", note: "checking" })).state.value).toBe("on_hold");
  expect(as("cy", "todo_set_state", { id: q.id, state: "withdrawn" })).rejects.toThrow(/only the requester/);
  const a = await as("cy", "todo_resolve", { id: q.id, outcome: "answered", answer: "EU only" });
  expect(a.resolution.answer).toBe("EU only");
  expect(a.events.map((e: any) => e.state.value)).toEqual(["open", "on_hold", "resolved"]);
  const w = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Finance, payload: { summary: "Prepay a year" } });
  expect((await as("asha", "todo_set_state", { id: w.id, state: "withdrawn" })).state.value).toBe("withdrawn");
  const list = await as("asha", "todo_list");
  expect(Object.keys(list)).toEqual(["context_clarification", "approach_approval", "resource_consumption_approval", "resource_budget_crud"]);
  expect(list.context_clarification.length).toBe(1);
});

test("artifact sections belong to one function each", async () => {
  const a = await as("asha", "artifact_create", {
    title: "Large training run",
    is_initiative: true,
    sections: [{ key: "plan", owner: fn.Engineering, content: "v1" }, { key: "budget", owner: fn.Finance, content: "ignored: not mine" }],
  });
  expect(a.sections.find((s: any) => s.key === "budget").content).toBeUndefined();
  expect(as("asha", "artifact_write_section", { artifact: a.id, key: "budget", content: "free money" })).rejects.toThrow(/owned by/);
  const b = await as("bo", "artifact_write_section", { artifact: a.id, key: "budget", content: "5000 usd approved", sources: [spend] });
  expect(b.version).toBe(2);
  expect(b.sections.find((s: any) => s.key === "budget").version).toBe(2);
  expect(as("bo", "artifact_set_status", { artifact: a.id, status: "done" })).rejects.toThrow(/opened/);
  expect((await as("asha", "artifact_set_status", { artifact: a.id, status: "active" })).status.value).toBe("active");
  const t = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Use the dataset" }, initiatives: [a.id], links: [{ rel: "depends_on", todo: spend }] });
  expect(t.initiatives).toEqual([a.id]);
  expect(t.links[0].todo).toBe(spend);
});

test("switching to a shared harness from the library", async () => {
  const shared = await addHarness(sql, ws, { name: "Finance close", function_id: fn.Finance! });
  const lib = await as("bo", "harness_library");
  expect(lib.find((h: any) => h.id === shared).can_switch).toBe(true);
  expect(as("asha", "harness_switch", { harness: shared })).rejects.toThrow(/not a player/);
  await as("bo", "harness_switch", { harness: shared });
  const me = await as("bo", "whoami");
  expect(me.harness_id).toBe(shared);
  expect(me.person_id).toBe(who.bo!.person_id);
  const s = await as("bo", "session_start", {});
  expect(s.uri).toBe(`s3://zerg-sessions/${ws}/${shared}/${s.id}.jsonl`);
  const [row] = await sql`select harness_id, device_id, person_id from sessions where id = ${s.id}`;
  expect(row.harness_id).toBe(shared);
  expect(row.device_id).toBe(me.device_id);
  const [chg] = await sql`select to_value from changes where entity = ${who.bo!.person_id} and field = 'active_harness'`;
  expect(chg.to_value).toBe(shared);
});

test("a revoked harness can no longer act", async () => {
  await sql`update harnesses set revoked_at = now() where id = ${who.cy!.harness_id}`;
  const r = await fetch(`${server.url}mcp`, { method: "POST", headers: { authorization: `Bearer ${who.cy!.token}` }, body: "{}" });
  expect(r.status).toBe(401);
});

test("the stored workspace exports in the shape of the schema", async () => {
  const doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  expect(doc.consumptions.length).toBe(5);
  expect(doc.harnesses.length).toBe(4);
});
