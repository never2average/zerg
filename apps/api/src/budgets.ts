// Budgets (standing approvals) and the double-entry consumption ledger.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Amount, type EnumValue, type Sql, ENUM, checkEnums, compact, enumRow, iso, refuse, sameUnit } from "./common";

const enumValue = z.object({ enum: z.string(), value: z.string() }).strict();
const amount = z.object({ quantity: z.number().positive(), unit: enumValue }).strict();

const budgetFields = z
  .object({
    resource: z.string().optional(),
    members: z.array(z.string()).optional(),
    limit: amount.optional(),
    access: enumValue.optional(),
    period: enumValue.optional(),
    per_action_limit: amount.optional(),
    starts_at: z.string().optional(),
    expires_at: z.string().optional(),
  })
  .strict();

export const budgetPayload = z
  .object({ op: z.enum(["create", "update", "delete"]), target: z.string().optional(), budget: budgetFields.optional(), reason: z.string().optional() })
  .strict()
  .refine((p) => (p.op === "create" ? p.budget?.resource && p.budget.members?.length && (p.budget.limit || p.budget.access) : !!p.target), {
    message: "create needs budget.resource, budget.members and a limit or access level; update and delete need target",
  });

/** Carry out an approved budget change. Runs inside the resolving transaction. */
export async function applyBudgetOp(tx: Sql, actor: Actor, todo_id: string, owner_function: string, payload: z.infer<typeof budgetPayload>) {
  const ws = actor.workspace_id;
  const b = payload.budget ?? {};
  const change = (entity: string, field: string, from: unknown, to: unknown) =>
    recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity, field, from, to, cause: todo_id });

  if (b.members) {
    const people = await tx`select id from people where workspace_id = ${ws} and id in ${tx(b.members)}`;
    if (people.length !== new Set(b.members).size) refuse("budget members must be people in this workspace");
  }

  if (payload.op === "create") {
    const [row] = await tx`
      insert into budgets (workspace_id, function_id, resource_id, limit_quantity, limit_unit, access, period, per_action_limit, starts_at, expires_at, created_by)
      values (${ws}, ${owner_function}, ${b.resource!}, ${b.limit?.quantity ?? null}, ${b.limit?.unit ?? null}::jsonb, ${b.access ?? null}::jsonb,
              ${b.period ?? null}::jsonb, ${b.per_action_limit ?? null}::jsonb, ${b.starts_at ?? new Date().toISOString()}, ${b.expires_at ?? null}, ${actor.harness_id})
      returning id`;
    for (const p of new Set(b.members!)) await tx`insert into budget_members (budget_id, person_id) values (${row.id}, ${p})`;
    await change(row.id, "created", null, b);
    return;
  }

  const [cur] = await tx`select * from budgets where id = ${payload.target!} and workspace_id = ${ws} and deleted_at is null for update`;
  if (!cur) refuse(`unknown budget ${payload.target}`);
  if (cur.function_id !== owner_function) refuse("that budget belongs to another function");

  if (payload.op === "delete") {
    await tx`update budgets set deleted_at = now() where id = ${cur.id}`;
    await change(cur.id, "deleted", false, true);
    return;
  }

  const same = (a: unknown, c: unknown) => JSON.stringify(a ?? null) === JSON.stringify(c ?? null);
  const from = cur.limit_quantity === null ? null : { quantity: Number(cur.limit_quantity), unit: cur.limit_unit };
  if (b.limit && !same(from, b.limit)) {
    await tx`update budgets set limit_quantity = ${b.limit.quantity}, limit_unit = ${b.limit.unit}::jsonb where id = ${cur.id}`;
    await change(cur.id, "limit", from, b.limit);
  }
  for (const f of ["access", "period", "per_action_limit"] as const) {
    if (b[f] === undefined || same(cur[f], b[f])) continue;
    await tx`update budgets set ${tx(f)} = ${b[f]}::jsonb where id = ${cur.id}`;
    await change(cur.id, f, cur[f], b[f]);
  }
  if (b.expires_at && !same(iso(cur.expires_at), new Date(b.expires_at).toISOString())) {
    await tx`update budgets set expires_at = ${b.expires_at} where id = ${cur.id}`;
    await change(cur.id, "expires_at", iso(cur.expires_at) ?? null, b.expires_at);
  }
  if (b.members) {
    const before = (await tx`select person_id from budget_members where budget_id = ${cur.id} order by person_id`).map((r: any) => r.person_id);
    if (same(before, [...new Set(b.members)].sort())) return;
    await tx`delete from budget_members where budget_id = ${cur.id}`;
    for (const p of new Set(b.members)) await tx`insert into budget_members (budget_id, person_id) values (${cur.id}, ${p})`;
    await change(cur.id, "members", before, [...new Set(b.members)].sort());
  }
}

