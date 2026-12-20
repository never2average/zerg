// The four TODO types: raise, resolve, change state, read.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Amount, type EnumValue, type Means, type Sql, ENUM, ID, checkEnums, compact, dbNow, enumRow, initialValue, isDateTime, iso, refuse, requireDecider, sameUnit, some } from "./common";
import { type BudgetFields, applyBudgetOp, approvedAmount, budgetPayload, budgetPayloadShape, budgetShape, findBudget } from "./budgets";
import { answerInSession, checkSessionRefs } from "./sessions";

const enumValue = z.object({ enum: z.string(), value: z.string() }).strict();
const amount = z.object({ quantity: z.number().positive(), unit: enumValue }).strict();
const id = z.string().regex(ID, "must be an id such as TODO-12 or ART-7");
const when = z.string().refine(isDateTime, "must be a date-time with its offset, e.g. 2027-01-31T00:00:00Z");

// The payload shapes, as the schema has them. What is stored is exported as it is,
// so anything the schema would reject is refused here, before it is stored.
const shapes = {
  context_clarification: z.object({ question: z.string().min(1), already_known: z.string().optional() }).strict(),
  approach_approval: z
    .object({ summary: z.string().min(1), plan: id.optional(), plan_version: z.number().int().min(1).optional(), affected: z.array(id).min(1).optional() })
    .strict(),
  resource_consumption_approval: z
    .object({
      resource: id,
      amount: amount.optional(),
      access: enumValue.optional(),
      purpose: z.string().min(1),
      budget: id.optional(),
      window: z.object({ from: when, to: when }).strict().optional(),
    })
    .strict(),
  resource_budget_crud: budgetPayloadShape,
};

const payloads = {
  context_clarification: shapes.context_clarification,
  approach_approval: shapes.approach_approval,
  resource_consumption_approval: shapes.resource_consumption_approval.refine((p) => p.amount || p.access, "give an amount, an access level, or both"),
  resource_budget_crud: budgetPayload,
};

// A counter-proposal has the payload's shape but need not repeat what it leaves as asked.
const counters = {
  context_clarification: shapes.context_clarification.partial(),
  approach_approval: shapes.approach_approval.partial(),
  resource_consumption_approval: shapes.resource_consumption_approval.partial(),
  resource_budget_crud: budgetPayloadShape.partial(),
};

export const TODO_TYPES = Object.keys(payloads) as (keyof typeof payloads)[];
export type TodoType = (typeof TODO_TYPES)[number];

const LINK_RELS = ["depends_on", "caused_by", "supersedes", "part_of", "escalation_of", "duplicate_of", "handover_of", "revises", "invalidated_by"] as const;
export type Rel = (typeof LINK_RELS)[number];

const about = z
  .object({
    artifact: id.optional(),
    section: z.string().min(1).optional(),
    version: z.number().int("must be a whole number, 1 or more").min(1).optional(),
    resource: id.optional(),
    topic: z.string().min(1).optional(),
    session: id.optional(),
    entry: z.number().int("must be a whole number, 1 or more").min(1).optional(),
  })
  .strict()
  .refine((a) => Object.values(a).some((v) => v !== undefined), "say what the TODO is about: an artifact, a resource, a topic or a session")
  .refine((a) => (a.section === undefined && a.version === undefined) || a.artifact !== undefined, "section and version need the artifact they belong to")
  .refine((a) => a.entry === undefined || a.session !== undefined, 'entry needs the "session" it is a line of');

export const raiseInput = z.object({
  type: z.enum(TODO_TYPES),
  to: z.string().optional().describe("Function to ask. Needed for context_clarification and approach_approval; for the two resource types it is always the function that owns the resource."),
  payload: z.record(z.string(), z.unknown()),
  initiatives: z.array(z.string()).optional(),
  about: z.array(about).optional(),
  links: z.array(z.object({ rel: z.enum(LINK_RELS), todo: z.string() })).optional(),
  awaits: z.array(z.string()).optional(),
  sessions: z.array(z.string()).optional().describe("Sessions of your own TODO list the resolver may read for context."),
  for: z.object({ artifact: z.string(), section: z.string().optional() }).optional(),
  blocking: z.boolean().optional(),
  batch: id.optional().describe("An id shared by sibling TODOs raised together, e.g. BATCH-1."),
  due_at: when.optional(),
});

