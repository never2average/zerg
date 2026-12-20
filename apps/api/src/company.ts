// The company graph as a harness sees it, the harness library and enums.
import { canPlay } from "@zerg/identity";
import { budgetShape } from "./budgets";
import { type Actor, type Sql, compact, iso, refuse } from "./common";

/** One function in the schema's shape, with everything it owns. */
export async function readFunction(tx: Sql, f: any) {
  // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
  const members = await tx`select * from function_members where function_id = ${f.id} order by person_id`;
  const resources = await tx`select * from resources where function_id = ${f.id} order by id`;
  // every budget the function has had: one that was deleted stays, with the expires_at that ended it,
  // because ledger rows cite it and are read against its limit and period
  const budgets = await tx`select b.*, array(select person_id from budget_members m where m.budget_id = b.id order by person_id) as members
       from budgets b where b.function_id = ${f.id} order by split_part(b.id, '-', 2)::bigint`;
  const context = await tx`select * from context_entries where function_id = ${f.id} order by id`;
  const approvals = await tx`select * from approval_rules where function_id = ${f.id} order by id`;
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
      allocations: budgets.map(budgetShape),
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
  const functions = [];
  for (const f of fns) functions.push(await readFunction(sql, f));
  return { functions, people };
}

/** The harness library, with which ones the caller may switch to. */
export async function harnessLibrary(sql: Sql, actor: Actor) {
  const rows = await sql`
    select h.id, h.name, h.description, h.kind, h.function_id, f.name as function_name, h.person_id,
           (select count(*)::int from todos t where t.raised_by = h.id and t.state_means in ('pending', 'held')) as open_todos
    from harnesses h join functions f on f.id = h.function_id
    where h.workspace_id = ${actor.workspace_id} and h.revoked_at is null order by f.name, h.name`;
  const out = [];
  for (const h of rows)
    out.push(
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
    );
  return out;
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