/** The period containing `at`: periods run back to back from starts_at, start inclusive. */
export function periodWindow(starts_at: Date, at: Date, length: { months: number | null; days: number | null } | null, expires_at: Date | null) {
  if (!length || (!length.months && !length.days)) return { start: starts_at, end: expires_at };
  if (length.days) {
    const ms = length.days * 864e5;
    const k = Math.floor((at.getTime() - starts_at.getTime()) / ms);
    return { start: new Date(starts_at.getTime() + k * ms), end: new Date(starts_at.getTime() + (k + 1) * ms) };
  }
  // k-th period starts at starts_at + k*months, day clamped to the month's length
  const addMonths = (k: number) => {
    const d = new Date(starts_at);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + k * length.months!);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
    return d;
  };
  let k = Math.max(0, Math.floor(((at.getUTCFullYear() - starts_at.getUTCFullYear()) * 12 + at.getUTCMonth() - starts_at.getUTCMonth()) / length.months!) - 1);
  while (addMonths(k + 1) <= at) k++;
  return { start: addMonths(k), end: addMonths(k + 1) };
}

/** Net total (draws minus refunds) on one demand side, optionally within a window. */
async function netDrawn(tx: Sql, side: { budget_id?: string; todo_id?: string }, window?: { start: Date; end: Date | null }) {
  const [row] = await tx`
    select coalesce(sum(case when reverses is null then quantity else -quantity end), 0) as total
    from consumptions
    where (${side.budget_id ?? null}::text is null or budget_id = ${side.budget_id ?? null})
      and (${side.todo_id ?? null}::text is null or todo_id = ${side.todo_id ?? null})
      and (${window?.start ?? null}::timestamptz is null or at >= ${window?.start ?? null})
      and (${window?.end ?? null}::timestamptz is null or at < ${window?.end ?? null})`;
  return Number(row.total);
}

export const drawInput = z
  .object({
    resource: z.string(),
    amount,
    budget: z.string().optional().describe("Budget to draw on. You must be one of its members."),
    todo: z.string().optional().describe("Approved resource_consumption_approval TODO to draw under."),
    purpose: z.string().optional(),
    initiatives: z.array(z.string()).optional(),
  })
  .refine((d) => d.budget || d.todo, "name the budget or the approved TODO this draw is made under");

