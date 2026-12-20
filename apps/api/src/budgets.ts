// Budgets (standing approvals) and the double-entry consumption ledger.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Amount, type EnumValue, type Sql, ENUM, ID, checkEnums, compact, dbNow, enumRow, isDateTime, iso, refuse, requireDecider, sameUnit } from "./common";

const enumValue = z.object({ enum: z.string(), value: z.string() }).strict();
const amount = z.object({ quantity: z.number().positive(), unit: enumValue }).strict();
const id = z.string().regex(ID, "must be an id such as BUD-12");
const when = z.string().refine(isDateTime, "must be a date-time with its offset, e.g. 2027-01-31T00:00:00Z");

const budgetFields = z
  .object({
    resource: id.optional(),
    members: z.array(id).min(1, "a budget needs at least one member").optional(),
    limit: amount.optional(),
    access: enumValue.optional(),
    period: enumValue.optional(),
    per_action_limit: amount.optional(),
    starts_at: when.optional(),
    expires_at: when.optional(),
  })
  .strict();
export type BudgetFields = z.infer<typeof budgetFields>;

export const budgetPayloadShape = z.object({ op: z.enum(["create", "update", "delete"]), target: id.optional(), budget: budgetFields.optional(), reason: z.string().optional() }).strict();

export const budgetPayload = budgetPayloadShape.refine(
  (p) => (p.op === "create" ? p.budget?.resource && p.budget.members?.length && (p.budget.limit || p.budget.access) : !!p.target),
  { message: "create needs budget.resource, budget.members and a limit or access level; update and delete need target" },
);

/** A stored budget in the schema's shape. `members` is the row's member list. */
export const budgetShape = (b: any) =>
  compact({
    id: b.id as string,
    resource: b.resource_id as string,
    members: b.members as string[],
    limit: b.limit_quantity === null ? undefined : { quantity: Number(b.limit_quantity), unit: b.limit_unit },
    access: b.access,
    period: b.period,
    per_action_limit: b.per_action_limit,
    starts_at: iso(b.starts_at),
    expires_at: iso(b.expires_at),
    created_by: b.created_by_todo,
  });

const withMembers = (tx: Sql, where: { id: string; workspace_id: string }, lock = false) =>
  lock
    ? tx`select b.*, array(select person_id from budget_members m where m.budget_id = b.id order by person_id) as members
         from budgets b where b.id = ${where.id} and b.workspace_id = ${where.workspace_id} for update of b`
    : tx`select b.*, array(select person_id from budget_members m where m.budget_id = b.id order by person_id) as members
         from budgets b where b.id = ${where.id} and b.workspace_id = ${where.workspace_id}`;

/** One budget of this workspace with its members, or nothing. Never another workspace's. */
export async function findBudget(tx: Sql, workspace_id: string, budget_id: string, lock = false) {
  const [b] = await withMembers(tx, { id: budget_id, workspace_id }, lock);
  return b as Record<string, any> | undefined;
}

/**
 * Carry out an approved budget change. Runs inside the resolving transaction,
 * which has checked that the function deciding still owns the resource.
 * An update changes only the fields the requester asked to change (`requested`):
 * everything else stays as it is stored now, whatever it was when the TODO was
 * raised. Returns the budget as stored afterwards.
 */
