// The four TODO types: raise, resolve, change state, read.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Amount, type EnumValue, type Means, type Sql, ENUM, checkEnums, compact, enumRow, initialValue, iso, refuse, sameUnit, some } from "./common";
import { applyBudgetOp, budgetPayload } from "./budgets";

const enumValue = z.object({ enum: z.string(), value: z.string() }).strict();
const amount = z.object({ quantity: z.number().positive(), unit: enumValue }).strict();

const payloads = {
  context_clarification: z.object({ question: z.string().min(1), already_known: z.string().optional() }).strict(),
  approach_approval: z
    .object({ summary: z.string().min(1), plan: z.string().optional(), plan_version: z.number().int().optional(), affected: z.array(z.string()).optional() })
    .strict(),
  resource_consumption_approval: z
    .object({
      resource: z.string(),
      amount: amount.optional(),
      access: enumValue.optional(),
      purpose: z.string().min(1),
      budget: z.string().optional(),
      window: z.object({ from: z.string(), to: z.string() }).strict().optional(),
    })
    .strict()
    .refine((p) => p.amount || p.access, "give an amount, an access level, or both"),
  resource_budget_crud: budgetPayload,
};

export const TODO_TYPES = Object.keys(payloads) as (keyof typeof payloads)[];
export type TodoType = (typeof TODO_TYPES)[number];

const LINK_RELS = ["depends_on", "caused_by", "supersedes", "part_of", "escalation_of", "duplicate_of", "handover_of", "revises", "invalidated_by"] as const;

export const raiseInput = z.object({
  type: z.enum(TODO_TYPES),
  to: z.string().optional().describe("Function to ask. Needed for context_clarification and approach_approval; for the two resource types it is always the function that owns the resource."),
  payload: z.record(z.string(), z.unknown()),
  initiatives: z.array(z.string()).optional(),
  about: z.array(z.record(z.string(), z.unknown())).optional(),
  links: z.array(z.object({ rel: z.enum(LINK_RELS), todo: z.string() })).optional(),
  awaits: z.array(z.string()).optional(),
  sessions: z.array(z.string()).optional(),
  for: z.object({ artifact: z.string(), section: z.string().optional() }).optional(),
  blocking: z.boolean().optional(),
  batch: z.string().optional(),
  due_at: z.string().optional(),
});

async function inWorkspace(tx: Sql, table: "todos" | "artifacts" | "functions" | "sessions", ids: string[], workspace_id: string, what: string) {
  if (!ids.length) return;
  const rows = await tx`select id from ${tx(table)} where workspace_id = ${workspace_id} and id in ${tx(ids)}`;
  const found = new Set(rows.map((r: { id: string }) => r.id));
  const missing = ids.filter((i) => !found.has(i));
  if (missing.length) refuse(`unknown ${what}: ${missing.join(", ")}`);
}