async function inWorkspace(tx: Sql, table: "todos" | "artifacts" | "functions" | "resources", ids: string[], workspace_id: string, what: string) {
  if (!ids.length) return;
  const rows = await tx`select id from ${tx(table)} where workspace_id = ${workspace_id} and id in ${tx(ids)}`;
  const found = new Set(rows.map((r: { id: string }) => r.id));
  const missing = ids.filter((i) => !found.has(i));
  if (missing.length) refuse(`unknown ${what}: ${missing.join(", ")}`);
}

/** An event that leaves the state as it is unless one is given: handover, reroute, voiding, acceptance. */
export async function todoEvent(tx: Sql, actor: Actor, todo: any, e: { to_function?: string; requester?: string; cause?: string; note?: string; state?: EnumValue }) {
  await tx`
    insert into todo_events (todo_id, by, person, state, to_function, requester, cause, note)
    values (${todo.id}, ${actor.harness_id}, ${actor.person_id}, ${e.state ?? todo.state}::jsonb, ${e.to_function ?? null}, ${e.requester ?? null}, ${e.cause ?? null}, ${e.note ?? null})`;
}

/**
 * Set resolution.voided, the only record that a resolution no longer holds.
 * A state with a meaning of its own keeps it; a plain "resolved" now reads as void.
 */
export async function voidResolution(tx: Sql, actor: Actor, todo: any, cause: string | undefined, note: string | undefined) {
  const resolution = { ...todo.resolution, voided: compact({ at: (await dbNow(tx)).toISOString(), by: actor.harness_id, cause }) };
  const [state] = await tx`select means from enum_values where workspace_id = ${actor.workspace_id} and key = ${ENUM.todoState} and value = ${todo.state.value}`;
  await tx`update todos set resolution = ${resolution}::jsonb, state_means = ${state?.means ?? "void"} where id = ${todo.id}`;
  await todoEvent(tx, actor, todo, { cause, note });
}

/**
 * "supersedes: this one replaces the linked one, which is void": make the stored
 * state say so. Only the requester of the replaced TODO can replace it. The
 * caller holds the target's row lock.
 */
export async function supersede(tx: Sql, actor: Actor, by_todo: string, target: any) {
  if (target.requester !== actor.harness_id)
    refuse(`superseding ${target.id} makes it void, and only its requester can do that; ask them to withdraw it, or link caused_by instead`);
  if (target.state_means === "pending" || target.state_means === "held") {
    const [gone] = await tx`select value from enum_values where workspace_id = ${actor.workspace_id} and key = ${ENUM.todoState} and means = 'void' order by value limit 1`;
    if (!gone) refuse(`the "${ENUM.todoState}" enum needs a value that means void, for superseded TODOs`);
    const state = { enum: ENUM.todoState, value: gone.value as string };
    await tx`update todos set state = ${state}::jsonb, state_means = 'void' where id = ${target.id}`;
    await todoEvent(tx, actor, target, { state, cause: by_todo, note: `superseded by ${by_todo}` });
  } else if (target.resolution && !target.resolution.voided) {
    await voidResolution(tx, actor, target, by_todo, `superseded by ${by_todo}`);
  }
}

/**
 * What a link needs beyond both TODOs existing. One rule for a link given as a
 * TODO is raised and for one added afterwards, so neither is a way round the other.
 * `from` is the TODO the link starts at; it may not be stored yet.
 */