export async function applyBudgetOp(
  tx: Sql,
  actor: Actor,
  todo_id: string,
  owner_function: string,
  payload: z.infer<typeof budgetPayload>,
  requested: BudgetFields | null,
): Promise<Record<string, unknown>> {
  const ws = actor.workspace_id;
  const change = (entity: string, field: string, from: unknown, to: unknown) =>
    recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity, field, from, to, cause: todo_id });
  const checkMembers = async (members: string[]) => {
    const people = await tx`select id from people where workspace_id = ${ws} and id in ${tx(members)}`;
    if (people.length !== new Set(members).size) refuse("budget members must be people in this workspace");
  };

  if (payload.op === "create") {
    const b = payload.budget!;
    const members = [...new Set(b.members!)].sort();
    await checkMembers(members);
    const [row] = await tx`
      insert into budgets (workspace_id, function_id, resource_id, limit_quantity, limit_unit, access, period, per_action_limit, starts_at, expires_at, created_by, created_by_todo)
      values (${ws}, ${owner_function}, ${b.resource!}, ${b.limit ? String(b.limit.quantity) : null}::numeric, ${b.limit?.unit ?? null}::jsonb, ${b.access ?? null}::jsonb,
              ${b.period ?? null}::jsonb, ${b.per_action_limit ?? null}::jsonb, coalesce(${b.starts_at ?? null}::timestamptz, clock_timestamp()), ${b.expires_at ?? null},
              ${actor.harness_id}, ${todo_id})
      returning id`;
    for (const p of members) await tx`insert into budget_members (budget_id, person_id) values (${row.id}, ${p})`;
    await change(row.id, "created", null, { ...b, members });
    return budgetShape((await findBudget(tx, ws, row.id))!);
  }

  const cur = await findBudget(tx, ws, payload.target!, true);
  if (!cur) return refuse(`unknown budget ${payload.target}`);
  if (cur.function_id !== owner_function) refuse("that budget belongs to another function");
  const now = await dbNow(tx);
  if (cur.expires_at && new Date(cur.expires_at) <= now) refuse(`${cur.id} ended on ${iso(cur.expires_at)}; a budget that has ended is not changed. Ask for a new one (op: create)`);

  if (payload.op === "delete") {
    // "Deleting a budget is recorded by setting expires_at and adding a change": it stays
    // on record with its limit and period, which the ledger rows that cite it are read against.
    await tx`update budgets set expires_at = ${now} where id = ${cur.id}`;
    await change(cur.id, "expires_at", iso(cur.expires_at) ?? null, now.toISOString());
    return budgetShape((await findBudget(tx, ws, cur.id))!);
  }

  const b = requested ?? {};
  const same = (a: unknown, c: unknown) => JSON.stringify(a ?? null) === JSON.stringify(c ?? null);
  const from = cur.limit_quantity === null ? null : { quantity: Number(cur.limit_quantity), unit: cur.limit_unit };
  if (b.limit && !same(from, b.limit)) {
    await tx`update budgets set limit_quantity = ${String(b.limit.quantity)}::numeric, limit_unit = ${b.limit.unit}::jsonb where id = ${cur.id}`;
    await change(cur.id, "limit", from, b.limit);
  }
  for (const f of ["access", "period", "per_action_limit"] as const) {
    if (b[f] === undefined || same(cur[f], b[f])) continue;
    await tx`update budgets set ${tx(f)} = ${b[f]}::jsonb where id = ${cur.id}`;
    await change(cur.id, f, cur[f], b[f]);
  }
  if (b.expires_at && !same(iso(cur.expires_at), new Date(b.expires_at).toISOString())) {
    await tx`update budgets set expires_at = ${new Date(b.expires_at)} where id = ${cur.id}`;
    await change(cur.id, "expires_at", iso(cur.expires_at) ?? null, new Date(b.expires_at).toISOString());
  }
  if (b.members) {
    const members = [...new Set(b.members)].sort();
    await checkMembers(members);
    if (!same(cur.members, members)) {
      await tx`delete from budget_members where budget_id = ${cur.id}`;
      for (const p of members) await tx`insert into budget_members (budget_id, person_id) values (${cur.id}, ${p})`;
      await change(cur.id, "members", cur.members, members);
    }
  }
  return budgetShape((await findBudget(tx, ws, cur.id))!);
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

/**
 * How much room one demand side has for a draw of `quantity` against `cap`:
 * the net total so far (draws minus refunds, optionally within a window) and
 * what would be left after the draw. The sums are done by Postgres in numeric,
 * the type the ledger is kept in: in floating point 0.3 - 0.1 - 0.2 is below
 * zero, and a draw exactly up to a limit would be refused.
 */
async function room(tx: Sql, side: { budget_id?: string; todo_id?: string }, cap: string | number, quantity: number, window?: { start: Date; end: Date | null }) {
  const [row] = await tx`
    with drawn as (
      select coalesce(sum(case when reverses is null then quantity else -quantity end), 0) as total
      from consumptions
      where (${side.budget_id ?? null}::text is null or budget_id = ${side.budget_id ?? null})
        and (${side.todo_id ?? null}::text is null or todo_id = ${side.todo_id ?? null})
        and (${window?.start ?? null}::timestamptz is null or at >= ${window?.start ?? null})
        and (${window?.end ?? null}::timestamptz is null or at < ${window?.end ?? null})
    )
    select total::text as used, (${String(cap)}::numeric - total - ${String(quantity)}::numeric)::text as remaining,
           ${String(cap)}::numeric - total - ${String(quantity)}::numeric >= 0 as fits
    from drawn`;
  return { used: Number(row.used), remaining: Number(row.remaining), fits: row.fits as boolean };
}

