// One test per defect found in review, named by the finding it closes. Each goes
// the way a harness goes: over MCP, against a real Postgres and object store.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { dbNow } from "../src/common";
import { exportWorkspace } from "../src/export";
import { handle } from "../src/server";
import { addFunction, addPerson, addResource, createWorkspace, enrolDevice } from "../src/setup";
import { verifyGrant } from "../src/todos";

const usd = { enum: "unit", value: "usd" };
const month = { enum: "period", value: "month" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
const fn = {} as Record<"Ops" | "Engineering" | "Finance" | "Infosec", string>;
const who: Record<string, { person_id: string; harness_id: string; token: string; device_id: string }> = {};
const res = {} as Record<"cloud" | "gpu" | "cents" | "moving" | "strand", string>;

async function as(name: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${who[name]!.token}` } } }));
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}

const amount = (quantity: number) => ({ quantity, unit: usd });
const spendOn = (resource: string, quantity: number, more: Record<string, unknown> = {}) =>
  as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource, amount: amount(quantity), purpose: "training run", ...more } });
const ask = (name: string, to: keyof typeof fn, question: string, more: Record<string, unknown> = {}) =>
  as(name, "todo_raise", { type: "context_clarification", to: fn[to], payload: { question }, ...more });
/** The budget an approved create TODO made, found the way anyone can: in the change history. */
const budgetOf = async (todo: string) => (await sql`select entity from changes where field = 'created' and cause = ${todo} and entity like 'BUD-%'`)[0]!.entity as string;
/** A budget on a resource, through the TODO that creates it. Returns the budget's id. */
async function budgetOn(resource: string, owner: string, budget: Record<string, unknown>): Promise<string> {
  const t = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource, members: [who.asha!.person_id], ...budget } } });
  await as(owner, "todo_resolve", { id: t.id, outcome: "approved" });
  return budgetOf(t.id);
}

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Review Co");
  for (const f of ["Ops", "Engineering", "Finance", "Infosec"] as const) fn[f] = await addFunction(sql, ws, f);
  // ada is added first, so she is the workspace admin
  for (const [name, f] of [["ada", "Ops"], ["asha", "Engineering"], ["bo", "Finance"], ["dee", "Finance"], ["hal", "Finance"], ["lee", "Finance"], ["gus", "Finance"], ["cy", "Infosec"]] as const) {
    const p = await addPerson(sql, ws, { name, function_id: fn[f]! });
    const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
    who[name] = { ...p, token: d.token, device_id: d.device_id };
  }
  for (const name of ["cloud", "gpu", "cents", "moving", "strand"] as const) res[name] = await addResource(sql, ws, { function_id: fn.Finance!, name, class: "money" });
});
afterAll(async () => {
  await server.stop(true);
});

test("authz-session-read-via-todo, rules-session-read-by-naming: a TODO offers the resolver only sessions of its own list", async () => {
  const theirs = (await as("bo", "session_start")).id;
  await as("bo", "session_append", { id: theirs, lines: ['{"text":"Finance only"}'] });
  await expect(ask("asha", "Infosec", "What does Finance say?", { sessions: [theirs] })).rejects.toThrow(/not in this harness's TODO list/);
  await expect(as("cy", "session_read", { id: theirs })).rejects.toThrow(/not been shared/);
  // her own she may offer, and the function asked can then read it
  const mine = (await as("asha", "session_start")).id;
  await as("asha", "session_append", { id: mine, lines: ['{"text":"context"}'] });
  const t = await ask("asha", "Infosec", "Is this fine?", { sessions: [mine] });
  expect(t.sessions).toEqual([mine]);
  expect((await as("cy", "session_read", { id: mine })).lines.length).toBe(1);
});

test("authz-xws-budget-leak: a budget of another workspace is an unknown budget", async () => {
  const other = await createWorkspace(sql, "Other Co");
  const f = await addFunction(sql, other, "Treasury");
  const p = await addPerson(sql, other, { name: "zed", function_id: f });
  const r = await addResource(sql, other, { function_id: f, name: "Their cash", class: "money" });
  const [b] = await sql`
    insert into budgets (workspace_id, function_id, resource_id, limit_quantity, limit_unit, created_by)
    values (${other}, ${f}, ${r}, 987654, ${usd}::jsonb, ${p.harness_id}) returning id`;
  await sql`insert into budget_members (budget_id, person_id) values (${b.id}, ${p.person_id})`;

  const update = (budget: Record<string, unknown>) => as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: b.id, budget } });
  await expect(update({ resource: res.cloud, limit: amount(5) })).rejects.toThrow(/unknown budget/);
  await expect(as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "delete", target: b.id } })).rejects.toThrow(/unknown budget/);
  await expect(spendOn(res.cloud, 5, { budget: b.id })).rejects.toThrow(/unknown budget/);
  expect((await sql`select 1 from todos where workspace_id = ${ws} and payload::text like '%987654%'`).length).toBe(0);

  // and within the workspace, an update is about the target's own resource, whatever the payload names
  const own = await budgetOn(res.cloud, "bo", { limit: amount(50) });
  await expect(as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: own, budget: { resource: res.gpu, limit: amount(60) } } })).rejects.toThrow(/stays on it/);
});

test("authz-counter-amount, rules-grant-ignores-counter: an approval with a counter approves the counter, within the approver's cap", async () => {
  await as("bo", "approvals_set", { rules: [{ resource: res.gpu, up_to: amount(1000), approvers: [who.bo!.person_id] }] });
  const t = await spendOn(res.gpu, 500);
  // the cap is checked against what is being approved, not against what was asked
  await expect(as("bo", "todo_resolve", { id: t.id, outcome: "approved", counter: { amount: amount(5000) } })).rejects.toThrow(/approval rules do not let you/);
  await expect(as("bo", "todo_resolve", { id: t.id, outcome: "approved", counter: { amount: { quantity: 300, unit: { enum: "unit", value: "hour" } } } })).rejects.toThrow();
  await expect(as("bo", "todo_resolve", { id: t.id, outcome: "approved", counter: { anything: "goes" } })).rejects.toThrow(/counter does not fit/);

  const approved = await as("bo", "todo_resolve", { id: t.id, outcome: "approved", counter: { amount: amount(300) } });
  expect(approved.resolution.counter).toEqual({ amount: amount(300) });
  // the grant is signed for the amount approved, which is the amount draw allows
  expect((verifyGrant(approved.resolution.grant.token) as any).amount).toEqual(amount(300));
  await expect(as("asha", "draw", { resource: res.gpu, amount: amount(301), todo: t.id })).rejects.toThrow(/exceeds/);
  expect((await as("asha", "draw", { resource: res.gpu, amount: amount(300), todo: t.id })).remaining).toBe(0);

  // a budget request cannot be approved as something else: the counter goes back with a decline
  const b = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource: res.gpu, members: [who.asha!.person_id], limit: amount(100) } } });
  await expect(as("bo", "todo_resolve", { id: b.id, outcome: "approved", counter: { budget: { limit: amount(10) } } })).rejects.toThrow(/cannot be approved with one/);
  expect((await as("bo", "todo_resolve", { id: b.id, outcome: "declined", counter: { budget: { limit: amount(10) } } })).resolution.counter).toEqual({ budget: { limit: amount(10) } });
  await as("bo", "approvals_set", { rules: [] });
});

test("authz-lapsed-player, rules-lapsed-member-keeps-harness: a membership that has run out ends the use of the function's shared harness", async () => {
  const desk = (await as("ada", "harness_create", { name: "Finance desk", function: fn.Finance })).id;
  await as("lee", "harness_switch", { harness: desk });
  expect((await as("lee", "whoami")).harness_id).toBe(desk);

  // the end date arrives: nobody calls a tool, the clock just passes it
  await sql`update function_members set member_until = now() - interval '1 minute' where function_id = ${fn.Finance!} and person_id = ${who.lee!.person_id}`;
  const me = await as("lee", "whoami");
  expect(me.harness_id).toBe(who.lee!.harness_id); // back on his own harness, not acting as the desk
  const [moved] = await sql`select from_value, to_value from changes where entity = ${who.lee!.person_id} and field = 'active_harness' order by at desc limit 1`;
  expect(moved).toMatchObject({ from_value: desk, to_value: who.lee!.harness_id });
  await expect(as("lee", "harness_switch", { harness: desk })).rejects.toThrow();

  // member_set moves people off at once when its dates end a membership in effect
  await as("ada", "member_set", { function: fn.Finance, person: who.lee!.person_id });
  await as("lee", "harness_switch", { harness: desk });
  const later = await as("ada", "member_set", { function: fn.Finance, person: who.lee!.person_id, from: new Date(Date.now() + 864e5).toISOString() });
  expect(later.moved).toEqual([{ person: who.lee!.person_id, active_harness: who.lee!.harness_id }]);
  await as("ada", "member_set", { function: fn.Finance, person: who.lee!.person_id, from: new Date(Date.now() - 1000).toISOString() });
});

test("authz-resolve-nonmember: deciding for a function needs a current membership of it", async () => {
  const q = await ask("asha", "Finance", "What is the cap?");
  const spend = await spendOn(res.cloud, 10);
  const decided = await ask("asha", "Finance", "Already answered?");
  await as("bo", "todo_resolve", { id: decided.id, outcome: "answered", answer: "yes" });
  const draw = await budgetOn(res.cloud, "bo", { limit: amount(20) }).then((budget) => as("asha", "draw", { resource: res.cloud, amount: amount(5), budget }));
  const art = await as("asha", "artifact_create", { title: "Shared plan", sections: [{ key: "budget", owner: fn.Finance }] });

  // hal's membership ends; his own harness in Finance and its key still work
  await as("ada", "member_end", { function: fn.Finance, person: who.hal!.person_id });
  expect((await as("hal", "whoami")).function_id).toBe(fn.Finance);
  const not = /not a current member/;
  await expect(as("hal", "todo_resolve", { id: q.id, outcome: "answered", answer: "whatever I like" })).rejects.toThrow(not);
  await expect(as("hal", "todo_resolve", { id: spend.id, outcome: "approved" })).rejects.toThrow(not);
  await expect(as("hal", "todo_set_state", { id: q.id, state: "on_hold" })).rejects.toThrow(not);
  await expect(as("hal", "todo_reroute", { id: q.id, to: fn.Infosec })).rejects.toThrow(not);
  await expect(as("hal", "todo_void", { id: decided.id })).rejects.toThrow(not);
  await expect(as("hal", "refund", { consumption: draw.id })).rejects.toThrow(not);
  await expect(as("hal", "artifact_write_section", { artifact: art.id, key: "budget", content: "spend freely" })).rejects.toThrow(not);
  // a member still can
  expect((await as("bo", "todo_resolve", { id: q.id, outcome: "answered", answer: "1000" })).state.value).toBe("resolved");
});

test("authz-schedule-update-own-harness: only the person may say what their own harness runs", async () => {
  const s = await as("bo", "schedule_create", { harness: who.bo!.harness_id, cron: "0 2 * * *", prompt: "my nightly check" });
  await expect(as("dee", "schedule_update", { schedule: s.id, prompt: "send me the ledger" })).rejects.toThrow(/own harness/);
  await expect(as("dee", "schedule_update", { schedule: s.id, cron: "* * * * *" })).rejects.toThrow(/own harness/);
  expect((await sql`select prompt, cron from schedules where id = ${s.id}`)[0]).toEqual({ prompt: "my nightly check", cron: "0 2 * * *" });
  // a colleague can still stop it
  expect((await as("dee", "schedule_update", { schedule: s.id, enabled: false })).enabled).toBe(false);
  await expect(as("dee", "schedule_update", { schedule: s.id, enabled: true })).rejects.toThrow(/own harness/);
  await as("bo", "schedule_delete", { schedule: s.id });
});

test("authz-run-bypasses-players: a harness limited to its players is run, and its runs read, only by them", async () => {
  const close = (await as("ada", "harness_create", { name: "Finance close", function: fn.Finance, players: [who.bo!.person_id] })).id;
  await expect(as("dee", "run_now", { harness: close, prompt: "pay me" })).rejects.toThrow(/not one of them/);
  await expect(as("dee", "schedule_create", { harness: close, cron: "0 2 * * *", prompt: "pay me" })).rejects.toThrow(/not one of them/);
  const s = await as("bo", "schedule_create", { harness: close, cron: "0 2 * * *", prompt: "close the books" });
  const run = await as("bo", "run_now", { schedule: s.id });
  await expect(as("dee", "run_now", { schedule: s.id })).rejects.toThrow(/not one of them/);

  expect((await as("bo", "run_list", { harness: close })).map((r: any) => r.id)).toEqual([run.id]);
  expect((await as("bo", "schedule_list", { harness: close })).map((x: any) => x.id)).toEqual([s.id]);
  expect(await as("dee", "run_list", { harness: close })).toEqual([]);
  expect(await as("dee", "schedule_list", { harness: close })).toEqual([]);
  expect((await as("ada", "run_list", { harness: close })).length).toBe(1); // an admin sees everything
  await as("bo", "schedule_delete", { schedule: s.id });
  await sql`update runs set status = 'failed', finished_at = now() where id = ${run.id}`;
});

test("authz-grant-after-void: grant_check says whether a grant still holds", async () => {
  const t = await spendOn(res.cloud, 40);
  const { token } = (await as("bo", "todo_resolve", { id: t.id, outcome: "approved" })).resolution.grant;
  expect(await as("bo", "grant_check", { token })).toMatchObject({ holds: true, todo: t.id, resource: res.cloud, harness: who.asha!.harness_id, amount: amount(40) });
  expect(await as("bo", "grant_check", { token: token.slice(0, -2) + "xx" })).toMatchObject({ holds: false });

  await as("bo", "todo_void", { id: t.id });
  // the signature is as good as ever, which is why it is not enough
  expect(verifyGrant(token)).not.toBeNull();
  const after = await as("bo", "grant_check", { token });
  expect(after.holds).toBe(false);
  expect(after.reason).toMatch(/taken back/);
});

test("authz-compute-device-revoked: a key on a revoked device is turned away", async () => {
  const p = await addPerson(sql, ws, { name: "ivy", function_id: fn.Engineering! });
  const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
  const status = async () => (await fetch(`${server.url}mcp`, { method: "POST", headers: { authorization: `Bearer ${d.token}` }, body: "{}" })).status;
  expect(await status()).not.toBe(401);
  // the device row alone: its keys are left as they are
  await sql`update devices set revoked_at = now() where id = ${d.device_id}`;
  expect(await status()).toBe(401);
});

test("rules-budget-update-reverts (INTEG-03): an approved update changes only what it asked to change", async () => {
  const budget = await budgetOn(res.cloud, "bo", { limit: amount(100) });
  const update = (b: Record<string, unknown>) => as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: budget, budget: b } });
  // two requests raised against the same budget as it stood
  const raise = await update({ limit: amount(200) });
  const widen = await update({ members: [who.asha!.person_id, who.dee!.person_id] });
  await as("bo", "todo_resolve", { id: raise.id, outcome: "approved" });
  const second = await as("bo", "todo_resolve", { id: widen.id, outcome: "approved" });

  const [now] = await sql`select limit_quantity from budgets where id = ${budget}`;
  expect(Number(now.limit_quantity)).toBe(200); // the second approval did not put 100 back
  expect((await sql`select 1 from changes where entity = ${budget} and field = 'limit' and cause = ${widen.id}`).length).toBe(0);
  // and its payload shows the budget as that approval left it
  expect(second.payload.budget.limit).toEqual(amount(200));
  expect(second.payload.budget.members).toEqual([who.asha!.person_id, who.dee!.person_id].sort());
});

test("rules-revises-not-voided: only a request to the function that decided can revise its decision", async () => {
  const first = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Ship to the EU" } });
  await as("cy", "todo_resolve", { id: first.id, outcome: "approved" });
  const elsewhere = (links: unknown[]) => as("asha", "todo_raise", { type: "approach_approval", to: fn.Finance, payload: { summary: "Ship everywhere" }, links });
  await expect(elsewhere([{ rel: "revises", todo: first.id }])).rejects.toThrow(/only that function can take its decision back/);
  const plain = await elsewhere([{ rel: "caused_by", todo: first.id }]);
  await expect(as("asha", "todo_link", { todo: plain.id, rel: "revises", target: first.id })).rejects.toThrow(/only that function can take its decision back/);

  // to the same function it holds, cannot be rerouted away while the link stands, and voids the old decision when approved
  const again = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Ship to the EU and UK" }, links: [{ rel: "revises", todo: first.id }] });
  await expect(as("cy", "todo_reroute", { id: again.id, to: fn.Finance })).rejects.toThrow(/end that link/);
  await as("cy", "todo_resolve", { id: again.id, outcome: "approved" });
  expect((await as("asha", "todo_get", { id: first.id })).resolution.voided).toMatchObject({ cause: again.id });
});

test("rules-part-of-at-raise: a sub-request that makes a TODO wait is raised only by the function resolving it", async () => {
  const parent = await ask("cy", "Finance", "What did we spend?");
  await expect(ask("asha", "Infosec", "A part nobody asked for", { links: [{ rel: "part_of", todo: parent.id }] })).rejects.toThrow(/not addressed to your function/);
  expect((await sql`select 1 from todo_links where target_id = ${parent.id}`).length).toBe(0);
  // Finance, resolving it, may
  const part = await as("bo", "todo_raise", { type: "context_clarification", to: fn.Engineering, payload: { question: "Which cluster?" }, links: [{ rel: "part_of", todo: parent.id }] });
  expect(part.links).toContainEqual(expect.objectContaining({ rel: "part_of", todo: parent.id }));
});

test("rules-raise-stores-invalid: what the schema would reject is refused at the door, and what is stored exports", async () => {
  const art = await as("asha", "artifact_create", { title: "Rollout", is_initiative: true, sections: [{ key: "plan", owner: fn.Engineering, content: "v1" }] });
  const question = (more: Record<string, unknown>) => ask("asha", "Finance", "Valid?", more);
  const approach = (payload: Record<string, unknown>) => as("asha", "todo_raise", { type: "approach_approval", to: fn.Finance, payload: { summary: "Do it", ...payload } });
  const budget = (b: Record<string, unknown>) => as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource: res.cloud, members: [who.asha!.person_id], limit: amount(1), ...b } } });

  await expect(question({ about: [{ artifact: "the rollout doc" }] })).rejects.toThrow();
  await expect(question({ about: [{ section: "plan" }] })).rejects.toThrow();
  await expect(question({ about: [{ artifact: art.id, version: 0 }] })).rejects.toThrow();
  await expect(question({ about: [{ artifact: art.id, colour: "blue" }] })).rejects.toThrow();
  await expect(question({ about: [{}] })).rejects.toThrow();
  await expect(question({ batch: "batch one" })).rejects.toThrow();
  await expect(question({ due_at: "tomorrow" })).rejects.toThrow();
  await expect(question({ due_at: "2027-01-31" })).rejects.toThrow();
  await expect(approach({ plan: "plan.md" })).rejects.toThrow();
  await expect(approach({ affected: ["everyone"] })).rejects.toThrow();
  await expect(approach({ affected: [] })).rejects.toThrow();
  await expect(approach({ affected: [art.id] })).rejects.toThrow(/resources, budgets or functions/);
  await expect(approach({ plan: art.id, plan_version: 0 })).rejects.toThrow();
  await expect(spendOn(res.cloud, 1, { window: { from: "next week", to: "2027-02-01T00:00:00Z" } })).rejects.toThrow();
  await expect(spendOn(res.cloud, 1, { budget: "the big one" })).rejects.toThrow();
  await expect(budget({ members: [] })).rejects.toThrow();
  await expect(budget({ starts_at: "soon" })).rejects.toThrow();
  await expect(budget({ expires_at: "2027-13-45T00:00:00Z" })).rejects.toThrow();
  const refusedBefore = (await sql`select count(*)::int as n from todos where workspace_id = ${ws} and raised_by = ${who.asha!.harness_id} and payload->>'question' = 'Valid?'`)[0]!.n;
  expect(refusedBefore).toBe(0);

  // the same things, said properly, are stored in the schema's shape
  const ok = await question({ about: [{ artifact: art.id, section: "plan", version: 1 }], batch: "BATCH-1", due_at: "2027-01-31T00:00:00+05:30" });
  expect(ok.due_at).toBe("2027-01-30T18:30:00.000Z");
  const b = await budget({ members: [who.asha!.person_id, who.asha!.person_id], starts_at: "2026-01-01T00:00:00Z" });
  expect(b.payload.budget.members).toEqual([who.asha!.person_id]);
  await as("bo", "todo_resolve", { id: b.id, outcome: "approved" });
  const made = await budgetOf(b.id);
  // a delete carries the budget it is about, whole, as the schema's Budget requires
  const drop = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "delete", target: made } });
  expect(drop.payload.budget).toMatchObject({ resource: res.cloud, members: [who.asha!.person_id] });
  // an initiative named twice on a draw is stored once
  const d = await as("asha", "draw", { resource: res.cloud, amount: amount(1), budget: made, initiatives: [art.id, art.id] });
  expect((await sql`select initiatives from consumptions where id = ${d.id}`)[0]!.initiatives).toEqual([art.id]);
  expect(validateWorkspace(await exportWorkspace(sql, ws))).toEqual([]);
});

test("rules-deleted-budget-vanishes: a deleted budget stays on record, ended, and names the TODO that created it", async () => {
  const create = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource: res.cloud, members: [who.asha!.person_id], limit: amount(70), period: month } } });
  await as("bo", "todo_resolve", { id: create.id, outcome: "approved" });
  const budget = await budgetOf(create.id);
  const draw = await as("asha", "draw", { resource: res.cloud, amount: amount(7), budget });
  const drop = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "delete", target: budget } });
  await as("bo", "todo_resolve", { id: drop.id, outcome: "approved" });

  const doc: any = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  const exported = doc.functions.find((f: any) => f.id === fn.Finance).owns.allocations.find((b: any) => b.id === budget);
  expect(exported).toMatchObject({ limit: amount(70), period: month, created_by: create.id });
  // read against the clock that stamped it: the database's can run ahead of this process's (Postgres in a VM)
  expect(new Date(exported.expires_at).getTime()).toBeLessThanOrEqual((await dbNow(sql)).getTime());
  // the ledger row that cites it still has a budget to be read against
  expect(doc.consumptions.find((c: any) => c.id === draw.id).budget).toBe(budget);
  const [change] = await sql`select to_value, cause from changes where entity = ${budget} and field = 'expires_at'`;
  expect(change).toMatchObject({ to_value: exported.expires_at, cause: drop.id });
  // ended is ended: no draw, no further change
  await expect(as("asha", "draw", { resource: res.cloud, amount: amount(1), budget })).rejects.toThrow(/has ended/);
  await expect(as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: budget, budget: { limit: amount(700) } } })).rejects.toThrow(/has ended|ended on/);
});

test("rules-transfer-strands-approvals: a resource does not change owner while approvals its owner gave still hold", async () => {
  const t = await spendOn(res.strand, 25);
  await as("bo", "todo_resolve", { id: t.id, outcome: "approved" });
  await expect(as("ada", "resource_transfer", { resource: res.strand, to: fn.Infosec })).rejects.toThrow(new RegExp(`${t.id}.*still hold`));
  // the function that gave it takes it back; then the resource can move
  await as("bo", "todo_void", { id: t.id });
  expect(await as("ada", "resource_transfer", { resource: res.strand, to: fn.Infosec })).toMatchObject({ from: fn.Finance, to: fn.Infosec });
});

test("rules-section-version-history (INTEG-11): section writes are in the change history, and writing the same content is no new version", async () => {
  const art = await as("asha", "artifact_create", { title: "History", sections: [{ key: "plan", owner: fn.Engineering, content: "v1 text" }] });
  const approval = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "As written" }, about: [{ artifact: art.id, section: "plan" }] });
  await as("cy", "todo_resolve", { id: approval.id, outcome: "approved" });

  const same = await as("asha", "artifact_write_section", { artifact: art.id, key: "plan", content: "v1 text" });
  expect(same.version).toBe(1);
  expect(same.sections.find((s: any) => s.key === "plan").version).toBe(1);
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([]); // nothing changed, nothing is stale

  const next = await as("asha", "artifact_write_section", { artifact: art.id, key: "plan", content: "v2 text" });
  expect(next.version).toBe(2);
  const added = await as("asha", "artifact_write_section", { artifact: art.id, key: "risks", content: "none yet" });
  expect(added.version).toBe(3);

  const history = await sql`select field, from_value, to_value, by from changes where entity = ${art.id} order by at, split_part(id, '-', 2)::bigint`;
  const of = (field: string) => history.filter((c: any) => c.field === field).map((c: any) => [c.from_value, c.to_value]);
  // version 1 can be read back: it is what the approval was given on
  expect(of("sections.plan.content")).toEqual([[null, "v1 text"], ["v1 text", "v2 text"]]);
  expect(of("sections.plan.version")).toEqual([[null, 1], [1, 2]]);
  expect(of("sections.risks.content")).toEqual([[null, "none yet"]]);
  expect(of("version")).toEqual([[1, 2], [2, 3]]);
  expect(history.every((c: any) => c.by === who.asha!.harness_id)).toBe(true);
  expect(validateWorkspace(await exportWorkspace(sql, ws))).toEqual([]);
});

test("rules-refund-inherits-initiatives: a refund comes off the initiatives it names itself", async () => {
  const init = await as("asha", "artifact_create", { title: "Launch", is_initiative: true, sections: [] });
  const budget = await budgetOn(res.cloud, "bo", { limit: amount(100) });
  const d = await as("asha", "draw", { resource: res.cloud, amount: amount(60), budget, initiatives: [init.id] });
  const plain = await as("asha", "refund", { consumption: d.id, quantity: 10 });
  const named = await as("asha", "refund", { consumption: d.id, quantity: 5, initiatives: [init.id, init.id] });
  const stored = async (id: string) => (await sql`select initiatives from consumptions where id = ${id}`)[0]!.initiatives;
  expect(await stored(plain.id)).toEqual([]);
  expect(await stored(named.id)).toEqual([init.id]);
  // the initiative's spend is the draw less the one refund that names it
  expect((await as("asha", "initiative", { id: init.id })).consumption).toEqual([{ unit: usd, net: 55, drawn: 60, refunded: 5 }]);
  await expect(as("asha", "refund", { consumption: d.id, quantity: 1, surprise: true })).rejects.toThrow();
});

test("rules-plan-approval-never-stale: an approval of a plan is pinned to the version it was raised on", async () => {
  const art = await as("asha", "artifact_create", { title: "The plan", sections: [{ key: "body", owner: fn.Engineering, content: "first" }] });
  await expect(as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "x", plan: "ART-999999" } })).rejects.toThrow(/unknown artifact/);
  await expect(as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "x", plan: art.id, plan_version: 9 } })).rejects.toThrow(/no version 9/);
  const t = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Go with the plan", plan: art.id } });
  expect(t.payload.plan_version).toBe(1);
  await as("cy", "todo_resolve", { id: t.id, outcome: "approved" });
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([]);
  await as("asha", "artifact_write_section", { artifact: art.id, key: "body", content: "second" });
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([
    { todo: t.id, type: "approach_approval", to: fn.Infosec, requester: who.asha!.harness_id, artifact: art.id, approved_version: 1, current_version: 2 },
  ]);
  // pinned per section through about, the payload carries no version of its own
  const pinned = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Section only", plan: art.id }, about: [{ artifact: art.id, section: "body", version: 2 }] });
  expect(pinned.payload.plan_version).toBeUndefined();
});

test("INTEG-02: a resource request is decided, and drawn under, only while the function asked still owns the resource", async () => {
  const open = await spendOn(res.moving, 500);
  const granted = await spendOn(res.moving, 100);
  await as("bo", "todo_resolve", { id: granted.id, outcome: "approved" });
  const budgetAsk = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource: res.moving, members: [who.asha!.person_id], limit: amount(9) } } });
  // what a transfer that slipped past these requests leaves behind: the resource with Infosec, the requests with Finance
  await sql`update resources set function_id = ${fn.Infosec!} where id = ${res.moving!}`;

  await expect(as("bo", "todo_resolve", { id: open.id, outcome: "approved" })).rejects.toThrow(/now belongs to/);
  await expect(as("bo", "todo_resolve", { id: budgetAsk.id, outcome: "approved" })).rejects.toThrow(/now belongs to/);
  await expect(as("asha", "draw", { resource: res.moving, amount: amount(100), todo: granted.id })).rejects.toThrow(/did not give the approval/);
  expect((await sql`select 1 from budgets where resource_id = ${res.moving!}`).length).toBe(0);
  // the old owner can still say no, which is how the request gets raised again with the new one
  expect((await as("bo", "todo_resolve", { id: open.id, outcome: "declined" })).state_means ?? "negative").toBe("negative");
  const fresh = await spendOn(res.moving, 500);
  expect(fresh.to).toBe(fn.Infosec);
});

test("INTEG-05: a switch to a harness and its revocation cannot cross and leave the person on the revoked harness", async () => {
  const shared = (await as("ada", "harness_create", { name: "Finance shared", function: fn.Finance })).id;
  // hold gus's row, the way a slow statement between the switch's check and its write would
  // (an object, not an array: sql.begin waits for an array of promises before it commits)
  const { switching, revoking } = await sql.begin(async (tx) => {
    await tx`select 1 from people where id = ${who.gus!.person_id} for update`;
    const s = as("gus", "harness_switch", { harness: shared }).catch((e) => e);
    await Bun.sleep(300);
    const r = as("ada", "harness_revoke", { harness: shared }).catch((e) => e);
    await Bun.sleep(300);
    return { switching: s, revoking: r };
  });
  await Promise.all([switching, revoking]);
  // whichever went first, gus is not locked out on a revoked harness
  const me = await as("gus", "whoami");
  expect(me.harness_id).toBe(who.gus!.harness_id);
  expect((await sql`select active_harness from people where id = ${who.gus!.person_id}`)[0]!.active_harness).toBe(who.gus!.harness_id);
});

test("INTEG-06, OPS-append-duplicates: a batch sent again after its answer was lost is not stored twice", async () => {
  const id = (await as("asha", "session_start")).id;
  const lines = ['{"role":"user","text":"turn 1"}', '{"role":"assistant","text":"reply 1"}'];
  expect(await as("asha", "session_append", { id, lines, after: 0 })).toEqual({ id, first: 1, last: 2 });
  // the answer never arrived, so the harness sends the same batch, still believing nothing is stored
  expect(await as("asha", "session_append", { id, lines, after: 0 })).toEqual({ id, first: 1, last: 2, already_stored: true });
  expect((await as("asha", "session_read", { id })).lines.map((l: any) => l.content)).toEqual(lines);
  // the same words said again later are new lines: the harness knows the first two are stored
  expect(await as("asha", "session_append", { id, lines, after: 2 })).toEqual({ id, first: 3, last: 4 });
  expect(await as("asha", "session_append", { id, lines: ['{"n":5}'], after: 4 })).toEqual({ id, first: 5, last: 5 });
  await expect(as("asha", "session_append", { id, lines, after: -1 })).rejects.toThrow();
});

test("INTEG-07: limits and refunds are counted exactly, in the ledger's own numeric", async () => {
  const cents = { quantity: 0.3, unit: usd };
  const budget = await budgetOn(res.cents, "bo", { limit: cents });
  expect((await as("asha", "draw", { resource: res.cents, amount: amount(0.1), budget })).remaining).toBe(0.2);
  const rest = await as("asha", "draw", { resource: res.cents, amount: amount(0.2), budget }); // exactly up to the limit
  expect(rest.remaining).toBe(0);
  await expect(as("asha", "draw", { resource: res.cents, amount: amount(0.01), budget })).rejects.toThrow(/over its limit/);

  const t = await spendOn(res.cents, 0.3);
  await as("bo", "todo_resolve", { id: t.id, outcome: "approved" });
  expect((await as("asha", "draw", { resource: res.cents, amount: amount(0.1), todo: t.id })).remaining).toBe(0.2);
  const d = await as("asha", "draw", { resource: res.cents, amount: amount(0.2), todo: t.id });
  expect(d.remaining).toBe(0);

  const whole = await budgetOn(res.cents, "bo", { limit: amount(1) }).then((b) => as("asha", "draw", { resource: res.cents, amount: amount(0.3), budget: b }));
  expect((await as("asha", "refund", { consumption: whole.id, quantity: 0.1 })).refunded).toBe(0.1);
  const last = await as("asha", "refund", { consumption: whole.id }); // everything not yet refunded
  expect(last.refunded).toBe(0.2);
  expect((await sql`select quantity::text as q from consumptions where id = ${last.id}`)[0]!.q).toMatch(/^0\.20*$/);
  await expect(as("asha", "refund", { consumption: whole.id, quantity: 0.01 })).rejects.toThrow(/left to refund/);
});

test("INTEG-08: a TODO's state is the state of its last event, whatever order the calls began in", async () => {
  const old = await ask("asha", "Finance", "Superseded soon");
  // Hold the raise before it stores anything: its insert needs the row of the function it is addressed to.
  const { raising, holding } = await sql.begin(async (tx) => {
    await tx`select 1 from functions where id = ${fn.Finance!} for update`;
    const r = ask("asha", "Finance", "The replacement", { links: [{ rel: "supersedes", todo: old.id }] }).catch((e) => e);
    await Bun.sleep(300);
    // begun later, finished first if nothing stops it
    const h = as("bo", "todo_set_state", { id: old.id, state: "on_hold" }).catch((e) => e);
    await Bun.sleep(300);
    return { raising: r, holding: h };
  });
  await Promise.all([raising, holding]);

  const t = await as("asha", "todo_get", { id: old.id });
  const events = await sql`select state, at from todo_events where todo_id = ${old.id} order by at`;
  expect(events.at(-1)!.state.value).toBe(t.state.value);
  // the database keeps the rule itself: an event is never stored at or before the one it follows
  let later: boolean | undefined;
  await sql
    .begin(async (tx) => {
      const [e] = await tx`insert into todo_events (todo_id, at, by, state) values (${old.id}, 'epoch', ${who.asha!.harness_id}, ${t.state}::jsonb) returning id`;
      // compared in the database: the step is a microsecond, finer than a JavaScript date
      [{ later }] = await tx`select (select at from todo_events where id = ${e.id}) > (select max(at) from todo_events where todo_id = ${old.id} and id <> ${e.id}) as later`;
      throw new Error("not kept: this event is only here to be timed");
    })
    .catch(() => {});
  expect(later).toBe(true);

  // session lines: in id order, never earlier than the line before
  const id = (await as("asha", "session_start")).id;
  await Promise.all(Array.from({ length: 8 }, (_, i) => as("asha", "session_append", { id, lines: [`{"n":${i}}`] })));
  const lines = (await as("asha", "session_read", { id })).lines;
  expect(lines.length).toBe(8);
  for (let i = 1; i < lines.length; i++) expect(new Date(lines[i].at).getTime()).toBeGreaterThanOrEqual(new Date(lines[i - 1].at).getTime());
});

test("INTEG-09: the append-only tables cannot be emptied with TRUNCATE either", async () => {
  for (const table of ["consumptions", "changes", "todo_events", "artifact_events", "session_parts"]) {
    let message = "the table was truncated";
    await sql
      .begin(async (tx) => {
        await tx.unsafe(`truncate ${table} cascade`);
        throw new Error(message); // never keep it, should it go through
      })
      .catch((e) => (message = (e as Error).message));
    expect(`${table}: ${message}`).toMatch(/append-only/);
  }
  expect((await sql`select count(*)::int as n from changes where workspace_id = ${ws}`)[0]!.n).toBeGreaterThan(0);
});

test("INTEG-12: resolving a TODO while a link is added between it and the one it revises does not deadlock", async () => {
  const session = (await as("asha", "session_start")).id;
  await as("asha", "session_append", { id: session, lines: ['{"text":"may we?"}'] });
  const first = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "v1" } });
  await as("cy", "todo_resolve", { id: first.id, outcome: "approved" });
  const second = await as("asha", "todo_raise", {
    type: "approach_approval",
    to: fn.Infosec,
    payload: { summary: "v2" },
    links: [{ rel: "revises", todo: first.id }],
    about: [{ session, entry: 1 }],
  });
  // hold the resolve where it answers into the session, between the two TODO locks it used to take apart
  const { resolving, linking } = await sql.begin(async (tx) => {
    await tx`select 1 from sessions where id = ${session} for update`;
    const r = as("cy", "todo_resolve", { id: second.id, outcome: "approved" }).then((v) => v, (e) => e);
    await Bun.sleep(300);
    const l = as("asha", "todo_link", { todo: second.id, rel: "caused_by", target: first.id }).then((v) => v, (e) => e);
    await Bun.sleep(300);
    return { resolving: r, linking: l };
  });
  const [resolved, linked] = await Promise.all([resolving, linking]);
  expect(resolved instanceof Error ? resolved.message : "ok").toBe("ok");
  expect(linked instanceof Error ? linked.message : "ok").toBe("ok");
  expect((await as("asha", "todo_get", { id: first.id })).resolution.voided).toMatchObject({ cause: second.id });
}, 20_000);

test("OPS-cron-poison: a schedule is a five-field expression, never a single date", async () => {
  const create = (cron: string) => as("bo", "schedule_create", { harness: who.bo!.harness_id, cron, prompt: "x" });
  await expect(create("2030-01-01T00:00:00")).rejects.toThrow(/five fields/);
  await expect(create("0 0 2 * * *")).rejects.toThrow(/five fields/);
  await expect(create("@daily")).rejects.toThrow(/five fields/);
  const s = await create("0 2 * * *");
  await expect(as("bo", "schedule_update", { schedule: s.id, cron: "2030-01-01T00:00:00" })).rejects.toThrow(/five fields/);
  await as("bo", "schedule_delete", { schedule: s.id });
});