export async function draw(sql: Sql, actor: Actor, raw: z.infer<typeof drawInput>) {
  const input = drawInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const now = new Date();
    const [res] = await tx`select id from resources where id = ${input.resource} and workspace_id = ${ws}`;
    if (!res) refuse(`unknown resource ${input.resource}`);
    await checkEnums(tx, ws, [input.amount.unit]);
    if (input.initiatives?.length) {
      const rows = await tx`select id from artifacts where workspace_id = ${ws} and is_initiative and id in ${tx(input.initiatives)}`;
      if (rows.length !== new Set(input.initiatives).size) refuse("initiatives must name artifacts that are initiatives");
    }
    let remaining: number | undefined;

    if (input.budget) {
      const [b] = await tx`select * from budgets where id = ${input.budget} and workspace_id = ${ws} and deleted_at is null for update`;
      if (!b) refuse(`unknown budget ${input.budget}`);
      if (b.resource_id !== input.resource) refuse(`${input.budget} is a budget on a different resource`);
      if (new Date(b.starts_at) > now) refuse(`${input.budget} has not started`);
      if (b.expires_at && new Date(b.expires_at) <= now) refuse(`${input.budget} has expired`);
      const [member] = actor.person_id ? await tx`select 1 from budget_members where budget_id = ${b.id} and person_id = ${actor.person_id}` : [];
      if (!member) refuse(`you are not a member of ${input.budget}; raise a resource_consumption_approval instead`);
      const per: Amount | null = b.per_action_limit;
      if (per && (!sameUnit(per.unit, input.amount.unit) || input.amount.quantity > per.quantity))
        refuse(`one draw on ${input.budget} may be at most ${per.quantity} ${per.unit.value}; raise a resource_consumption_approval for more`);
      if (b.limit_quantity !== null) {
        if (!sameUnit(b.limit_unit as EnumValue, input.amount.unit)) refuse(`${input.budget} is counted in ${b.limit_unit.value}`);
        const length = b.period ? await enumRow(tx, ws, b.period as EnumValue) : null;
        const window = periodWindow(new Date(b.starts_at), now, length, b.expires_at ? new Date(b.expires_at) : null);
        const used = await netDrawn(tx, { budget_id: b.id }, window);
        remaining = Number(b.limit_quantity) - used - input.amount.quantity;
        if (remaining < 0)
          refuse(`this would take ${input.budget} over its limit (${used} of ${Number(b.limit_quantity)} ${b.limit_unit.value} used this period); raise a resource_consumption_approval for the excess`);
      }
    }

    if (input.todo) {
      const [t] = await tx`select * from todos where id = ${input.todo} and workspace_id = ${ws} for update`;
      if (!t || t.type !== "resource_consumption_approval") refuse(`${input.todo} is not a resource consumption approval`);
      if (t.requester !== actor.harness_id) refuse(`${input.todo} was not approved for this harness`);
      if (t.state_means !== "positive" || !t.resolution?.grant || t.resolution.voided) refuse(`${input.todo} is not an approval that still holds`);
      if (new Date(t.resolution.grant.expires_at) <= now) refuse(`the grant on ${input.todo} has expired`);
      if (t.payload.resource !== input.resource) refuse(`${input.todo} approves a different resource`);
      const approved: Amount | undefined = t.resolution.counter?.amount ?? t.payload.amount;
      if (!approved) refuse(`${input.todo} grants access, not a quantity`);
      if (!sameUnit(approved!.unit, input.amount.unit)) refuse(`${input.todo} is approved in ${approved!.unit.value}`);
      const used = await netDrawn(tx, { todo_id: t.id });
      const left = approved!.quantity - used - input.amount.quantity;
      if (left < 0) refuse(`this exceeds what ${input.todo} approved (${used} of ${approved!.quantity} ${approved!.unit.value} already drawn)`);
      remaining = remaining === undefined ? left : Math.min(remaining, left);
    }

    const [row] = await tx`
      insert into consumptions (workspace_id, resource_id, quantity, unit, by, person, at, budget_id, todo_id, purpose, initiatives)
      values (${ws}, ${input.resource}, ${input.amount.quantity}, ${input.amount.unit}::jsonb, ${actor.harness_id}, ${actor.person_id}, ${now},
              ${input.budget ?? null}, ${input.todo ?? null}, ${input.purpose ?? null}, ${tx.array(input.initiatives ?? [], "TEXT")})
      returning id`;
    return compact({ id: row.id as string, at: now.toISOString(), remaining });
  });
}

export const refundInput = z.object({
  consumption: z.string(),
  quantity: z.number().positive().optional().describe("Defaults to everything not yet refunded."),
  purpose: z.string().optional(),
});

/** A contra entry: same resource and same budget or TODO as the draw it reverses. */
export async function refund(sql: Sql, actor: Actor, raw: z.infer<typeof refundInput>) {
  const input = refundInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [orig] = await tx`
      select c.*, r.function_id as owner from consumptions c join resources r on r.id = c.resource_id
      where c.id = ${input.consumption} and c.workspace_id = ${ws}`;
    if (!orig) refuse(`unknown consumption ${input.consumption}`);
    if (orig.reverses) refuse("a refund cannot itself be refunded");
    if (orig.by !== actor.harness_id && orig.owner !== actor.function_id) refuse("only the harness that drew it or the owning function can refund a draw");
    await tx`select pg_advisory_xact_lock(hashtext(${orig.id}))`;
    const [done] = await tx`select coalesce(sum(quantity), 0) as q from consumptions where reverses = ${orig.id}`;
    const left = Number(orig.quantity) - Number(done.q);
    const quantity = input.quantity ?? left;
    if (quantity <= 0 || quantity > left) refuse(`only ${left} ${orig.unit.value} of ${orig.id} is left to refund`);
    const [row] = await tx`
      insert into consumptions (workspace_id, resource_id, quantity, unit, by, person, budget_id, todo_id, purpose, initiatives, reverses)
      values (${ws}, ${orig.resource_id}, ${quantity}, ${orig.unit}::jsonb, ${actor.harness_id}, ${actor.person_id}, ${orig.budget_id}, ${orig.todo_id},
              ${input.purpose ?? null}, ${tx.array(orig.initiatives ?? [], "TEXT")}, ${orig.id})
      returning id, at`;
    return { id: row.id as string, at: iso(row.at), refunded: quantity };
  });
}

export { ENUM };
