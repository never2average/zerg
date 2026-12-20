// OPS-cron-poison: one schedule that can never fire again must not stop the rest.
import { beforeAll, expect, test } from "bun:test";
import { sql } from "@zerg/db";
import { addFunction, addHarness, createWorkspace } from "../../api/src/setup";
import { addSchedule, tick } from "../src/index";

const company = async (name: string) => {
  const ws = await createWorkspace(sql, name);
  return { ws, agent: await addHarness(sql, ws, { name: "Agent", function_id: await addFunction(sql, ws, "Ops") }) };
};
let one: { ws: string; agent: string };
let other: { ws: string; agent: string };

beforeAll(async () => {
  one = await company("Poison Co");
  other = await company("Bystander Co");
});

test("OPS-cron-poison: a schedule with no next run fires once and is switched off; every other schedule still fires", async () => {
  // what the tools used to accept: a single date, and an expression that does not parse at all
  const insert = async (cron: string) =>
    (await sql`insert into schedules (workspace_id, harness_id, cron, prompt, next_run_at) values (${one.ws}, ${one.agent}, ${cron}, 'once', now() - interval '1 hour') returning id`)[0]!.id as string;
  const dated = await insert("2020-01-01T00:00:00");
  const broken = await insert("not a schedule");
  const healthy = await addSchedule(sql, { workspace_id: other.ws, harness_id: other.agent, cron: "0 2 * * *", prompt: "nightly" });
  await sql`update schedules set next_run_at = now() - interval '1 minute' where id = ${healthy}`;

  // the tick is one for the whole database: at least these three were due
  expect(await tick(sql)).toBeGreaterThanOrEqual(3);
  const runsOf = async (id: string) => (await sql`select 1 from runs where schedule_id = ${id}`).length;
  expect([await runsOf(dated), await runsOf(broken), await runsOf(healthy)]).toEqual([1, 1, 1]);
  const [h] = await sql`select enabled, next_run_at from schedules where id = ${healthy}`;
  expect(h.enabled).toBe(true);
  expect(new Date(h.next_run_at).getTime()).toBeGreaterThan(Date.now());
  // switched off on the record, by the harness whose schedule it is
  for (const id of [dated, broken]) {
    expect((await sql`select enabled from schedules where id = ${id}`)[0]!.enabled).toBe(false);
    expect((await sql`select by, from_value, to_value from changes where entity = ${id} and field = 'enabled'`)[0]).toEqual({ by: one.agent, from_value: true, to_value: false });
  }
  // and it does not come back on the next tick
  await tick(sql);
  expect([await runsOf(dated), await runsOf(broken), await runsOf(healthy)]).toEqual([1, 1, 1]);
  await sql`update runs set status = 'failed', finished_at = now() where schedule_id in ${sql([dated, broken, healthy])}`;
});