export async function checkLink(tx: Sql, actor: Actor, from: { id?: string; to_function: string }, rel: Rel, target: { id: string; to_function: string }) {
  const name = from.id ?? "the new TODO";
  // these two only exist as the record of an action, and that action writes them
  if (rel === "escalation_of") refuse("use todo_escalate: an escalation is a new TODO raised to your function's escalates_to");
  if (rel === "invalidated_by") refuse("use todo_void with the invalidating TODO as cause: it voids the resolution and records the invalidated_by link together");
  if (rel === "part_of") {
    // part_of makes the parent wait, and only the function resolving the parent can say it needs a sub-request
    if (target.to_function !== actor.function_id)
      refuse(`${target.id} is not addressed to your function; only the function resolving it can raise sub-requests that it waits on`);
    await requireDecider(tx, actor, `raise sub-requests that ${target.id} waits on`);
  }
  // "revises: ... the linked one stays valid until this resolves positively". A decision is taken back only by
  // the function that made it, so the positive resolution that ends it has to be that function's to give.
  if (rel === "revises" && target.to_function !== from.to_function)
    refuse(
      `${target.id} was decided by ${target.to_function}, and only that function can take its decision back: ` +
        `${name} can revise it only if it is addressed to ${target.to_function} too. Link caused_by instead if it only follows from it`,
    );
}

/**
 * `version` in about says which version of a section, or of the whole artifact,
 * the TODO stands against. Once resolved it is the version resolved against,
 * which is what a later stale check compares with.
 */
async function stampVersions(tx: Sql, workspace_id: string, about: Record<string, any>[]): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  for (const a of about) {
    if (typeof a.artifact !== "string") {
      out.push(a);
      continue;
    }
    const [now] = a.section
      ? await tx`select s.version from artifact_sections s join artifacts x on x.id = s.artifact_id where x.workspace_id = ${workspace_id} and s.artifact_id = ${a.artifact} and s.key = ${a.section}`
      : await tx`select version from artifacts where workspace_id = ${workspace_id} and id = ${a.artifact}`;
    out.push(now ? { ...a, version: now.version } : a);
  }
  return out;
}

/** The fields of a stored budget a budget TODO's payload carries: the schema's Budget without what the platform assigns. */
const carried = (b: Record<string, any>) => {
  const { id: _id, created_by: _by, ...whole } = budgetShape(b);
  return whole;
};

/** `affected` names resources, budgets or functions: each has to be one, in this workspace. */
async function checkAffected(tx: Sql, ws: string, ids: string[]) {
  const tables = { FN: "functions", RES: "resources", BUD: "budgets" } as const;
  for (const i of ids) {
    const table = tables[i.split("-")[0] as keyof typeof tables];
    if (!table) refuse(`affected names resources, budgets or functions, and ${i} is none of these`);
    if (!(await tx`select 1 from ${tx(table!)} where id = ${i} and workspace_id = ${ws}`).length) refuse(`unknown ${table!.slice(0, -1)} ${i} in affected`);
  }
}