export async function raiseTodo(sql: Sql, actor: Actor, raw: z.infer<typeof raiseInput>) {
  const input = raiseInput.parse(raw);
  const parsed = payloads[input.type].safeParse(input.payload);
  if (!parsed.success) refuse(`payload does not fit ${input.type}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const payload = parsed.data as Record<string, any>;

  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    let to = input.to;

    if (input.type === "resource_consumption_approval") {
      const [res] = await tx`select function_id, access_levels from resources where id = ${payload.resource} and workspace_id = ${ws}`;
      if (!res) refuse(`unknown resource ${payload.resource}`);
      to = res.function_id;
      await checkEnums(tx, ws, [payload.amount?.unit, payload.access]);
      if (payload.access && res.access_levels && !(res.access_levels as EnumValue[]).some((l) => sameUnit(l, payload.access)))
        refuse(`${payload.resource} does not offer the access level "${payload.access.value}"`);
    } else if (input.type === "resource_budget_crud") {
      const resource_id =
        payload.budget?.resource ?? (payload.target ? (await tx`select resource_id from budgets where id = ${payload.target} and workspace_id = ${ws}`)[0]?.resource_id : undefined);
      const [res] = resource_id ? await tx`select function_id from resources where id = ${resource_id} and workspace_id = ${ws}` : [];
      if (!res) refuse("name the budget (target) or the resource (budget.resource) this change is for");
      to = res.function_id;
      if (payload.op === "update") {
        // store the whole proposed budget, not a patch: what is not being changed is carried over
        const [cur] = await tx`
          select b.*, array(select person_id from budget_members m where m.budget_id = b.id order by person_id) as members
          from budgets b where b.id = ${payload.target} and b.deleted_at is null`;
        if (!cur) refuse(`unknown budget ${payload.target}`);
        payload.budget = compact({
          resource: cur.resource_id,
          members: cur.members,
          limit: cur.limit_quantity === null ? undefined : { quantity: Number(cur.limit_quantity), unit: cur.limit_unit },
          access: cur.access,
          period: cur.period,
          per_action_limit: cur.per_action_limit,
          ...payload.budget,
        });
      }
      await checkEnums(tx, ws, [payload.budget?.limit?.unit, payload.budget?.per_action_limit?.unit, payload.budget?.period, payload.budget?.access]);
    } else if (!to) refuse(`say which function to ask ("to") for a ${input.type}`);
    if (input.type === "approach_approval" && !payload.affected?.length) payload.affected = [to];

    await inWorkspace(tx, "functions", [to!], ws, "function");
    await inWorkspace(tx, "todos", (input.links ?? []).map((l) => l.todo), ws, "linked TODO");
    await inWorkspace(tx, "sessions", input.sessions ?? [], ws, "session");
    const initiatives = [...new Set([...(input.initiatives ?? []), ...(input.awaits ?? [])])];
    if (initiatives.length) {
      const rows = await tx`select id from artifacts where workspace_id = ${ws} and is_initiative and id in ${tx(initiatives)}`;
      if (rows.length !== initiatives.length) refuse("initiatives and awaits must name artifacts that are initiatives");
    }
    if (input.for) await inWorkspace(tx, "artifacts", [input.for.artifact], ws, "artifact");

    const state = await initialValue(tx, ws, ENUM.todoState);
    const stateValue = { enum: ENUM.todoState, value: state.value };
    const [todo] = await tx`
      insert into todos (workspace_id, raised_by, requester, type, to_function, state, state_means, payload, about, for_artifact, for_section, blocking, batch, due_at)
      values (${ws}, ${actor.harness_id}, ${actor.harness_id}, ${input.type}, ${to!}, ${stateValue}::jsonb, ${state.means ?? "pending"},
              ${payload}::jsonb, ${input.about ?? []}::jsonb, ${input.for?.artifact ?? null}, ${input.for?.section ?? null},
              ${input.blocking ?? null}, ${input.batch ?? null}, ${input.due_at ?? null})
      returning id`;
    await tx`insert into todo_events (todo_id, by, person, state) values (${todo.id}, ${actor.harness_id}, ${actor.person_id}, ${stateValue}::jsonb)`;
    for (const l of input.links ?? []) await tx`insert into todo_links (todo_id, rel, target_id, by) values (${todo.id}, ${l.rel}, ${l.todo}, ${actor.harness_id})`;
    for (const a of input.initiatives ?? []) await tx`insert into todo_initiatives (todo_id, artifact_id) values (${todo.id}, ${a}) on conflict do nothing`;
    for (const a of input.awaits ?? []) await tx`insert into todo_awaits (todo_id, artifact_id) values (${todo.id}, ${a}) on conflict do nothing`;
    for (const s of input.sessions ?? []) await tx`insert into todo_sessions (todo_id, session_id) values (${todo.id}, ${s}) on conflict do nothing`;
    return readTodo(tx, ws, todo.id);
  });
}

export const resolveInput = z.object({
  id: z.string(),
  outcome: z.string().describe("A value of the todo_outcome enum, e.g. approved, answered, declined."),
  answer: z.string().optional(),
  counter: z.record(z.string(), z.unknown()).optional().describe("A counter-proposal in the same shape as the payload."),
  access: z.object({ enum: z.string(), value: z.string() }).optional().describe("Access level granted, if lower than asked."),
  expires_at: z.string().optional().describe("When the grant ends. Defaults to the requested window's end, else 30 days."),
});

function grantToken(claims: Record<string, unknown>): string {
  const secret = process.env.ZERG_GRANT_SECRET;
  if (!secret) throw new Error("ZERG_GRANT_SECRET is not set");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = new Bun.CryptoHasher("sha256", secret).update(body).digest("base64url");
  return `zg_${body}.${sig}`;
}

/** For an owning system: check a grant and read what it allows. */
export function verifyGrant(token: string): Record<string, unknown> | null {
  const secret = process.env.ZERG_GRANT_SECRET;
  const m = /^zg_([^.]+)\.(.+)$/.exec(token);
  if (!secret || !m) return null;
  const sig = new Bun.CryptoHasher("sha256", secret).update(m[1]!).digest("base64url");
  if (sig.length !== m[2]!.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(m[2]!))) return null;
  const claims = JSON.parse(Buffer.from(m[1]!, "base64url").toString());
  return typeof claims.exp === "string" && new Date(claims.exp) > new Date() ? claims : null;
}

async function mayApprove(tx: Sql, actor: Actor, function_id: string, resource_id: string, asked?: Amount) {
  const rules = await tx`select up_to, approvers from approval_rules where function_id = ${function_id} and (resource_id = ${resource_id} or resource_id is null)`;
  if (!rules.length) return; // no rule: any member of the owning function may decide
  const ok = rules.some(
    (r: { up_to: Amount | null; approvers: string[] }) =>
      actor.person_id !== null &&
      r.approvers.includes(actor.person_id) &&
      (!r.up_to || !asked || (sameUnit(r.up_to.unit, asked.unit) && asked.quantity <= r.up_to.quantity)),
  );
  if (!ok) refuse("this function's approval rules do not let you decide this request");
}

export async function resolveTodo(sql: Sql, actor: Actor, raw: z.infer<typeof resolveInput>) {
  const input = resolveInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [todo] = await tx`select * from todos where id = ${input.id} and workspace_id = ${ws} for update`;
    if (!todo) refuse(`unknown TODO ${input.id}`);
    if (todo.to_function !== actor.function_id) refuse(`${input.id} is addressed to another function`);
    if (!["pending", "held"].includes(todo.state_means)) refuse(`${input.id} is not open`);

    const outcomeValue = { enum: ENUM.todoOutcome, value: input.outcome };
    const outcome = await enumRow(tx, ws, outcomeValue);
    if (!outcome.means || outcome.means === "pending" || outcome.means === "held") refuse(`"${input.outcome}" is not a final outcome`);
    const means = outcome.means as Means;
    const payload = todo.payload as Record<string, any>;
    const isResource = todo.type === "resource_consumption_approval" || todo.type === "resource_budget_crud";
    const resource_id: string | undefined = isResource
      ? (payload.resource ?? payload.budget?.resource ?? (await tx`select resource_id from budgets where id = ${payload.target ?? null}`)[0]?.resource_id)
      : undefined;
    if (isResource && means === "positive") await mayApprove(tx, actor, todo.to_function, resource_id!, payload.amount ?? payload.budget?.limit);
    await checkEnums(tx, ws, [input.access]);

    const [resolved] = await tx`
      select value from enum_values where workspace_id = ${ws} and key = ${ENUM.todoState} and terminal and means is null order by value limit 1`;
    if (!resolved) refuse(`the "${ENUM.todoState}" enum needs a terminal value with no meaning of its own, for resolved TODOs`);
    const stateValue = { enum: ENUM.todoState, value: resolved.value };

    const at = new Date();
    const resolution: Record<string, unknown> = compact({
      outcome: outcomeValue,
      by: actor.harness_id,
      person: actor.person_id,
      at: at.toISOString(),
      answer: input.answer,
      counter: input.counter,
    });
    if (todo.type === "resource_consumption_approval" && means === "positive") {
      const expires = input.expires_at ?? payload.window?.to ?? new Date(at.getTime() + 30 * 864e5).toISOString();
      const access = input.access ?? payload.access;
      resolution.grant = compact({
        token: grantToken(compact({ todo: todo.id, resource: payload.resource, harness: todo.requester, amount: payload.amount, access, exp: new Date(expires).toISOString() })),
        expires_at: new Date(expires).toISOString(),
        access,
      });
    }
    if (todo.type === "resource_budget_crud" && means === "positive") await applyBudgetOp(tx, actor, todo.id, todo.to_function, payload as any);

    await tx`update todos set state = ${stateValue}::jsonb, state_means = ${means}, resolution = ${resolution}::jsonb where id = ${todo.id}`;
    await tx`
      insert into todo_events (todo_id, at, by, person, state, outcome, note)
      values (${todo.id}, ${at}, ${actor.harness_id}, ${actor.person_id}, ${stateValue}::jsonb, ${outcomeValue}::jsonb, ${input.answer ?? null})`;
    return readTodo(tx, ws, todo.id);
  });
}

export const stateInput = z.object({
  id: z.string(),
  state: z.string().describe("A value of the todo_state enum that means pending, held or void: e.g. on_hold, open, withdrawn."),
  note: z.string().optional(),
});

/** Hold, reopen or withdraw an open TODO. Final outcomes go through resolve. */
export async function setTodoState(sql: Sql, actor: Actor, raw: z.infer<typeof stateInput>) {
  const input = stateInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [todo] = await tx`select * from todos where id = ${input.id} and workspace_id = ${ws} for update`;
    if (!todo) refuse(`unknown TODO ${input.id}`);
    if (!["pending", "held"].includes(todo.state_means)) refuse(`${input.id} is not open`);
    const value = { enum: ENUM.todoState, value: input.state };
    const row = await enumRow(tx, ws, value);
    const [current] = await tx`select next from enum_values where workspace_id = ${ws} and key = ${ENUM.todoState} and value = ${todo.state.value}`;
    if (current?.next && !current.next.includes(input.state)) refuse(`a TODO cannot go from "${todo.state.value}" to "${input.state}"`);
    const isRequester = todo.requester === actor.harness_id;
    const isResolver = todo.to_function === actor.function_id;
    if (row.means === "void") {
      if (!isRequester) refuse("only the requester can withdraw a TODO");
    } else if (row.means === "pending" || row.means === "held") {
      if (!isRequester && !isResolver) refuse("only the requester or the function asked can change this TODO");
    } else refuse(`use todo_resolve to finish a TODO; "${input.state}" is not a holding, open or withdrawn state`);
    await tx`update todos set state = ${value}::jsonb, state_means = ${row.means} where id = ${todo.id}`;
    await tx`insert into todo_events (todo_id, by, person, state, note) values (${todo.id}, ${actor.harness_id}, ${actor.person_id}, ${value}::jsonb, ${input.note ?? null})`;
    return readTodo(tx, ws, todo.id);
  });
}

/** One TODO in the schema's shape. */
export async function readTodo(tx: Sql, workspace_id: string, id: string) {
  const [t] = await tx`select * from todos where id = ${id} and workspace_id = ${workspace_id}`;
  if (!t) refuse(`unknown TODO ${id}`);
  const [links, events, initiatives, awaits, sessions] = await Promise.all([
    tx`select rel, target_id, at, by, ended_at from todo_links where todo_id = ${id} order by id`,
    tx`select at, by, person, state, outcome, to_function, note, cause, requester from todo_events where todo_id = ${id} order by at, id`,
    tx`select artifact_id from todo_initiatives where todo_id = ${id} order by artifact_id`,
    tx`select artifact_id from todo_awaits where todo_id = ${id} order by artifact_id`,
    tx`select session_id from todo_sessions where todo_id = ${id} order by session_id`,
  ]);
  return compact({
    id: t.id,
    type: t.type as TodoType,
    raised_by: t.raised_by as string,
    to: t.to_function,
    state: t.state,
    payload: t.payload,
    created_at: iso(t.created_at),
    initiatives: some(initiatives.map((r: any) => r.artifact_id)),
    about: t.about,
    for: t.for_artifact ? compact({ artifact: t.for_artifact, section: t.for_section }) : undefined,
    links: links.map((l: any) => compact({ rel: l.rel, todo: l.target_id, at: iso(l.at), by: l.by, ended_at: iso(l.ended_at) })),
    batch: t.batch,
    awaits: awaits.map((r: any) => r.artifact_id),
    blocking: t.blocking,
    sessions: sessions.map((r: any) => r.session_id),
    resolution: t.resolution,
    rerouted_from: t.rerouted_from,
    due_at: iso(t.due_at),
    events: events.map((e: any) =>
      compact({ at: iso(e.at), by: e.by, person: e.person, state: e.state, outcome: e.outcome, to: e.to_function, note: e.note, cause: e.cause, requester: e.requester }),
    ),
  });
}

/** A TODO is visible to the harness that raised it and to the function it is addressed to. */
export async function getTodo(sql: Sql, actor: Actor, id: string) {
  const todo = await readTodo(sql, actor.workspace_id, id);
  const [row] = await sql`select requester, to_function, raised_by from todos where id = ${id}`;
  if (row.to_function !== actor.function_id && row.requester !== actor.harness_id && row.raised_by !== actor.harness_id)
    refuse(`${id} is neither yours nor addressed to your function`);
  return todo;
}

const summary = (r: any) =>
  compact({ id: r.id, type: r.type, to: r.to_function, raised_by: r.raised_by, state: r.state.value, means: r.state_means, payload: r.payload, created_at: iso(r.created_at), due_at: iso(r.due_at), blocking: r.blocking });

/** Open TODOs addressed to the actor's function. */
export async function inbox(sql: Sql, actor: Actor) {
  const rows = await sql`
    select * from todos where to_function = ${actor.function_id} and workspace_id = ${actor.workspace_id} and state_means in ('pending', 'held')
    order by created_at limit 200`;
  return rows.map(summary);
}

/** The active harness's own TODO list, under its four headings. */
export async function todoList(sql: Sql, actor: Actor, open_only = false) {
  const rows = await sql`
    select * from todos where raised_by = ${actor.harness_id} and workspace_id = ${actor.workspace_id}
      and (${!open_only} or state_means in ('pending', 'held'))
    order by created_at desc limit 500`;
  const out: Record<string, unknown[]> = Object.fromEntries(TODO_TYPES.map((t) => [t, []]));
  for (const r of rows) out[r.type]!.push(summary(r));
  return out;
}

export { recordChange };
