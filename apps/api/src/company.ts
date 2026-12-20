// The company graph as a harness sees it, the harness library, sessions and enums.
import { z } from "zod";
import { canPlay } from "@zerg/identity";
import { type Actor, type Sql, compact, iso, refuse } from "./common";

/** One function in the schema's shape, with everything it owns. */
export async function readFunction(tx: Sql, f: any) {
  const [members, resources, budgets, context, approvals] = await Promise.all([
    tx`select * from function_members where function_id = ${f.id} order by person_id`,
    tx`select * from resources where function_id = ${f.id} order by id`,
    tx`select b.*, array(select person_id from budget_members m where m.budget_id = b.id order by person_id) as members
       from budgets b where b.function_id = ${f.id} and b.deleted_at is null order by b.id`,
    tx`select * from context_entries where function_id = ${f.id} order by id`,
    tx`select * from approval_rules where function_id = ${f.id} order by id`,
  ]);
  return compact({
    id: f.id as string,
    name: f.name as string,
    members: members.map((m: any) => compact({ person: m.person_id, role: m.role, from: iso(m.member_from), until: iso(m.member_until) })),
    escalates_to: f.escalates_to,
    measures: f.measures,
    optimized: f.optimized,
    owns: {
      resources: resources.map((r: any) =>
        compact({ id: r.id, name: r.name, class: r.class, classification: r.classification, capacity: r.capacity, capacity_period: r.capacity_period, access_levels: r.access_levels, person: r.person_id }),
      ),
      allocations: budgets.map((b: any) =>
        compact({
          id: b.id,
          resource: b.resource_id,
          members: b.members,
          limit: b.limit_quantity === null ? undefined : { quantity: Number(b.limit_quantity), unit: b.limit_unit },
          access: b.access,
          period: b.period,
          per_action_limit: b.per_action_limit,
          starts_at: iso(b.starts_at),
          expires_at: iso(b.expires_at),
          created_by: b.created_by,
        }),
      ),
      context: context.map((c: any) => compact({ topic: c.topic, description: c.description, artifact: c.artifact_id, contact: c.contact })),
      approvals: approvals.map((a: any) => compact({ resource: a.resource_id, up_to: a.up_to, approvers: a.approvers })),
    },
  });
}

/** Who owns what: the thing a harness reads to know which function to ask. */
export async function company(sql: Sql, actor: Actor, function_id?: string) {
  const fns = await sql`
    select * from functions where workspace_id = ${actor.workspace_id} and (${function_id ?? null}::text is null or id = ${function_id ?? null}) order by name`;
  if (function_id && !fns.length) refuse(`unknown function ${function_id}`);
  const people = await sql`select id, name from people where workspace_id = ${actor.workspace_id} order by name`;
  return { functions: await Promise.all(fns.map((f: any) => readFunction(sql, f))), people };
}

/** The harness library, with which ones the caller may switch to. */
export async function harnessLibrary(sql: Sql, actor: Actor) {
  const rows = await sql`
    select h.id, h.name, h.description, h.kind, h.function_id, f.name as function_name, h.person_id,
           (select count(*)::int from todos t where t.raised_by = h.id and t.state_means in ('pending', 'held')) as open_todos
    from harnesses h join functions f on f.id = h.function_id
    where h.workspace_id = ${actor.workspace_id} and h.revoked_at is null order by f.name, h.name`;
  return Promise.all(
    rows.map(async (h: any) =>
      compact({
        id: h.id,
        name: h.name,
        description: h.description,
        kind: h.kind,
        function: h.function_id,
        function_name: h.function_name,
        personal_to: h.person_id,
        open_todos: h.open_todos,
        active: h.id === actor.harness_id,
        can_switch: actor.person_id ? await canPlay(sql, actor.person_id, h.id) : false,
      }),
    ),
  );
}

export const sessionInput = z.object({ todos: z.array(z.string()).optional().describe("TODOs this session is relevant to.") });

/** Register a session under the active harness's TODO list. Returns where its JSONL goes. */
export async function startSession(sql: Sql, actor: Actor, raw: z.infer<typeof sessionInput>) {
  const input = sessionInput.parse(raw);
  if (!actor.device_id) refuse("this key is not tied to a device, and every session needs a device tag");
  const base = (process.env.ZERG_OBJECT_STORE_URL ?? "").replace(/\/$/, "");
  if (!base) throw new Error("ZERG_OBJECT_STORE_URL is not set");
  return sql.begin(async (tx) => {
    const [{ id }] = await tx`select mint_id('SES') as id`;
    const uri = `${base}/${actor.workspace_id}/${actor.harness_id}/${id}.jsonl`;
    await tx`
      insert into sessions (id, workspace_id, harness_id, uri, device_id, started_by, person_id)
      values (${id}, ${actor.workspace_id}, ${actor.harness_id}, ${uri}, ${actor.device_id}, ${actor.harness_id}, ${actor.person_id})`;
    for (const t of input.todos ?? []) {
      const [todo] = await tx`select 1 from todos where id = ${t} and raised_by = ${actor.harness_id}`;
      if (!todo) refuse(`${t} is not in this harness's TODO list`);
      await tx`insert into todo_sessions (todo_id, session_id) values (${t}, ${id})`;
    }
    return { id: id as string, uri };
  });
}

export async function endSession(sql: Sql, actor: Actor, id: string) {
  const rows = await sql`update sessions set ended_at = now() where id = ${id} and harness_id = ${actor.harness_id} and ended_at is null returning id`;
  if (!rows.length) refuse(`${id} is not an open session of this harness`);
  return { id };
}

export async function readEnums(sql: Sql, workspace_id: string, key?: string) {
  const enums = await sql`select key, version, owner from enums where workspace_id = ${workspace_id} and (${key ?? null}::text is null or key = ${key ?? null}) order by key`;
  if (key && !enums.length) refuse(`unknown enum ${key}`);
  const values = await sql`select * from enum_values where workspace_id = ${workspace_id} order by key, value`;
  return enums.map((e: any) =>
    compact({
      key: e.key,
      version: e.version,
      owner: e.owner,
      values: values
        .filter((v: any) => v.key === e.key)
        .map((v: any) => compact({ value: v.value, label: v.label, terminal: v.terminal, next: v.next, deprecated: v.deprecated, initial: v.initial, means: v.means, months: v.months, days: v.days })),
    }),
  );
}