export async function raiseTodo(sql: Sql, actor: Actor, raw: z.infer<typeof raiseInput>) {
  const input = raiseInput.parse(raw);
  const parsed = payloads[input.type].safeParse(input.payload);
  if (!parsed.success) refuse(`payload does not fit ${input.type}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const payload = parsed.data as Record<string, any>;

  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    let to = input.to;
    // for a budget update: the fields the requester asked to change, which is all an approval applies
    let requested: BudgetFields | null = null;

    if (input.type === "resource_consumption_approval") {
      // a shared lock: the resource cannot move to another function between this read and the insert below,
      // so the request is always stored addressed to the function that owns the resource at that moment
      const [res] = await tx`select function_id, access_levels from resources where id = ${payload.resource} and workspace_id = ${ws} for share`;
      if (!res) refuse(`unknown resource ${payload.resource}`);
      to = res.function_id;
      await checkEnums(tx, ws, [payload.amount?.unit, payload.access]);
      if (payload.access && res.access_levels && !(res.access_levels as EnumValue[]).some((l) => sameUnit(l, payload.access)))
        refuse(`${payload.resource} does not offer the access level "${payload.access.value}"`);
      if (payload.window) {
        payload.window = { from: new Date(payload.window.from).toISOString(), to: new Date(payload.window.to).toISOString() };
        if (payload.window.to <= payload.window.from) refuse("window.to must be later than window.from");
      }
      if (payload.budget) {
        const b = await findBudget(tx, ws, payload.budget);
        if (!b) refuse(`unknown budget ${payload.budget}`);
        if (b!.resource_id !== payload.resource) refuse(`${payload.budget} is a budget on ${b!.resource_id}, not on ${payload.resource}`);
      }
    } else if (input.type === "resource_budget_crud") {
      const given: BudgetFields = payload.budget ?? {};
      let resource_id = given.resource;
      if (given.members) given.members = [...new Set(given.members)].sort();
      if (payload.op === "create") payload.budget = given;
      else {
        // looked up in this workspace only: a budget id from another workspace is an unknown budget
        const cur = await findBudget(tx, ws, payload.target);
        if (!cur) return refuse(`unknown budget ${payload.target}`);
        // the request is about the target's own resource, whatever the payload names
        if (given.resource && given.resource !== cur.resource_id)
          refuse(`${payload.target} is a budget on ${cur.resource_id} and stays on it; leave budget.resource out, or ask for a new budget on ${given.resource}`);
        if (cur.expires_at && new Date(cur.expires_at) <= (await dbNow(tx)))
          refuse(`${cur.id} ended on ${iso(cur.expires_at)}; a budget that has ended is not changed. Ask for a new one (op: create)`);
        resource_id = cur.resource_id;
        const { resource: _resource, ...fields } = given;
        if (payload.op === "delete") {
          if (Object.keys(fields).length) refuse("a delete names only the target; leave budget out");
        } else {
          if (!Object.keys(fields).length) refuse("say what to change: give the fields of budget that should be different");
          if (fields.starts_at) refuse("starts_at is the point a budget's periods are counted from and cannot be changed; ask for a new budget instead");
          requested = fields;
        }
        // The payload is the schema's Budget, which is a whole budget: what is not being changed is shown
        // as it stands now. Only `requested` is applied on approval, and the payload is then brought up
        // to date, so an older request never writes back values that have since been changed.
        payload.budget = { ...carried(cur), ...fields };
      }
      const [res] = resource_id ? await tx`select function_id from resources where id = ${resource_id} and workspace_id = ${ws} for share` : [];
      if (!res) refuse(`unknown resource ${resource_id}`);
      to = res.function_id;
      const b = payload.budget as BudgetFields;
      for (const f of ["starts_at", "expires_at"] as const) if (b[f]) b[f] = new Date(b[f]!).toISOString();
      if (b.members) {
        const people = await tx`select id from people where workspace_id = ${ws} and id in ${tx(b.members)}`;
        if (people.length !== b.members.length) refuse("budget members must be people in this workspace");
      }
      await checkEnums(tx, ws, [b.limit?.unit, b.per_action_limit?.unit, b.period, b.access]);
    } else if (!to) refuse(`say which function to ask ("to") for a ${input.type}`);

    await inWorkspace(tx, "functions", [to!], ws, "function");
    const about = input.about ?? [];
    await inWorkspace(tx, "artifacts", [...new Set(about.flatMap((a) => (a.artifact ? [a.artifact] : [])))], ws, "artifact in about");
    await inWorkspace(tx, "resources", [...new Set(about.flatMap((a) => (a.resource ? [a.resource] : [])))], ws, "resource in about");

    if (input.type === "approach_approval") {
      if (!payload.affected?.length) payload.affected = [to];
      else await checkAffected(tx, ws, payload.affected);
      if (payload.plan) {
        const [plan] = await tx`select version from artifacts where id = ${payload.plan} and workspace_id = ${ws}`;
        if (!plan) return refuse(`unknown artifact ${payload.plan}: plan names the artifact that holds the plan`);
        // "plan_version: any later version makes the approval stale. Omit when the approval is pinned per
        // section through about." Left out with nothing in about to pin it, it is the version as raised:
        // otherwise the approval would name no version and could never be found stale.
        const pinned = about.some((a) => a.artifact === payload.plan);
        if (payload.plan_version === undefined) {
          if (!pinned) payload.plan_version = plan.version;
        } else if (payload.plan_version > plan.version) refuse(`${payload.plan} is at version ${plan.version}; it has no version ${payload.plan_version} to approve`);
      } else if (payload.plan_version !== undefined) refuse("plan_version needs the plan it is a version of");
    }

    // every link is checked by the rule todo_link applies; targets are locked in id order so two calls
    // that touch the same TODOs take them the same way round
    const links = input.links ?? [];
    await inWorkspace(tx, "todos", links.map((l) => l.todo), ws, "linked TODO");
    const targets: Record<string, any> = {};
    for (const t of [...new Set(links.map((l) => l.todo))].sort()) targets[t] = (await tx`select * from todos where id = ${t} and workspace_id = ${ws} for update`)[0];
    for (const l of links) await checkLink(tx, actor, { to_function: to! }, l.rel, targets[l.todo]);

    // "Sessions the resolver may read for context": naming one here lets the function asked read it, so
    // a harness can offer only sessions of its own TODO list, the same as with about.
    const sessions = [...new Set(input.sessions ?? [])];
    if (sessions.length) {
      const own = await tx`select id from sessions where workspace_id = ${ws} and harness_id = ${actor.harness_id} and id in ${tx(sessions)}`;
      const mine = new Set(own.map((r: { id: string }) => r.id));
      const not = sessions.filter((s) => !mine.has(s));
      if (not.length) refuse(`${not.join(", ")}: not in this harness's TODO list. A TODO can offer the resolver only sessions of the list it is raised under`);
    }
    await checkSessionRefs(tx, actor, about);
    const initiatives = [...new Set([...(input.initiatives ?? []), ...(input.awaits ?? [])])];
    if (initiatives.length) {
      const rows = await tx`select id from artifacts where workspace_id = ${ws} and is_initiative and id in ${tx(initiatives)}`;
      if (rows.length !== initiatives.length) refuse("initiatives and awaits must name artifacts that are initiatives");
    }
    if (input.for) await inWorkspace(tx, "artifacts", [input.for.artifact], ws, "artifact");

    const state = await initialValue(tx, ws, ENUM.todoState);
    const stateValue = { enum: ENUM.todoState, value: state.value };
    const [todo] = await tx`
      insert into todos (workspace_id, raised_by, requester, type, to_function, state, state_means, payload, requested, about, for_artifact, for_section, blocking, batch, due_at)
      values (${ws}, ${actor.harness_id}, ${actor.harness_id}, ${input.type}, ${to!}, ${stateValue}::jsonb, ${state.means ?? "pending"},
              ${payload}::jsonb, ${requested}::jsonb, ${about}::jsonb, ${input.for?.artifact ?? null}, ${input.for?.section ?? null},
              ${input.blocking ?? null}, ${input.batch ?? null}, ${input.due_at ? new Date(input.due_at) : null})
      returning id`;
    await tx`insert into todo_events (todo_id, by, person, state) values (${todo.id}, ${actor.harness_id}, ${actor.person_id}, ${stateValue}::jsonb)`;
    for (const l of links) {
      await tx`insert into todo_links (todo_id, rel, target_id, by) values (${todo.id}, ${l.rel}, ${l.todo}, ${actor.harness_id})`;
      if (l.rel === "supersedes") await supersede(tx, actor, todo.id, targets[l.todo]);
    }
    for (const a of input.initiatives ?? []) await tx`insert into todo_initiatives (todo_id, artifact_id) values (${todo.id}, ${a}) on conflict do nothing`;
    for (const a of input.awaits ?? []) await tx`insert into todo_awaits (todo_id, artifact_id) values (${todo.id}, ${a}) on conflict do nothing`;
    for (const s of sessions) await tx`insert into todo_sessions (todo_id, session_id) values (${todo.id}, ${s}) on conflict do nothing`;
    return readTodo(tx, ws, todo.id);
  });
}