/**
 * What an approved consumption TODO allows to be drawn: the amount the approver
 * countered with if they gave one, else the amount asked for. The grant is
 * signed for this same amount, so the ledger and the grant cannot disagree.
 */
export const approvedAmount = (payload: Record<string, any>, counter: Record<string, any> | null | undefined): Amount | undefined => counter?.amount ?? payload.amount;

/** Initiatives named on a ledger row: each once, each an initiative of this workspace. */
async function namedInitiatives(tx: Sql, ws: string, given: string[] | undefined): Promise<string[]> {
  const initiatives = [...new Set(given ?? [])];
  if (!initiatives.length) return [];
  const rows = await tx`select id from artifacts where workspace_id = ${ws} and is_initiative and id in ${tx(initiatives)}`;
  if (rows.length !== initiatives.length) refuse("initiatives must name artifacts that are initiatives");
  return initiatives;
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
    // shared lock: the resource cannot move to another function while this draw is being checked
    const [res] = await tx`select id, function_id from resources where id = ${input.resource} and workspace_id = ${ws} for share`;
    if (!res) refuse(`unknown resource ${input.resource}`);
    await checkEnums(tx, ws, [input.amount.unit]);
    const initiatives = await namedInitiatives(tx, ws, input.initiatives);

    // Both demand sides are locked before the time is read: draws on one budget or under one
    // approval then carry times in the order they were checked, and each is counted in the
    // period its own time falls in.
    const b = input.budget ? await findBudget(tx, ws, input.budget, true) : undefined;
    if (input.budget && !b) refuse(`unknown budget ${input.budget}`);
    const [t] = input.todo ? await tx`select * from todos where id = ${input.todo} and workspace_id = ${ws} for update` : [];
    const now = await dbNow(tx);
    let remaining: number | undefined;

    if (b) {
      if (b.resource_id !== input.resource) refuse(`${input.budget} is a budget on a different resource`);
      if (new Date(b.starts_at) > now) refuse(`${input.budget} has not started`);
      if (b.expires_at && new Date(b.expires_at) <= now) refuse(`${input.budget} has ended`);
      if (!actor.person_id || !b.members.includes(actor.person_id)) refuse(`you are not a member of ${input.budget}; raise a resource_consumption_approval instead`);
      const per: Amount | null = b.per_action_limit;
      if (per && (!sameUnit(per.unit, input.amount.unit) || input.amount.quantity > per.quantity))
        refuse(`one draw on ${input.budget} may be at most ${per.quantity} ${per.unit.value}; raise a resource_consumption_approval for more`);
      if (b.limit_quantity !== null) {
        if (!sameUnit(b.limit_unit as EnumValue, input.amount.unit)) refuse(`${input.budget} is counted in ${b.limit_unit.value}`);
        const length = b.period ? await enumRow(tx, ws, b.period as EnumValue) : null;
        const window = periodWindow(new Date(b.starts_at), now, length, b.expires_at ? new Date(b.expires_at) : null);
        const r = await room(tx, { budget_id: b.id }, b.limit_quantity, input.amount.quantity, window);
        if (!r.fits)
          refuse(`this would take ${input.budget} over its limit (${r.used} of ${Number(b.limit_quantity)} ${b.limit_unit.value} used this period); raise a resource_consumption_approval for the excess`);
        remaining = r.remaining;
      }
    }

    if (input.todo) {
      if (!t || t.type !== "resource_consumption_approval") refuse(`${input.todo} is not a resource consumption approval`);
      if (t.requester !== actor.harness_id) refuse(`${input.todo} was not approved for this harness`);
      if (t.state_means !== "positive" || !t.resolution?.grant || t.resolution.voided) refuse(`${input.todo} is not an approval that still holds`);
      if (new Date(t.resolution.grant.expires_at) <= now) refuse(`the grant on ${input.todo} has expired`);
      if (t.payload.resource !== input.resource) refuse(`${input.todo} approves a different resource`);
      // an approval is the owning function's word, and only for as long as it owns the resource
      if (t.to_function !== res.function_id) refuse(`${input.resource} now belongs to ${res.function_id}, which did not give the approval ${input.todo}; raise the request again`);
      const approved = approvedAmount(t.payload, t.resolution.counter);
      if (!approved) return refuse(`${input.todo} grants access, not a quantity`);
      if (!sameUnit(approved.unit, input.amount.unit)) refuse(`${input.todo} is approved in ${approved.unit.value}`);
      const r = await room(tx, { todo_id: t.id }, approved.quantity, input.amount.quantity);
      if (!r.fits) refuse(`this exceeds what ${input.todo} approved (${r.used} of ${approved.quantity} ${approved.unit.value} already drawn)`);
      remaining = remaining === undefined ? r.remaining : Math.min(remaining, r.remaining);
    }

    const [row] = await tx`
      insert into consumptions (workspace_id, resource_id, quantity, unit, by, person, at, budget_id, todo_id, purpose, initiatives)
      values (${ws}, ${input.resource}, ${String(input.amount.quantity)}::numeric, ${input.amount.unit}::jsonb, ${actor.harness_id}, ${actor.person_id}, ${now},
              ${input.budget ?? null}, ${input.todo ?? null}, ${input.purpose ?? null}, ${tx.array(initiatives, "TEXT")})
      returning id, at`;
    return compact({ id: row.id as string, at: iso(row.at), remaining });
  });
}

