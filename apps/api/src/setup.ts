// Workspace administration: what has to exist before any harness can connect.
// Used by the bootstrap command and the tests. Over MCP the same things are done
// through admin.ts, which checks who is asking and records each change.
import type { Sql } from "@zerg/db";
import { issueKey } from "@zerg/identity";
import type { Amount, EnumValue, Means } from "./common";

type Value = { value: string; means?: Means; initial?: boolean; terminal?: boolean; months?: number; days?: number };

/** Starting values for the registry keys the platform reads. The company owns them from here on. */
const SEED_ENUMS: Record<string, Value[]> = {
  todo_state: [
    { value: "open", means: "pending", initial: true },
    { value: "on_hold", means: "held" },
    { value: "resolved", terminal: true },
    { value: "withdrawn", means: "void", terminal: true },
  ],
  todo_outcome: [
    { value: "approved", means: "positive" },
    { value: "answered", means: "positive" },
    { value: "declined", means: "negative" },
    { value: "countered", means: "negative" },
    { value: "not_needed", means: "void" },
  ],
  artifact_status: [
    { value: "draft", means: "pending", initial: true },
    { value: "active", means: "pending" },
    { value: "paused", means: "held" },
    { value: "done", means: "positive", terminal: true },
    { value: "abandoned", means: "negative", terminal: true },
    { value: "merged", means: "void", terminal: true },
  ],
  period: [
    { value: "day", days: 1 },
    { value: "week", days: 7 },
    { value: "month", months: 1 },
    { value: "quarter", months: 3 },
    { value: "year", months: 12 },
  ],
  resource_class: [{ value: "money" }, { value: "compute" }, { value: "people_time" }, { value: "data" }, { value: "platform_access" }],
  access_level: [{ value: "read" }, { value: "write" }, { value: "admin" }],
  unit: [{ value: "usd" }, { value: "gpu_hour" }, { value: "hour" }, { value: "row" }, { value: "seat" }, { value: "token" }],
  device_kind: [{ value: "laptop" }, { value: "phone" }, { value: "server" }],
  // what a requester may say about the answer it got (todo_accept)
  todo_verdict: [{ value: "sufficient" }, { value: "insufficient" }],
};

export async function createWorkspace(sql: Sql, name: string): Promise<string> {
  return sql.begin(async (tx) => {
    const [ws] = await tx`insert into workspaces (name) values (${name}) returning id`;
    for (const [key, values] of Object.entries(SEED_ENUMS)) {
      await tx`insert into enums (workspace_id, key) values (${ws.id}, ${key})`;
      for (const v of values)
        await tx`
          insert into enum_values (workspace_id, key, value, means, initial, terminal, months, days)
          values (${ws.id}, ${key}, ${v.value}, ${v.means ?? null}, ${v.initial ?? null}, ${v.terminal ?? null}, ${v.months ?? null}, ${v.days ?? null})`;
    }
    return ws.id as string;
  });
}

export async function addFunction(sql: Sql, workspace_id: string, name: string): Promise<string> {
  const [f] = await sql`insert into functions (workspace_id, name) values (${workspace_id}, ${name}) returning id`;
  return f.id;
}

/**
 * Inside a transaction: a person, their membership of a function, and their own
 * harness there (made active). The first person in a workspace is its first admin.
 */
export async function insertPerson(
  tx: Sql,
  workspace_id: string,
  p: { name: string; email?: string; function_id: string; role?: EnumValue; from?: string },
) {
  // one at a time per workspace, so two people cannot both be "the first"
  await tx`select 1 from workspaces where id = ${workspace_id} for update`;
  const [{ first }] = await tx`select not exists (select 1 from people where workspace_id = ${workspace_id}) as first`;
  const [person] = await tx`
    insert into people (workspace_id, name, email, workspace_admin) values (${workspace_id}, ${p.name}, ${p.email ?? null}, ${first}) returning id`;
  const [member] = await tx`
    insert into function_members (function_id, person_id, role, member_from)
    values (${p.function_id}, ${person.id}, ${p.role ?? null}::jsonb, coalesce(${p.from ?? null}::timestamptz, now())) returning member_from`;
  const [harness] = await tx`
    insert into harnesses (workspace_id, function_id, person_id, name) values (${workspace_id}, ${p.function_id}, ${person.id}, ${p.name + "'s harness"}) returning id, name`;
  await tx`update people set active_harness = ${harness.id} where id = ${person.id}`;
  return { person_id: person.id as string, harness_id: harness.id as string, harness_name: harness.name as string, member_from: member.member_from as Date, admin: first as boolean };
}

export async function addPerson(sql: Sql, workspace_id: string, p: { name: string; email?: string; function_id: string }) {
  return sql.begin(async (tx) => {
    const { person_id, harness_id } = await insertPerson(tx, workspace_id, p);
    return { person_id, harness_id };
  });
}

/** A harness in the library that is not one person's: shared by a function, or run in the compute area. */
export async function addHarness(sql: Sql, workspace_id: string, h: { name: string; function_id: string; description?: string; players?: string[] }) {
  const [row] = await sql`
    insert into harnesses (workspace_id, function_id, name, description) values (${workspace_id}, ${h.function_id}, ${h.name}, ${h.description ?? null}) returning id`;
  for (const p of h.players ?? []) await sql`insert into harness_players (harness_id, person_id) values (${row.id}, ${p})`;
  return row.id as string;
}

/** Enrol a device and issue the key it connects with. The token is shown once. */
export async function enrolDevice(sql: Sql, workspace_id: string, d: { person_id?: string; harness_id?: string; label?: string; kind?: string; expires_at?: Date }) {
  const kind = d.kind ? { enum: "device_kind", value: d.kind } : null;
  const [device] = await sql`
    insert into devices (workspace_id, person_id, kind, label) values (${workspace_id}, ${d.person_id ?? null}, ${kind}::jsonb, ${d.label ?? null}) returning id`;
  const key = await issueKey(sql, { workspace_id, person_id: d.person_id, harness_id: d.person_id ? undefined : d.harness_id, device_id: device.id, expires_at: d.expires_at });
  return { device_id: device.id as string, ...key };
}

export async function addResource(
  sql: Sql,
  workspace_id: string,
  r: { function_id: string; name: string; class: string; capacity?: Amount; access_levels?: string[] },
): Promise<string> {
  const levels: EnumValue[] | null = r.access_levels ? r.access_levels.map((value) => ({ enum: "access_level", value })) : null;
  const [row] = await sql`
    insert into resources (workspace_id, function_id, name, class, capacity, access_levels)
    values (${workspace_id}, ${r.function_id}, ${r.name}, ${{ enum: "resource_class", value: r.class }}::jsonb, ${r.capacity ?? null}::jsonb, ${levels}::jsonb)
    returning id`;
  return row.id;
}