export const resolveInput = z.object({
  id: z.string(),
  outcome: z.string().describe("A value of the todo_outcome enum, e.g. approved, answered, declined."),
  answer: z.string().optional(),
  counter: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("A counter-proposal in the same shape as the payload; only what differs need be given. With a positive outcome on a consumption request it is what is approved: the amount, access and window in it replace those asked for."),
  access: z.object({ enum: z.string(), value: z.string() }).optional().describe("Access level granted, if lower than asked."),
  expires_at: when.optional().describe("When the grant ends. Defaults to the requested window's end, else 30 days."),
});

function grantToken(claims: Record<string, unknown>): string {
  const secret = process.env.ZERG_GRANT_SECRET;
  if (!secret) throw new Error("ZERG_GRANT_SECRET is not set");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = new Bun.CryptoHasher("sha256", secret).update(body).digest("base64url");
  return `zg_${body}.${sig}`;
}

/**
 * For an owning system: check a grant's signature and expiry and read what it
 * allows. That alone does not say the grant still holds: the function that gave
 * it can take the decision back (todo_void, a revising or superseding TODO), and
 * a signed token cannot know. Ask the platform with the grant_check tool
 * (checkGrant) before honouring one.
 */
export function verifyGrant(token: string): Record<string, unknown> | null {
  const secret = process.env.ZERG_GRANT_SECRET;
  const m = /^zg_([^.]+)\.(.+)$/.exec(token);
  if (!secret || !m) return null;
  const sig = new Bun.CryptoHasher("sha256", secret).update(m[1]!).digest("base64url");
  if (sig.length !== m[2]!.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(m[2]!))) return null;
  const claims = JSON.parse(Buffer.from(m[1]!, "base64url").toString());
  return typeof claims.exp === "string" && new Date(claims.exp) > new Date() ? claims : null;
}