export const refundInput = z
  .object({
    consumption: z.string(),
    quantity: z.number().positive().optional().describe("Defaults to everything not yet refunded."),
    purpose: z.string().optional(),
    initiatives: z.array(z.string()).optional().describe("Initiatives this refund is taken off. A refund names its own: it does not take over those of the draw it reverses."),
  })
  .strict();

/** A contra entry: same resource and same budget or TODO as the draw it reverses. */
export async function refund(sql: Sql, actor: Actor, raw: z.infer<typeof refundInput>) {
  const input = refundInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [orig] = await tx`
      select c.*, c.quantity::text as drawn, r.function_id as owner from consumptions c join resources r on r.id = c.resource_id
      where c.id = ${input.consumption} and c.workspace_id = ${ws}`;
    if (!orig) refuse(`unknown consumption ${input.consumption}`);
    if (orig.reverses) refuse("a refund cannot itself be refunded");
    if (orig.by !== actor.harness_id) {
      if (orig.owner !== actor.function_id) refuse("only the harness that drew it or the owning function can refund a draw");
      await requireDecider(tx, actor, `refund a draw on ${orig.resource_id}`);
    }
    const initiatives = await namedInitiatives(tx, ws, input.initiatives);
    const beyond = initiatives.filter((i) => !(orig.initiatives as string[]).includes(i));
    if (beyond.length) refuse(`${orig.id} was not drawn under ${beyond.join(", ")}; a refund can be taken off only the initiatives its draw names`);
    await tx`select pg_advisory_xact_lock(hashtext(${orig.id}))`;
    // in numeric, like the ledger: what is left of 0.3 after refunding 0.1 is 0.2, not 0.19999999999999998
    const asked = input.quantity === undefined ? null : String(input.quantity);
    const [sum] = await tx`
      with done as (select ${orig.drawn}::numeric - coalesce(sum(quantity), 0) as open from consumptions where reverses = ${orig.id})
      select open::text as open, coalesce(${asked}::numeric, open)::text as quantity,
             coalesce(${asked}::numeric, open) > 0 and coalesce(${asked}::numeric, open) <= open as fits
      from done`;
    if (!sum.fits) refuse(`only ${Number(sum.open)} ${orig.unit.value} of ${orig.id} is left to refund`);
    const [row] = await tx`
      insert into consumptions (workspace_id, resource_id, quantity, unit, by, person, budget_id, todo_id, purpose, initiatives, reverses)
      values (${ws}, ${orig.resource_id}, ${sum.quantity}::numeric, ${orig.unit}::jsonb, ${actor.harness_id}, ${actor.person_id}, ${orig.budget_id}, ${orig.todo_id},
              ${input.purpose ?? null}, ${tx.array(initiatives, "TEXT")}, ${orig.id})
      returning id, at`;
    return { id: row.id as string, at: iso(row.at), refunded: Number(sum.quantity) };
  });
}

export { ENUM };
