// The TODO graph after raising and the derived questions, through MCP over HTTP against a real Postgres (DATABASE_URL).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { exportWorkspace } from "../src/export";
import { handle } from "../src/server";
import { addFunction, addPerson, addResource, createWorkspace, enrolDevice } from "../src/setup";

const usd = { enum: "unit", value: "usd" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
const fn: Record<string, string> = {};
const who: Record<string, { person_id: string; harness_id: string; token: string }> = {};
let cloud: string;

/** Call a tool as someone; returns the parsed result, or throws the refusal text. */
async function as(name: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${who[name]!.token}` } } }));
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}
const ask = (name: string, to: string, question: string, extra: Record<string, unknown> = {}) =>
  as(name, "todo_raise", { type: "context_clarification", to: fn[to], payload: { question }, ...extra });
const link = (name: string, todo: string, rel: string, target: string) => as(name, "todo_link", { todo, rel, target });
const waitsOn = async (name: string, id: string) => (await as(name, "waiting", { id })).waits_on;
const withdraw = (name: string, id: string) => as(name, "todo_set_state", { id, state: "withdrawn" });
const answer = (name: string, id: string, outcome = "answered") => as(name, "todo_resolve", { id, outcome });

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Graph Co");
  for (const f of ["Engineering", "Finance", "Infosec", "Ops"]) fn[f] = await addFunction(sql, ws, f);
  for (const [name, f] of [["asha", "Engineering"], ["dee", "Engineering"], ["bo", "Finance"], ["cy", "Infosec"], ["eve", "Ops"]] as const) {
    const p = await addPerson(sql, ws, { name, function_id: fn[f]! });
    const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
    who[name] = { ...p, token: d.token };
  }
  cloud = await addResource(sql, ws, { function_id: fn.Finance!, name: "Cloud spend", class: "money" });
  // eve breaks deadlocks for Engineering; Finance has nobody
  await sql`update functions set escalates_to = ${who.eve!.person_id} where id = ${fn.Engineering!}`;
});
afterAll(async () => {
  await server.stop(true);
});

test("a link added after raising makes the TODO wait until its target is positive; an ended link does not", async () => {
  const a = await ask("asha", "Finance", "What is the quarter's cap?");
  const b = await ask("asha", "Infosec", "Is the vendor cleared?");
  const linked = await link("asha", a.id, "depends_on", b.id);
  expect(linked.links).toEqual([expect.objectContaining({ rel: "depends_on", todo: b.id, by: who.asha!.harness_id })]);
  await expect(link("cy", a.id, "depends_on", b.id)).rejects.toThrow(/neither your request nor addressed/);
  await expect(link("asha", a.id, "depends_on", b.id)).rejects.toThrow(/already depends_on/);
  await expect(link("asha", a.id, "depends_on", a.id)).rejects.toThrow(/itself/);

  expect(await waitsOn("asha", a.id)).toEqual([{ todo: b.id, rel: "depends_on", why: "open", state: "open", to: fn.Infosec }]);
  await expect(as("cy", "waiting", { id: a.id })).rejects.toThrow(/neither yours/);
  // a negative target keeps the dependant waiting
  await answer("cy", b.id, "declined");
  expect((await waitsOn("asha", a.id))[0].why).toBe("negative");

  const ended = await as("asha", "todo_unlink", { todo: a.id, rel: "depends_on", target: b.id });
  expect(ended.links.length).toBe(1);
  expect(ended.links[0].ended_at).toBeDefined();
  expect(await waitsOn("asha", a.id)).toEqual([]);
  await expect(as("asha", "todo_unlink", { todo: a.id, rel: "depends_on", target: b.id })).rejects.toThrow(/no live/);

  const b2 = await ask("asha", "Infosec", "Is the other vendor cleared?");
  await link("asha", a.id, "depends_on", b2.id);
  expect((await as("asha", "waiting", { id: a.id })).waiting).toBe(true);
  await answer("cy", b2.id);
  const now = await as("asha", "waiting", { id: a.id });
  expect(now.waits_on).toEqual([]);
  expect(now.waiting).toBe(false);
  expect(now.open).toBe(true);
  const history = await sql`select to_value from changes where entity = ${a.id} and field = 'links' order by at, id`;
  expect(history.length).toBe(3);
  expect(history[1].to_value.ended_at).toBeDefined();
});

test("a wait moves through superseded, handed-over and duplicate TODOs, and stays on a void one nothing replaced", async () => {
  const a = await ask("asha", "Finance", "Can we commit to the vendor?");
  const x = await ask("asha", "Infosec", "Is the vendor cleared? (first wording)");
  await link("asha", a.id, "depends_on", x.id);

  // superseded: the link itself makes the old one void
  const x2 = await ask("asha", "Infosec", "Is the vendor cleared for EU data?");
  const y = await ask("dee", "Infosec", "Not mine to replace");
  await expect(link("dee", y.id, "supersedes", x2.id)).rejects.toThrow(/only its requester/);
  await link("asha", x2.id, "supersedes", x.id);
  const old = await as("asha", "todo_get", { id: x.id });
  expect(old.state.value).toBe("withdrawn");
  expect(old.events.at(-1).cause).toBe(x2.id);
  expect(await waitsOn("asha", a.id)).toEqual([{ todo: x2.id, rel: "depends_on", why: "open", state: "open", to: fn.Infosec, via: [x.id] }]);

  // handed over by a new TODO under another harness
  const x3 = await ask("dee", "Infosec", "Vendor clearance, continued by dee", { links: [{ rel: "handover_of", todo: x2.id }] });
  // until the old one is void the wait stays where it is
  expect((await waitsOn("asha", a.id))[0].todo).toBe(x2.id);
  await withdraw("asha", x2.id);
  expect(await waitsOn("asha", a.id)).toEqual([{ todo: x3.id, rel: "depends_on", why: "open", state: "open", to: fn.Infosec, via: [x.id, x2.id] }]);

  // found to be a duplicate: while open it waits on the one it duplicates; once void the wait moves there
  const d = await ask("bo", "Infosec", "Is this vendor cleared?");
  await link("cy", x3.id, "duplicate_of", d.id);
  expect(await waitsOn("dee", x3.id)).toEqual([{ todo: d.id, rel: "duplicate_of", why: "open", state: "open", to: fn.Infosec }]);
  expect((await waitsOn("asha", a.id))[0].todo).toBe(x3.id);
  await withdraw("dee", x3.id);
  expect(await waitsOn("asha", a.id)).toEqual([{ todo: d.id, rel: "depends_on", why: "open", state: "open", to: fn.Infosec, via: [x.id, x2.id, x3.id] }]);
  await answer("cy", d.id);
  expect(await waitsOn("asha", a.id)).toEqual([]);

  // void with no replacement: still waiting, and it says why
  const v = await ask("asha", "Infosec", "One more check");
  await link("asha", a.id, "depends_on", v.id);
  await withdraw("asha", v.id);
  expect(await waitsOn("asha", a.id)).toEqual([{ todo: v.id, rel: "depends_on", why: "void_without_replacement", state: "withdrawn", to: fn.Infosec }]);

  // the whole list: only open TODOs of the caller's harness
  const mine = await as("asha", "waiting");
  expect(mine.every((t: any) => t.open && t.requester === who.asha!.harness_id)).toBe(true);
  expect(mine.find((t: any) => t.id === a.id).waiting).toBe(true);
  expect(mine.find((t: any) => t.id === v.id)).toBeUndefined();
});

test("a TODO waits on its sub-requests until they finish; a void one with no replacement is not finished", async () => {
  const p = await ask("asha", "Finance", "Can we prepay the vendor?");
  const s = await ask("bo", "Infosec", "Any open findings on the vendor?", { links: [{ rel: "part_of", todo: p.id }] });
  expect(await waitsOn("bo", p.id)).toEqual([{ todo: s.id, rel: "part_of", why: "open", state: "open", to: fn.Infosec }]);
  // only the function resolving the parent can hang sub-requests on it
  const q = await ask("asha", "Infosec", "Unrelated");
  await expect(link("asha", q.id, "part_of", p.id)).rejects.toThrow(/not addressed to your function/);

  await withdraw("bo", s.id);
  expect((await waitsOn("asha", p.id))[0]).toMatchObject({ todo: s.id, why: "void_without_replacement" });
  const s2 = await ask("bo", "Infosec", "Any open findings on the vendor this year?");
  await link("bo", s2.id, "supersedes", s.id);
  expect(await waitsOn("asha", p.id)).toEqual([{ todo: s2.id, rel: "part_of", why: "open", state: "open", to: fn.Infosec, via: [s.id] }]);
  // any finished state will do for a sub-request, a decline included
  await answer("cy", s2.id, "declined");
  expect(await waitsOn("asha", p.id)).toEqual([]);
});

test("a cycle that exists only after a wait has moved", async () => {
  const a = await ask("asha", "Finance", "A");
  const b = await ask("bo", "Infosec", "B");
  const x = await ask("cy", "Engineering", "X");
  const c = await ask("cy", "Engineering", "C");
  await link("asha", a.id, "depends_on", b.id);
  await link("bo", b.id, "depends_on", x.id);
  await link("cy", c.id, "depends_on", a.id);
  const has = async (id: string) => (await as("asha", "cycles")).find((g: any) => g.todos.some((t: any) => t.id === id));
  // C -> A -> B -> X and X waits on nothing: a chain, not a loop
  expect(await has(b.id)).toBeUndefined();

  await link("cy", c.id, "supersedes", x.id);
  const loop = await has(b.id);
  expect(loop.todos.map((t: any) => t.id).sort()).toEqual([a.id, b.id, c.id].sort());
  expect(loop.todos.find((t: any) => t.id === b.id)).toEqual({ id: b.id, to: fn.Infosec, requester: who.bo!.harness_id });
  expect(loop.waits).toContainEqual({ todo: b.id, waits_on: c.id, rel: "depends_on", via: [x.id] });
  expect(loop.waits).toContainEqual({ todo: a.id, waits_on: b.id, rel: "depends_on" });
  expect(loop.waits.length).toBe(3);

  // ending one link breaks it
  await as("asha", "todo_unlink", { todo: a.id, rel: "depends_on", target: b.id });
  expect(await has(b.id)).toBeUndefined();
});

test("handover: the same TODO continues under a new requester", async () => {
  const h = await ask("asha", "Finance", "Who signs the contract?");
  await expect(as("bo", "todo_handover", { id: h.id, to: who.dee!.harness_id })).rejects.toThrow(/only the current requester/);
  await expect(as("asha", "todo_handover", { id: h.id, to: "ACC-999999" })).rejects.toThrow(/unknown harness/);
  const handed = await as("asha", "todo_handover", { id: h.id, to: who.dee!.harness_id, note: "dee takes the vendor work" });
  expect(handed.events.at(-1)).toMatchObject({ requester: who.dee!.harness_id, by: who.asha!.harness_id, state: { value: "open" } });
  // the request is dee's now
  await expect(withdraw("asha", h.id)).rejects.toThrow(/only the requester/);
  expect((await as("dee", "waiting")).map((t: any) => t.id)).toContain(h.id);
  expect((await withdraw("dee", h.id)).state.value).toBe("withdrawn");
  await expect(as("dee", "todo_handover", { id: h.id, to: who.asha!.harness_id })).rejects.toThrow(/not open/);
});

test("reroute: the function asked passes it to the function that owns it", async () => {
  const r = await ask("asha", "Finance", "Where may the data live?");
  await expect(as("asha", "todo_reroute", { id: r.id, to: fn.Infosec })).rejects.toThrow(/only the function asked/);
  const moved = await as("bo", "todo_reroute", { id: r.id, to: fn.Infosec, note: "data residency is Infosec's" });
  expect(moved.to).toBe(fn.Infosec);
  expect(moved.rerouted_from).toBe(fn.Finance);
  expect(moved.events.at(-1)).toMatchObject({ to: fn.Infosec, by: who.bo!.harness_id });
  expect((await as("cy", "inbox")).map((t: any) => t.id)).toContain(r.id);
  expect((await as("bo", "inbox")).map((t: any) => t.id)).not.toContain(r.id);
  await expect(as("bo", "todo_resolve", { id: r.id, outcome: "answered" })).rejects.toThrow(/another function/);
  expect((await answer("cy", r.id)).state.value).toBe("resolved");
  // a resource request follows the resource
  const spend = await as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: cloud, amount: { quantity: 10, unit: usd }, purpose: "x" } });
  await expect(as("bo", "todo_reroute", { id: spend.id, to: fn.Infosec })).rejects.toThrow(/owns the resource/);
});

test("escalation: a new TODO to the deadlock-breaker, which the original waits on", async () => {
  const stuck = await ask("asha", "Finance", "Will you fund the vendor?");
  await expect(as("bo", "todo_escalate", { id: stuck.id, question: "Settle this" })).rejects.toThrow(/no escalates_to/);
  await expect(as("cy", "todo_escalate", { id: stuck.id, question: "Settle this" })).rejects.toThrow(/not yours to escalate/);
  await expect(link("asha", stuck.id, "escalation_of", stuck.id + "0")).rejects.toThrow(/todo_escalate/);
  const esc = await as("asha", "todo_escalate", { id: stuck.id, question: "Finance and Engineering disagree on funding the vendor" });
  expect(esc.to).toBe(fn.Ops);
  expect(esc.type).toBe("context_clarification");
  expect(esc.links).toEqual([expect.objectContaining({ rel: "escalation_of", todo: stuck.id })]);
  expect(await waitsOn("asha", stuck.id)).toEqual([{ todo: esc.id, rel: "escalation_of", why: "open", state: "open", to: fn.Ops }]);
  await expect(as("asha", "todo_escalate", { id: stuck.id, question: "Again" })).rejects.toThrow(/already escalated/);
  await answer("eve", esc.id);
  expect(await waitsOn("asha", stuck.id)).toEqual([]);
});

test("voiding a resolution: only the deciding function, and draws under it stop", async () => {
  const spend = await as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: cloud, amount: { quantity: 5000, unit: usd }, purpose: "training run" } });
  await answer("bo", spend.id, "approved");
  expect((await as("asha", "draw", { resource: cloud, amount: { quantity: 1000, unit: usd }, todo: spend.id })).remaining).toBe(4000);
  const dep = await ask("asha", "Infosec", "Depends on the money");
  await link("asha", dep.id, "depends_on", spend.id);
  expect(await waitsOn("asha", dep.id)).toEqual([]);

  await expect(as("asha", "todo_void", { id: spend.id })).rejects.toThrow(/only the function that decided/);
  await expect(as("bo", "todo_void", { id: dep.id })).rejects.toThrow(/another function/);
  await expect(as("cy", "todo_void", { id: dep.id })).rejects.toThrow(/no resolution/);
  const why = await ask("bo", "Engineering", "Cloud budget was cut; can the run shrink?");
  const voided = await as("bo", "todo_void", { id: spend.id, cause: why.id, note: "budget cut" });
  expect(voided.resolution.voided).toMatchObject({ by: who.bo!.harness_id, cause: why.id });
  expect(voided.resolution.outcome.value).toBe("approved");
  expect(voided.state.value).toBe("resolved");
  expect(voided.links).toEqual([expect.objectContaining({ rel: "invalidated_by", todo: why.id })]);
  expect(voided.events.at(-1)).toMatchObject({ cause: why.id, note: "budget cut" });
  await expect(as("asha", "draw", { resource: cloud, amount: { quantity: 1, unit: usd }, todo: spend.id })).rejects.toThrow(/not an approval that still holds/);
  await expect(as("bo", "todo_void", { id: spend.id })).rejects.toThrow(/already voided/);
  // a voided approval is void, not positive: what depended on it waits again
  expect(await waitsOn("asha", dep.id)).toEqual([{ todo: spend.id, rel: "depends_on", why: "void_without_replacement", state: "resolved", to: fn.Finance }]);

  // superseding a resolved TODO voids its resolution too
  const old = await ask("asha", "Infosec", "Old question");
  await answer("cy", old.id);
  const again = await ask("asha", "Infosec", "Better question");
  await link("asha", again.id, "supersedes", old.id);
  expect((await as("asha", "todo_get", { id: old.id })).resolution.voided.cause).toBe(again.id);
});

test("the requester's verdict on an answer", async () => {
  const q = await ask("asha", "Infosec", "How long is the retention period?");
  const verdict = { enum: "todo_verdict", value: "sufficient" };
  await expect(as("asha", "todo_accept", { id: q.id, verdict })).rejects.toThrow(/not been resolved/);
  await as("cy", "todo_resolve", { id: q.id, outcome: "answered", answer: "90 days" });
  await expect(as("cy", "todo_accept", { id: q.id, verdict })).rejects.toThrow(/only the requester/);
  await expect(as("asha", "todo_accept", { id: q.id, verdict: { enum: "todo_verdict", value: "meh" } })).rejects.toThrow(/not a value/);
  const done = await as("asha", "todo_accept", { id: q.id, verdict });
  expect(done.resolution.accepted).toMatchObject({ by: who.asha!.harness_id, verdict });
  expect(done.resolution.answer).toBe("90 days");
});

test("stale approvals: pinned to an older section or artifact version, and still holding", async () => {
  const art = await as("asha", "artifact_create", {
    title: "Vendor rollout plan",
    sections: [{ key: "plan", owner: fn.Engineering, content: "v1" }, { key: "budget", owner: fn.Finance }],
  });
  const approval = (extra: Record<string, unknown>, payload: Record<string, unknown> = {}) =>
    as("asha", "todo_raise", { type: "approach_approval", to: fn.Infosec, payload: { summary: "Roll out the vendor", ...payload }, ...extra });
  const onPlan = await approval({ about: [{ artifact: art.id, section: "plan", version: 1 }] });
  const onBudget = await approval({ about: [{ artifact: art.id, section: "budget", version: 1 }] });
  const onWhole = await approval({}, { plan: art.id, plan_version: 1 });
  const taken_back = await approval({ about: [{ artifact: art.id, section: "plan", version: 1 }] });
  const declined = await approval({ about: [{ artifact: art.id, section: "plan", version: 1 }] });
  const undecided = await approval({ about: [{ artifact: art.id, section: "plan", version: 1 }] });
  for (const t of [onPlan, onBudget, onWhole, taken_back]) await answer("cy", t.id, "approved");
  await answer("cy", declined.id, "declined");
  expect(await as("asha", "stale_approvals", { artifact: art.id })).toEqual([]);

  // the plan section moves on; the budget section does not
  const written = await as("asha", "artifact_write_section", { artifact: art.id, key: "plan", content: "v2" });
  expect(written.version).toBe(2);
  await as("cy", "todo_void", { id: taken_back.id, cause: art.id });
  const stale = await as("bo", "stale_approvals", { artifact: art.id });
  expect(stale).toContainEqual({ todo: onPlan.id, type: "approach_approval", to: fn.Infosec, requester: who.asha!.harness_id, artifact: art.id, section: "plan", approved_version: 1, current_version: 2 });
  expect(stale).toContainEqual({ todo: onWhole.id, type: "approach_approval", to: fn.Infosec, requester: who.asha!.harness_id, artifact: art.id, approved_version: 1, current_version: 2 });
  // same artifact, other section: not stale. Voided, declined and undecided ones are not approvals that hold.
  expect(stale.map((s: any) => s.todo).sort()).toEqual([onPlan.id, onWhole.id].sort());
  expect(stale.map((s: any) => s.todo)).not.toContain(undecided.id);
  expect((await as("bo", "stale_approvals")).length).toBeGreaterThanOrEqual(2);
  await expect(as("bo", "stale_approvals", { artifact: "ART-999999" })).rejects.toThrow(/unknown artifact/);
});

let budget: string;
test("over limit: replayed from the ledger and the limit's history; a refund does not erase it", async () => {
  const t = await as("asha", "todo_raise", {
    type: "resource_budget_crud",
    payload: { op: "create", budget: { resource: cloud, members: [who.asha!.person_id], limit: { quantity: 1000, unit: usd }, period: { enum: "period", value: "month" } } },
  });
  await answer("bo", t.id, "approved");
  budget = (await as("asha", "company", { function: fn.Finance })).functions[0].owns.allocations[0].id;
  await as("asha", "draw", { resource: cloud, amount: { quantity: 600, unit: usd }, budget });
  expect(await as("bo", "over_limit", { budget })).toEqual([]);

  // `draw` refuses to go over, so the only way over is a posting that did not pass through it,
  // such as usage metered after the fact. The ledger is still what gets replayed.
  const [late] = await sql`
    insert into consumptions (workspace_id, resource_id, quantity, unit, by, person, budget_id, purpose)
    values (${ws}, ${cloud}, 600, ${usd}::jsonb, ${who.asha!.harness_id}, ${who.asha!.person_id}, ${budget}, 'metered after the fact') returning id`;
  const [over] = await as("bo", "over_limit", { budget });
  expect(over).toMatchObject({ budget, resource: cloud, over_by_at_most: 200, net_total: 1200, back_under: false });
  expect(over.went_over).toMatchObject({ consumption: late.id, running_total: 1200, limit: { quantity: 1000, unit: usd } });
  expect(new Date(over.period.start) <= new Date(over.went_over.at) && new Date(over.went_over.at) < new Date(over.period.end)).toBe(true);

  // raising the limit afterwards does not change what was in force at the time of that draw
  const up = await as("asha", "todo_raise", { type: "resource_budget_crud", payload: { op: "update", target: budget, budget: { limit: { quantity: 2000, unit: usd } } } });
  await answer("bo", up.id, "approved");
  expect((await as("bo", "over_limit", { budget }))[0].went_over.limit.quantity).toBe(1000);

  // the refund lowers the running total from its own time on; the period stays recorded as over
  await as("asha", "refund", { consumption: late.id });
  const [after] = await as("bo", "over_limit", { budget });
  expect(after.went_over).toEqual(over.went_over);
  expect(after).toMatchObject({ net_total: 600, over_by_at_most: 200 });

  // a later draw is weighed against the limit now in force and does not go over
  await as("asha", "draw", { resource: cloud, amount: { quantity: 100, unit: usd }, budget });
  const all = await as("bo", "over_limit");
  expect(all.length).toBe(1);
  expect(all[0]).toMatchObject({ net_total: 700, back_under: true, went_over: over.went_over });
  await expect(as("bo", "over_limit", { budget: "BUD-999999" })).rejects.toThrow(/unknown budget/);
});

test("initiatives: relations, blockers and the roll-up", async () => {
  const init = (name: string, title: string) => as(name, "artifact_create", { title, is_initiative: true });
  const [i1, i2, i3, i4] = [await init("asha", "Platform"), await init("asha", "Sub-project"), await init("asha", "Deep work"), await init("asha", "Formerly part")];
  const i5 = await init("bo", "Prerequisite");
  const doc = await as("asha", "artifact_create", { title: "Just a document" });

  const merged = await as("asha", "artifact_relate", { artifact: i2.id, rel: "merged_into", target: i1.id });
  expect(merged.relations).toEqual([expect.objectContaining({ rel: "merged_into", artifact: i1.id, by: who.asha!.harness_id })]);
  await as("asha", "artifact_relate", { artifact: i3.id, rel: "part_of", target: i2.id });
  await as("asha", "artifact_relate", { artifact: i4.id, rel: "part_of", target: i1.id });
  await expect(as("bo", "artifact_relate", { artifact: i2.id, rel: "follows", target: i5.id })).rejects.toThrow(/only the function that opened/);
  await expect(as("asha", "artifact_relate", { artifact: i2.id, rel: "merged_into", target: i1.id })).rejects.toThrow(/already merged_into/);
  await expect(as("asha", "artifact_relate", { artifact: i1.id, rel: "part_of", target: i3.id })).rejects.toThrow(/already rolls up/);
  // an ended relation is history: it drops out of the roll-up
  const ended = await as("asha", "artifact_unrelate", { artifact: i4.id, rel: "part_of", target: i1.id });
  expect(ended.relations[0].ended_at).toBeDefined();
  await expect(as("asha", "artifact_unrelate", { artifact: i4.id, rel: "part_of", target: i1.id })).rejects.toThrow(/no live/);

  const t1 = await ask("asha", "Finance", "Platform funding?", { initiatives: [i1.id] });
  const t3 = await ask("asha", "Infosec", "Deep work review?", { initiatives: [i3.id] });
  await ask("asha", "Infosec", "Formerly part question", { initiatives: [i4.id] });
  await answer("cy", t3.id);

  const spend = (quantity: number, initiatives: string[]) => as("asha", "draw", { resource: cloud, amount: { quantity, unit: usd }, budget, initiatives });
  await spend(100, [i1.id]);
  const deep = await spend(50, [i3.id]);
  await spend(30, [i4.id]);
  await spend(10, [i1.id, i2.id]); // names two members: counted once
  // a refund comes off the initiatives it names itself, and only ones its draw was counted under
  await expect(as("asha", "refund", { consumption: deep.id, quantity: 20, initiatives: [i4.id] })).rejects.toThrow(/only the initiatives its draw names/);
  await as("asha", "refund", { consumption: deep.id, quantity: 20, initiatives: [i3.id] });

  const roll = await as("bo", "initiative", { id: i1.id });
  expect(roll.includes).toEqual([{ initiative: i2.id, rel: "merged_into", into: i1.id }, { initiative: i3.id, rel: "part_of", into: i2.id }]);
  expect(roll.todos.total).toBe(2);
  expect(roll.todos.by_meaning).toEqual({ pending: 1, positive: 1 });
  expect(roll.todos.by_state.open).toEqual([{ id: t1.id, type: "context_clarification", to: fn.Finance, means: "pending", initiatives: [i1.id] }]);
  expect(roll.todos.by_state.resolved).toEqual([{ id: t3.id, type: "context_clarification", to: fn.Infosec, means: "positive", outcome: "answered", initiatives: [i3.id] }]);
  expect(roll.consumption).toEqual([{ unit: usd, net: 140, drawn: 160, refunded: 20 }]);
  expect(roll).toMatchObject({ status: "draft", blocked: false, blocked_by: { todos: [], initiatives: [] } });
  // one level down: its own records and the part below it, not its parent's
  expect((await as("bo", "initiative", { id: i2.id })).consumption).toEqual([{ unit: usd, net: 40, drawn: 60, refunded: 20 }]);
  expect((await as("bo", "initiative", { id: i4.id })).consumption).toEqual([{ unit: usd, net: 30, drawn: 30, refunded: 0 }]);
  await expect(as("bo", "initiative", { id: doc.id })).rejects.toThrow(/not an initiative/);

  // blocked while a blocker is open, and by an unfinished initiative it depends on
  await expect(as("bo", "artifact_block", { artifact: i1.id, todo: t1.id })).rejects.toThrow(/only the function that opened/);
  expect((await as("asha", "artifact_block", { artifact: i1.id, todo: t1.id })).blocked_by).toEqual([t1.id]);
  await expect(as("asha", "artifact_block", { artifact: i1.id, todo: t1.id })).rejects.toThrow(/already blocked/);
  await as("asha", "artifact_relate", { artifact: i1.id, rel: "depends_on", target: i5.id });
  const waiter = await ask("asha", "Finance", "Start once the prerequisite is done", { awaits: [i5.id] });
  expect((await as("asha", "waiting", { id: waiter.id })).awaits).toEqual([{ initiative: i5.id, status: "draft" }]);
  const blocked = await as("asha", "initiative", { id: i1.id });
  expect(blocked.blocked).toBe(true);
  expect(blocked.blocked_by).toEqual({ todos: [{ id: t1.id, type: "context_clarification", to: fn.Finance, state: "open" }], initiatives: [{ id: i5.id, title: "Prerequisite", status: "draft" }] });

  await answer("bo", t1.id);
  await as("bo", "artifact_set_status", { artifact: i5.id, status: "done" });
  const free = await as("asha", "initiative", { id: i1.id });
  expect(free.blocked).toBe(false);
  expect(free.blocked_by).toEqual({ todos: [], initiatives: [] });
  const w = await as("asha", "waiting", { id: waiter.id });
  expect(w.awaits).toEqual([]);
  expect(w.waiting).toBe(false);
  expect((await as("asha", "artifact_unblock", { artifact: i1.id, todo: t1.id })).blocked_by).toEqual([]);
  await expect(as("asha", "artifact_unblock", { artifact: i1.id, todo: t1.id })).rejects.toThrow(/not blocked by/);
  const [chg] = await sql`select from_value, to_value from changes where entity = ${i1.id} and field = 'blocked_by' order by at desc, id desc limit 1`;
  expect(chg.from_value).toEqual([t1.id]);
  expect(chg.to_value).toEqual([]);
});

test("everything written here still exports in the shape of the schema", async () => {
  const doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
});