export const grantCheckInput = z.object({ token: z.string().min(1).describe("The grant token from an approved resource_consumption_approval (resolution.grant.token).") });

/**
 * Does this grant hold right now? Checked against stored state, which is the
 * only place a decision that was taken back shows: resolution.voided is "the
 * only source of truth for whether a resolution still holds".
 */
export async function checkGrant(sql: Sql, actor: Actor, raw: z.infer<typeof grantCheckInput>) {
  const { token } = grantCheckInput.parse(raw);
  const no = (reason: string, more: Record<string, unknown> = {}) => ({ holds: false, reason, ...more });
  const claims = verifyGrant(token);
  if (!claims) return no("not a grant signed by this platform, or past its expiry");
  const [t] = await sql`
    select t.id, t.state_means, t.resolution, t.to_function, r.function_id as owner
    from todos t join resources r on r.id = t.payload->>'resource'
    where t.id = ${String(claims.todo)} and t.workspace_id = ${actor.workspace_id} and t.type = 'resource_consumption_approval'`;
  if (!t) return no("no approval in this workspace stands behind this grant");
  if (t.resolution?.grant?.token !== token) return no(`${t.id} does not carry this grant`);
  if (t.resolution.voided) return no(`the approval ${t.id} was taken back`, { voided: t.resolution.voided });
  if (t.state_means !== "positive") return no(`${t.id} is not an approval that holds`);
  if (t.owner !== t.to_function) return no(`the resource now belongs to ${t.owner}, which did not give this approval`);
  return { holds: true, ...claims };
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
    // This TODO and the decisions it revises are all locked, in id order: the order todo_link takes
    // two TODOs in, so a link being added between the same TODOs cannot deadlock with this.
    const liveRevised = () => tx`
      select l.target_id from todo_links l join todos t on t.id = l.target_id
      where l.todo_id = ${input.id} and l.rel = 'revises' and (l.ended_at is null or l.ended_at > now()) and t.workspace_id = ${ws}`;
    const locked: Record<string, any> = {};
    const lock = async (ids: string[]) => {
      for (const i of [...new Set(ids)].sort()) if (!(i in locked)) locked[i] = (await tx`select * from todos where id = ${i} and workspace_id = ${ws} for update`)[0];
    };
    await lock([input.id, ...(await liveRevised()).map((r: { target_id: string }) => r.target_id)]);
    const todo = locked[input.id];
    if (!todo) refuse(`unknown TODO ${input.id}`);
    if (todo.to_function !== actor.function_id) refuse(`${input.id} is addressed to another function`);
    await requireDecider(tx, actor, "decide requests");
    if (!["pending", "held"].includes(todo.state_means)) refuse(`${input.id} is not open`);

    const outcomeValue = { enum: ENUM.todoOutcome, value: input.outcome };
    const outcome = await enumRow(tx, ws, outcomeValue);
    if (!outcome.means || outcome.means === "pending" || outcome.means === "held") refuse(`"${input.outcome}" is not a final outcome`);
    const means = outcome.means as Means;
    const payload = todo.payload as Record<string, any>;
    const positive = means === "positive";

    let counter: Record<string, any> | undefined;
    if (input.counter) {
      const parsed = counters[todo.type as TodoType].safeParse(input.counter);
      if (!parsed.success) refuse(`counter does not fit ${todo.type}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      counter = parsed.data as Record<string, any>;
      await checkEnums(tx, ws, [counter.amount?.unit, counter.access, counter.budget?.limit?.unit, counter.budget?.per_action_limit?.unit, counter.budget?.period, counter.budget?.access]);
      if (counter.window) counter.window = compact({ from: counter.window.from && new Date(counter.window.from).toISOString(), to: counter.window.to && new Date(counter.window.to).toISOString() });
    }

    // A resource request is decided by the function that owns the resource. The row is read under a
    // lock that resource_transfer has to wait for, so the owner cannot change while this decides.
    let resource: { function_id: string; access_levels: EnumValue[] | null } | undefined;
    if (todo.type === "resource_consumption_approval" || todo.type === "resource_budget_crud") {
      const resource_id: string | undefined = payload.resource ?? payload.budget?.resource ?? (payload.target ? (await findBudget(tx, ws, payload.target))?.resource_id : undefined);
      [resource] = await tx`select function_id, access_levels from resources where id = ${resource_id ?? null} and workspace_id = ${ws} for share`;
      if (positive) {
        if (!resource) return refuse(`the resource ${input.id} is about no longer exists`);
        if (resource.function_id !== todo.to_function)
          refuse(`the resource now belongs to ${resource.function_id}, so ${todo.to_function} can no longer approve this; decline it and have it raised again`);
        if (todo.type === "resource_budget_crud" && counter)
          refuse("a counter is a different budget from the one asked for, so the request cannot be approved with one: decline it with the counter, and have the countered budget raised as a new request");
        if (todo.type === "resource_consumption_approval" && counter) {
          // an approval with a counter approves the counter: it is checked as the request itself would be
          if (counter.resource && counter.resource !== payload.resource) refuse("a counter cannot move the request to another resource");
          if (counter.amount && payload.amount && !sameUnit(counter.amount.unit, payload.amount.unit)) refuse(`the request is in ${payload.amount.unit.value}; counter in the same unit`);
        }
        // the rule's cap is checked against what is actually being approved
        await mayApprove(tx, actor, todo.to_function, resource_id!, todo.type === "resource_consumption_approval" ? approvedAmount(payload, counter) : payload.budget?.limit);
      }
    }
    await checkEnums(tx, ws, [input.access]);

    const [resolved] = await tx`
      select value from enum_values where workspace_id = ${ws} and key = ${ENUM.todoState} and terminal and means is null order by value limit 1`;
    if (!resolved) refuse(`the "${ENUM.todoState}" enum needs a terminal value with no meaning of its own, for resolved TODOs`);
    const stateValue = { enum: ENUM.todoState, value: resolved.value };

    // read after the locks: the times written below then follow the order in which TODOs were decided
    const at = await dbNow(tx);
    const resolution: Record<string, unknown> = compact({
      outcome: outcomeValue,
      by: actor.harness_id,
      person: actor.person_id,
      at: at.toISOString(),
      answer: input.answer,
      counter,
    });
    if (todo.type === "resource_consumption_approval" && positive) {
      const expires = new Date(input.expires_at ?? counter?.window?.to ?? payload.window?.to ?? at.getTime() + 30 * 864e5);
      if (expires <= at) refuse(`the grant would end on ${expires.toISOString()}, which has passed; give a later expires_at`);
      const access: EnumValue | undefined = input.access ?? counter?.access ?? payload.access;
      if (access && resource!.access_levels && !resource!.access_levels.some((l) => sameUnit(l, access))) refuse(`${payload.resource} does not offer the access level "${access.value}"`);
      resolution.grant = compact({
        // signed for the amount approved, which is the amount draw allows
        token: grantToken(compact({ todo: todo.id, resource: payload.resource, harness: todo.requester, amount: approvedAmount(payload, counter), access, exp: expires.toISOString() })),
        expires_at: expires.toISOString(),
        access,
      });
    }
    let stored = payload;
    if (todo.type === "resource_budget_crud" && positive) {
      const { id: _id, created_by: _by, ...now } = (await applyBudgetOp(tx, actor, todo.id, todo.to_function, payload as any, todo.requested)) as Record<string, any>;
      // the payload now shows the budget as this approval left it, not as it stood when the request was raised
      if (payload.op !== "create") stored = { ...payload, budget: now };
    }
    // a TODO that points into a session is answered there too, as a line by the resolver
    const entry = await answerInSession(tx, actor, todo, input.outcome, input.answer, at);
    if (entry !== undefined) resolution.entry = entry;

    const about = await stampVersions(tx, ws, Array.isArray(todo.about) ? todo.about : []);
    await tx`update todos set state = ${stateValue}::jsonb, state_means = ${means}, resolution = ${resolution}::jsonb, about = ${about}::jsonb, payload = ${stored}::jsonb where id = ${todo.id}`;
    await tx`
      insert into todo_events (todo_id, at, by, person, state, outcome, note)
      values (${todo.id}, ${at}, ${actor.harness_id}, ${actor.person_id}, ${stateValue}::jsonb, ${outcomeValue}::jsonb, ${input.answer ?? null})`;

    // "revises: ... the linked one stays valid until this resolves positively". A revises link is only
    // accepted between TODOs addressed to one function, so every decision revised is this function's own.
    if (positive) {
      const ids = (await liveRevised()).map((r: { target_id: string }) => r.target_id);
      await lock(ids);
      for (const i of ids.sort()) {
        const r = locked[i];
        if (r && r.to_function === actor.function_id && r.resolution && !r.resolution.voided) await voidResolution(tx, actor, r, todo.id, `revised by ${todo.id}`);
      }
    }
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
      // holding or reopening someone else's request is done in the name of the function asked
      if (!isRequester) await requireDecider(tx, actor, "hold or reopen requests");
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
  // One after the other, not Promise.all: this runs inside transactions, and on Bun 1.3 queries sent
  // side by side on a transaction's connection can stall for good while the pool is busy.
  const links = await tx`select rel, target_id, at, by, ended_at from todo_links where todo_id = ${id} order by id`;
  const events = await tx`select at, by, person, state, outcome, to_function, note, cause, requester from todo_events where todo_id = ${id} order by at, id`;
  const initiatives = await tx`select artifact_id from todo_initiatives where todo_id = ${id} order by artifact_id`;
  const awaits = await tx`select artifact_id from todo_awaits where todo_id = ${id} order by artifact_id`;
  const sessions = await tx`select session_id from todo_sessions where todo_id = ${id} order by session_id`;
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
