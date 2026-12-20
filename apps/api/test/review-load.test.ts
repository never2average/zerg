// INTEG-01: more requests at once than the API plane has Postgres connections.
// In a file of its own: before the fix this left the shared pool in a state no
// later test could use.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { POOL_MAX, sql } from "@zerg/db";
import { DB_SLOTS, createGate, handle } from "../src/server";
import { addFunction, addPerson, addResource, createWorkspace, enrolDevice } from "../src/setup";

const usd = { enum: "unit", value: "usd" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
let finance: string;
let cloud: string;
const keys: { token: string; harness_id: string; person_id: string }[] = [];

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Load Co");
  const f = await addFunction(sql, ws, "Engineering");
  finance = await addFunction(sql, ws, "Finance");
  cloud = await addResource(sql, ws, { function_id: finance, name: "Cloud spend", class: "money" });
  for (const name of ["a", "b", "c", "d"]) {
    const p = await addPerson(sql, ws, { name, function_id: f });
    keys.push({ ...p, token: (await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" })).token });
  }
});
afterAll(async () => {
  await server.stop(true);
});

/** One tool call. Resolves to the parsed result, or to an Error that says how it went wrong. */
async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  try {
    const r = await fetch(`${server.url}mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return new Error(`HTTP ${r.status}`);
    const { result } = (await r.json()) as any;
    return result.isError ? new Error(result.content[0].text) : JSON.parse(result.content[0].text);
  } catch (e) {
    return new Error(`no answer: ${(e as Error).message}`);
  }
}

test("INTEG-01: 64 calls at once from four keys, reads and writes mixed, each get their own answer and none is left waiting", async () => {
  expect(DB_SLOTS).toBeLessThan(POOL_MAX);
  // plain reads beside transactions: the mix in which one query was handed another's rows
  const calls = Array.from({ length: 64 }, (_, i) => ({ key: keys[i % keys.length]!, raise: i % 2 === 1, i }));
  const answers = await Promise.all(
    calls.map((c) => (c.raise ? call(c.key.token, "todo_raise", { type: "context_clarification", to: finance, payload: { question: `question ${c.i}` } }) : call(c.key.token, "whoami"))),
  );
  const wrong = answers.flatMap((a, n) => {
    const c = calls[n]!;
    if (a instanceof Error) return [`call ${n}: ${a.message}`];
    if (c.raise) return a.raised_by === c.key.harness_id && a.payload?.question === `question ${c.i}` && a.to === finance ? [] : [`call ${n}: asked as ${c.key.harness_id}, stored as ${JSON.stringify(a).slice(0, 120)}`];
    // every caller is told who they are, not who somebody else is
    return a.harness_id === c.key.harness_id && a.person_id === c.key.person_id ? [] : [`call ${n}: ${c.key.harness_id} was told ${JSON.stringify(a).slice(0, 120)}`];
  });
  expect(wrong).toEqual([]);
  expect((await sql`select count(*)::int as n from todos where workspace_id = ${ws}`)[0]!.n).toBe(32);
}, 60_000);

test("INTEG-01: 40 draws at once on a limit of 100 take exactly 100", async () => {
  const [b] = await sql`
    insert into budgets (workspace_id, function_id, resource_id, limit_quantity, limit_unit, created_by)
    values (${ws}, ${finance}, ${cloud}, 100, ${usd}::jsonb, ${keys[0]!.harness_id}) returning id`;
  await sql`insert into budget_members (budget_id, person_id) values (${b!.id}, ${keys[0]!.person_id})`;
  const results = await Promise.all(Array.from({ length: 40 }, () => call(keys[0]!.token, "draw", { resource: cloud, amount: { quantity: 10, unit: usd }, budget: b!.id })));
  const refusals = results.filter((r) => r instanceof Error).map((r) => (r as Error).message);
  expect(results.filter((r) => !(r instanceof Error)).length).toBe(10);
  // the other thirty were told why, each of them
  expect(refusals.filter((m) => /over its limit/.test(m)).length).toBe(30);
  expect(Number((await sql`select sum(quantity) as q from consumptions where budget_id = ${b!.id}`)[0]!.q)).toBe(100);
}, 60_000);

test("INTEG-01: the gate runs a fixed number at a time, in arrival order, and turns the rest away when the line is full", async () => {
  const gate = createGate(2, 3);
  let running = 0;
  let most = 0;
  const order: number[] = [];
  const work = (i: number) => async () => {
    most = Math.max(most, ++running);
    await Bun.sleep(20);
    order.push(i);
    running--;
    return i;
  };
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => gate(work(i))));
  expect(most).toBe(2);
  expect(order).toEqual([0, 1, 2, 3, 4]);
  // two running and three waiting is all it holds: the sixth is told to come back
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "rejected"]);
  // a failure inside gives its slot back
  await expect(gate(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  expect(await gate(async () => "free again")).toBe("free again");
});
