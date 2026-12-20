// The TODO graph after raising: links, handover, reroute, escalation, voiding and acceptance,
// and the questions answered from it: who waits on what, cycles, stale approvals, over-limit periods.
// The derived answers are computed from stored rows on every call; nothing here is cached or stored.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Amount, type EnumValue, type Means, type Sql, ENUM, ID, checkEnums, compact, dbNow, initialValue, isDateTime, iso, refuse, requireDecider, sameUnit } from "./common";
import { periodWindow } from "./budgets";
import { checkLink, readTodo, supersede, todoEvent, voidResolution } from "./todos";
import type { Tool } from "./tools";

const LINK_RELS = ["depends_on", "caused_by", "supersedes", "part_of", "escalation_of", "duplicate_of", "handover_of", "revises", "invalidated_by"] as const;
type Rel = (typeof LINK_RELS)[number];

const isOpen = (means: string) => means === "pending" || means === "held";

async function lockTodo(tx: Sql, ws: string, id: string) {
  const [t] = await tx`select * from todos where id = ${id} and workspace_id = ${ws} for update`;
  if (!t) refuse(`unknown TODO ${id}`);
  return t;
}

// ───────────────────────── links ────────────────────────────────────────────

export const linkInput = z.object({
  todo: z.string().describe("The TODO the link starts from. Read it as: this TODO <rel> the target."),
  rel: z.enum(LINK_RELS),
  target: z.string(),
});

export async function linkTodo(sql: Sql, actor: Actor, raw: z.infer<typeof linkInput>) {
  const input = linkInput.parse(raw);
  if (input.todo === input.target) refuse("a TODO cannot be linked to itself");
  if (input.rel === "escalation_of") refuse("use todo_escalate: an escalation is a new TODO raised to your function's escalates_to");
  if (input.rel === "invalidated_by") refuse("use todo_void with the invalidating TODO as cause: it voids the resolution and records the invalidated_by link together");
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    // lock in id order so two links made in opposite directions cannot deadlock
    const locked: Record<string, any> = {};
    for (const id of [input.todo, input.target].sort()) locked[id] = await lockTodo(tx, ws, id);
    const from = locked[input.todo];
    const target = locked[input.target];

    const isRequester = from.requester === actor.harness_id;
    const isAsked = from.to_function === actor.function_id;
    if (!isRequester && !isAsked) refuse(`${from.id} is neither your request nor addressed to your function, so its links are not yours to add`);
    // linking a request that is not yours is done in the name of the function asked
    if (!isRequester) await requireDecider(tx, actor, `add links to ${from.id}`);
    if ((input.rel === "supersedes" || input.rel === "handover_of") && !isRequester) refuse(`only the requester of ${from.id} can say what it replaces or continues`);
    await checkLink(tx, actor, from, input.rel, target);

    const [dup] = await tx`
      select 1 from todo_links where todo_id = ${from.id} and rel = ${input.rel} and target_id = ${target.id} and (ended_at is null or ended_at > now())`;
    if (dup) refuse(`${from.id} already ${input.rel} ${target.id}`);

    await tx`insert into todo_links (todo_id, rel, target_id, by) values (${from.id}, ${input.rel}, ${target.id}, ${actor.harness_id})`;
    await recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity: from.id, field: "links", from: null, to: { rel: input.rel, todo: target.id } });

    if (input.rel === "supersedes") await supersede(tx, actor, from.id, target);
    return readTodo(tx, ws, from.id);
  });
}

export const unlinkInput = z.object({ todo: z.string(), rel: z.enum(LINK_RELS), target: z.string() });

/** End a link. The row stays as history with ended_at set; it no longer makes anybody wait. */
export async function unlinkTodo(sql: Sql, actor: Actor, raw: z.infer<typeof unlinkInput>) {
  const input = unlinkInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const from = await lockTodo(tx, ws, input.todo);
    const live = await tx`
      select id, by from todo_links where todo_id = ${from.id} and rel = ${input.rel} and target_id = ${input.target} and (ended_at is null or ended_at > now())`;
    if (!live.length) refuse(`${from.id} has no live ${input.rel} link to ${input.target}`);
    const own = from.requester === actor.harness_id || live.some((l: any) => l.by === actor.harness_id);
    if (!own && from.to_function !== actor.function_id) refuse(`${from.id} is neither your request nor addressed to your function, so its links are not yours to end`);
    if (!own) await requireDecider(tx, actor, `end links of ${from.id}`);
    const [{ ended_at }] = await tx`update todo_links set ended_at = now() where id in ${tx(live.map((l: any) => l.id))} returning ended_at`;
    await recordChange(tx, {
      workspace_id: ws,
      by: actor.harness_id,
      entity: from.id,
      field: "links",
      from: { rel: input.rel, todo: input.target },
      to: { rel: input.rel, todo: input.target, ended_at: iso(ended_at) },
    });
    return readTodo(tx, ws, from.id);
  });
}

// ───────────────────────── handover, reroute, escalation ────────────────────

export const handoverInput = z.object({ id: z.string(), to: z.string().describe("Harness that owns the request from now on."), note: z.string().optional() });

/** The same TODO continues under a new requester, recorded as an event. */
export async function handoverTodo(sql: Sql, actor: Actor, raw: z.infer<typeof handoverInput>) {
  const input = handoverInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const todo = await lockTodo(tx, ws, input.id);
    if (todo.requester !== actor.harness_id) refuse(`only the current requester of ${todo.id} can hand it over`);
    if (!isOpen(todo.state_means)) refuse(`${todo.id} is not open; a finished request is not handed over. Raise a new TODO with a handover_of link if the work continues`);
    if (input.to === todo.requester) refuse(`${input.to} is already the requester of ${todo.id}`);
    const [h] = await tx`select revoked_at from harnesses where id = ${input.to} and workspace_id = ${ws}`;
    if (!h) refuse(`unknown harness ${input.to}`);
    if (h.revoked_at && new Date(h.revoked_at) <= new Date()) refuse(`${input.to} is revoked and cannot own a request`);
    await tx`update todos set requester = ${input.to} where id = ${todo.id}`;
    await todoEvent(tx, actor, todo, { requester: input.to, note: input.note });
    return readTodo(tx, ws, todo.id);
  });
}

export const rerouteInput = z.object({ id: z.string(), to: z.string().describe("Function that really owns the answer."), note: z.string().optional() });

/** The function asked passes a TODO on to the function that owns it. Also an ownership correction. */
export async function rerouteTodo(sql: Sql, actor: Actor, raw: z.infer<typeof rerouteInput>) {
  const input = rerouteInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const todo = await lockTodo(tx, ws, input.id);
    if (todo.to_function !== actor.function_id) refuse(`${todo.id} is addressed to another function; only the function asked can reroute it`);
    await requireDecider(tx, actor, "reroute requests");
    if (!isOpen(todo.state_means)) refuse(`${todo.id} is not open`);
    // the addressee of a resource request is not a matter of opinion: it follows the resource
    if (todo.type === "resource_consumption_approval" || todo.type === "resource_budget_crud")
      refuse("a resource request always goes to the function that owns the resource; if the resource has moved, decline this one and have it raised again");
    if (input.to === todo.to_function) refuse(`${todo.id} is already addressed to ${input.to}`);
    if (!(await tx`select 1 from functions where id = ${input.to} and workspace_id = ${ws}`).length) refuse(`unknown function ${input.to}`);
    // a revises link holds only between TODOs addressed to one function: the function whose decision it is
    const [revising] = await tx`
      select todo_id, target_id from todo_links
      where rel = 'revises' and (todo_id = ${todo.id} or target_id = ${todo.id}) and (ended_at is null or ended_at > now()) limit 1`;
    if (revising)
      refuse(`${revising.todo_id} revises ${revising.target_id}, a decision only ${todo.to_function} can take back; end that link (todo_unlink) before rerouting ${todo.id}`);
    await tx`update todos set to_function = ${input.to}, rerouted_from = ${todo.to_function} where id = ${todo.id}`;
    await todoEvent(tx, actor, todo, { to_function: input.to, note: input.note });
    return readTodo(tx, ws, todo.id);
  });
}

export const escalateInput = z.object({
  id: z.string().describe("The TODO that is stuck."),
  question: z.string().min(1).describe("What the deadlock-breaker is asked to settle."),
  already_known: z.string().optional(),
  due_at: z.string().refine(isDateTime, "must be a date-time with its offset, e.g. 2027-01-31T00:00:00Z").optional(),
});

/** Ask the deadlock-breaker of your function to settle a TODO: a new TODO that is an escalation_of it. */
export async function escalateTodo(sql: Sql, actor: Actor, raw: z.infer<typeof escalateInput>) {
  const input = escalateInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const todo = await lockTodo(tx, ws, input.id);
    if (todo.requester !== actor.harness_id && todo.to_function !== actor.function_id) refuse(`${todo.id} is neither your request nor addressed to your function, so it is not yours to escalate`);
    if (todo.requester !== actor.harness_id) await requireDecider(tx, actor, `escalate ${todo.id}`);
    if (todo.state_means === "positive" || todo.state_means === "void") refuse(`${todo.id} is settled or void; there is nothing to escalate`);
    const [f] = await tx`select escalates_to from functions where id = ${actor.function_id}`;
    if (!f?.escalates_to) refuse(`your function ${actor.function_id} has no escalates_to, so there is nobody to break this deadlock; settle it with ${todo.to_function} directly`);
    // escalates_to names a person, and a TODO is addressed to a function: the one whose harness
    // that person has active, else the first function they are a current member of
    const [breaker] = await tx`
      select coalesce(
        (select h.function_id from people p join harnesses h on h.id = p.active_harness where p.id = ${f.escalates_to}),
        (select m.function_id from function_members m where m.person_id = ${f.escalates_to} and (m.member_until is null or m.member_until > now()) order by m.function_id limit 1)
      ) as function_id`;
    if (!breaker?.function_id) refuse(`${f.escalates_to}, who breaks deadlocks for your function, belongs to no function that could be asked`);
    const [open] = await tx`
      select l.todo_id from todo_links l join todos e on e.id = l.todo_id
      where l.target_id = ${todo.id} and l.rel = 'escalation_of' and (l.ended_at is null or l.ended_at > now()) and e.state_means in ('pending', 'held') limit 1`;
    if (open) refuse(`${todo.id} is already escalated as ${open.todo_id}; wait for that one`);

    const state = await initialValue(tx, ws, ENUM.todoState);
    const stateValue = { enum: ENUM.todoState, value: state.value };
    const payload = compact({ question: input.question, already_known: input.already_known });
    const [esc] = await tx`
      insert into todos (workspace_id, raised_by, requester, type, to_function, state, state_means, payload, due_at)
      values (${ws}, ${actor.harness_id}, ${actor.harness_id}, 'context_clarification', ${breaker.function_id}, ${stateValue}::jsonb, ${state.means ?? "pending"}, ${payload}::jsonb, ${input.due_at ? new Date(input.due_at) : null})
      returning id`;
    await tx`insert into todo_events (todo_id, by, person, state, cause) values (${esc.id}, ${actor.harness_id}, ${actor.person_id}, ${stateValue}::jsonb, ${todo.id})`;
    await tx`insert into todo_links (todo_id, rel, target_id, by) values (${esc.id}, 'escalation_of', ${todo.id}, ${actor.harness_id})`;
    return readTodo(tx, ws, esc.id);
  });
}

// ───────────────────────── void, accept ─────────────────────────────────────

export const voidInput = z.object({
  id: z.string(),
  cause: z.string().regex(ID, "cause must be the id of a TODO, artifact, change or account").optional().describe("TODO, artifact, change or account that made the resolution stop holding."),
  note: z.string().optional(),
});

/** The deciding function takes its decision back. Draws under a voided approval are refused from here on. */
export async function voidTodo(sql: Sql, actor: Actor, raw: z.infer<typeof voidInput>) {
  const input = voidInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const todo = await lockTodo(tx, ws, input.id);
    if (todo.to_function !== actor.function_id) refuse(`${todo.id} was decided by another function; only the function that decided it can void the decision`);
    await requireDecider(tx, actor, "take back decisions");
    if (!todo.resolution) refuse(`${todo.id} has no resolution to void; the requester can withdraw an open TODO with todo_set_state`);
    if (todo.resolution.voided) refuse(`the resolution of ${todo.id} is already voided`);
    if (input.cause?.startsWith("TODO-")) {
      if (input.cause === todo.id) refuse("a TODO cannot be the cause of voiding itself");
      if (!(await tx`select 1 from todos where id = ${input.cause} and workspace_id = ${ws}`).length) refuse(`unknown TODO ${input.cause}`);
      // record why in the graph too, unless a link from the cause already says it
      const [said] = await tx`
        select 1 from todo_links where (ended_at is null or ended_at > now())
          and ((todo_id = ${input.cause} and target_id = ${todo.id} and rel in ('supersedes', 'revises')) or (todo_id = ${todo.id} and target_id = ${input.cause} and rel = 'invalidated_by'))`;
      if (!said) await tx`insert into todo_links (todo_id, rel, target_id, by) values (${todo.id}, 'invalidated_by', ${input.cause}, ${actor.harness_id})`;
    }
    await voidResolution(tx, actor, todo, input.cause, input.note);
    return readTodo(tx, ws, todo.id);
  });
}

export const acceptInput = z.object({
  id: z.string(),
  verdict: z.object({ enum: z.string(), value: z.string() }).strict().describe("A value from the company's registry, e.g. sufficient or insufficient."),
  note: z.string().optional(),
});

/** The requester's verdict on the answer it got. */
export async function acceptTodo(sql: Sql, actor: Actor, raw: z.infer<typeof acceptInput>) {
  const input = acceptInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const todo = await lockTodo(tx, ws, input.id);
    if (todo.requester !== actor.harness_id) refuse(`only the requester of ${todo.id} can give a verdict on its resolution`);
    if (!todo.resolution) refuse(`${todo.id} has not been resolved yet`);
    if (todo.resolution.voided) refuse(`the resolution of ${todo.id} is voided; there is nothing to accept`);
    await checkEnums(tx, ws, [input.verdict]);
    const resolution = { ...todo.resolution, accepted: { by: actor.harness_id, at: (await dbNow(tx)).toISOString(), verdict: input.verdict } };
    await tx`update todos set resolution = ${resolution}::jsonb where id = ${todo.id}`;
    await todoEvent(tx, actor, todo, { note: input.note ?? `verdict: ${input.verdict.value}` });
    return readTodo(tx, ws, todo.id);
  });
}

// ───────────────────────── the graph, read ──────────────────────────────────

type Node = {
  id: string;
  type: string;
  to: string;
  requester: string;
  raised_by: string;
  state: string;
  means: Means;
  about: Record<string, any>[];
  payload: Record<string, any>;
  resolution: Record<string, any> | null;
};
type Link = { from: string; rel: Rel; to: string };
type Graph = { todos: Map<string, Node>; out: Map<string, Link[]>; into: Map<string, Link[]>; awaits: Map<string, { initiative: string; status?: string; means: Means | null }[]> };

/**
 * A TODO's meaning, as the schema reads it: a state with a meaning is authoritative; a state with
 * none takes the outcome's meaning, or void once the resolution is voided.
 */
function meaning(t: any, states: Map<string, Means | null>, outcomes: Map<string, Means | null>): Means {
  const own = states.get(t.state?.value);
  if (own) return own;
  if (t.resolution) return t.resolution.voided ? "void" : (outcomes.get(t.resolution.outcome?.value) ?? t.state_means);
  return t.state_means;
}

/** Every TODO in the workspace and the links live now. */
async function loadGraph(sql: Sql, ws: string): Promise<Graph> {
  // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
  const rows = await sql`select id, type, to_function, requester, raised_by, state, state_means, about, payload, resolution from todos where workspace_id = ${ws}`;
  const links = await sql`
      select l.todo_id, l.rel, l.target_id from todo_links l join todos t on t.id = l.todo_id
      where t.workspace_id = ${ws} and (l.ended_at is null or l.ended_at > now()) order by l.id`;
  const enums = await sql`select key, value, means from enum_values where workspace_id = ${ws} and key in (${ENUM.todoState}, ${ENUM.todoOutcome})`;
  const awaits = await sql`
      select w.todo_id, a.id, a.status, a.status_means from todo_awaits w join artifacts a on a.id = w.artifact_id
      where a.workspace_id = ${ws} order by a.id`;
  const states = new Map<string, Means | null>();
  const outcomes = new Map<string, Means | null>();
  for (const e of enums) (e.key === ENUM.todoState ? states : outcomes).set(e.value, e.means);

  const g: Graph = { todos: new Map(), out: new Map(), into: new Map(), awaits: new Map() };
  for (const t of rows)
    g.todos.set(t.id, {
      id: t.id,
      type: t.type,
      to: t.to_function,
      requester: t.requester,
      raised_by: t.raised_by,
      state: t.state.value,
      means: meaning(t, states, outcomes),
      about: t.about ?? [],
      payload: t.payload ?? {},
      resolution: t.resolution,
    });
  const push = (m: Map<string, Link[]>, k: string, l: Link) => void (m.get(k) ?? m.set(k, []).get(k)!).push(l);
  for (const l of links) {
    const link = { from: l.todo_id as string, rel: l.rel as Rel, to: l.target_id as string };
    push(g.out, link.from, link);
    push(g.into, link.to, link);
  }
  for (const w of awaits) {
    const list = g.awaits.get(w.todo_id) ?? g.awaits.set(w.todo_id, []).get(w.todo_id)!;
    list.push({ initiative: w.id, status: w.status?.value, means: w.status_means });
  }
  return g;
}

/**
 * Where a wait on `id` rests now. A void TODO that another supersedes, continues by handover_of,
 * or that is itself a duplicate passes the wait on, through as many steps as it takes.
 * A void TODO with no replacement keeps the wait. `via` collects the TODOs passed through.
 */
function settle(g: Graph, id: string, via: string[] = []): { on: string; via: string[] }[] {
  const t = g.todos.get(id);
  if (!t || t.means !== "void" || via.includes(id)) return [{ on: id, via }];
  const next = [
    ...(g.into.get(id) ?? []).filter((l) => l.rel === "supersedes" || l.rel === "handover_of").map((l) => l.from),
    ...(g.out.get(id) ?? []).filter((l) => l.rel === "duplicate_of").map((l) => l.to),
  ].filter((n) => n !== id && !via.includes(n));
  if (!next.length) return [{ on: id, via }];
  return [...new Set(next)].flatMap((n) => settle(g, n, [...via, id]));
}

type Wait = { todo: string; rel: Rel; why: "open" | "negative" | "void_without_replacement"; state: string; to: string; via?: string[] };

/** What one open TODO waits on among other TODOs, by the four rules of Todo.links. */
function waitsOf(g: Graph, t: Node): Wait[] {
  if (!isOpen(t.means)) return [];
  const waits = new Map<string, Wait>();
  const consider = (first: string, rel: Rel, untilPositive: boolean) => {
    for (const { on, via } of settle(g, first)) {
      const target = g.todos.get(on);
      if (!target || on === t.id) continue;
      // depends_on and duplicate_of wait for a positive outcome; part_of and escalation_of for any finish.
      // A void target that nothing replaced never counts as finished: the dependant keeps waiting.
      if (target.means === "positive" || (!untilPositive && target.means === "negative")) continue;
      const why = isOpen(target.means) ? "open" : target.means === "negative" ? "negative" : "void_without_replacement";
      waits.set(`${rel} ${on}`, compact({ todo: on, rel, why, state: target.state, to: target.to, via: via.length ? via : undefined }) as Wait);
    }
  };
  for (const l of g.out.get(t.id) ?? []) if (l.rel === "depends_on" || l.rel === "duplicate_of") consider(l.to, l.rel, true);
  for (const l of g.into.get(t.id) ?? []) if (l.rel === "part_of" || l.rel === "escalation_of") consider(l.from, l.rel, false);
  return [...waits.values()];
}

/** awaits stays on the named initiative: it does not follow merges. */
const awaitsOf = (g: Graph, t: Node) => (isOpen(t.means) ? (g.awaits.get(t.id) ?? []).filter((a) => a.means !== "positive") : []);

function waitingEntry(g: Graph, t: Node) {
  const waits_on = waitsOf(g, t);
  const awaits = awaitsOf(g, t).map((a) => compact({ initiative: a.initiative, status: a.status }));
  return {
    id: t.id,
    type: t.type,
    state: t.state,
    open: isOpen(t.means),
    to: t.to,
    requester: t.requester,
    waiting: waits_on.length + awaits.length > 0,
    waits_on,
    awaits,
  };
}

/** What each open TODO waits on: one TODO, or every open TODO the caller raised or now owns. */
export async function waiting(sql: Sql, actor: Actor, id?: string) {
  const g = await loadGraph(sql, actor.workspace_id);
  if (id) {
    const t = g.todos.get(id);
    if (!t) return refuse(`unknown TODO ${id}`);
    if (t.to !== actor.function_id && t.requester !== actor.harness_id && t.raised_by !== actor.harness_id) refuse(`${id} is neither yours nor addressed to your function`);
    return waitingEntry(g, t);
  }
  return [...g.todos.values()]
    .filter((t) => isOpen(t.means) && (t.raised_by === actor.harness_id || t.requester === actor.harness_id))
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
    .map((t) => waitingEntry(g, t));
}

/**
 * Open TODOs waiting on each other, after waits have moved through void TODOs.
 * Each group is a set in which every TODO waits, directly or not, on every other.
 */
export async function cycles(sql: Sql, actor: Actor) {
  const g = await loadGraph(sql, actor.workspace_id);
  const edges = new Map<string, Wait[]>();
  for (const t of g.todos.values()) {
    const w = waitsOf(g, t).filter((x) => isOpen(g.todos.get(x.todo)!.means));
    if (w.length) edges.set(t.id, w);
  }
  // Tarjan's strongly connected components, iteratively over the open TODOs that wait on something
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  const visit = (v: string) => {
    index.set(v, counter);
    low.set(v, counter++);
    stack.push(v);
    onStack.add(v);
    for (const e of edges.get(v) ?? []) {
      if (!index.has(e.todo)) {
        visit(e.todo);
        low.set(v, Math.min(low.get(v)!, low.get(e.todo)!));
      } else if (onStack.has(e.todo)) low.set(v, Math.min(low.get(v)!, index.get(e.todo)!));
    }
    if (low.get(v) !== index.get(v)) return;
    const group: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      onStack.delete(w);
      group.push(w);
    } while (w !== v);
    if (group.length > 1) groups.push(group);
  };
  for (const v of edges.keys()) if (!index.has(v)) visit(v);

  return groups.map((group) => {
    const inGroup = new Set(group);
    const ids = group.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return {
      todos: ids.map((id) => ({ id, to: g.todos.get(id)!.to, requester: g.todos.get(id)!.requester })),
      waits: ids.flatMap((id) => edges.get(id)!.filter((e) => inGroup.has(e.todo)).map((e) => compact({ todo: id, waits_on: e.todo, rel: e.rel, via: e.via }))),
    };
  });
}

/**
 * Approvals that still hold but were given on an older version than the one stored now.
 * An approval is an approach or consumption approval with a positive outcome and no voided resolution.
 */
export async function staleApprovals(sql: Sql, actor: Actor, artifact?: string) {
  const ws = actor.workspace_id;
  const g = await loadGraph(sql, ws);
  // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
  const arts = await sql`select id, version from artifacts where workspace_id = ${ws}`;
  const sections = await sql`select s.artifact_id, s.key, s.version from artifact_sections s join artifacts a on a.id = s.artifact_id where a.workspace_id = ${ws}`;
  if (artifact && !arts.some((a: any) => a.id === artifact)) refuse(`unknown artifact ${artifact}`);
  const artVersion = new Map<string, number>(arts.map((a: any) => [a.id, a.version]));
  const secVersion = new Map<string, number>(sections.map((s: any) => [`${s.artifact_id} ${s.key}`, s.version]));

  const out: unknown[] = [];
  for (const t of g.todos.values()) {
    if (t.type !== "approach_approval" && t.type !== "resource_consumption_approval") continue;
    if (t.means !== "positive" || !t.resolution || t.resolution.voided) continue;
    const pins: { artifact: string; section?: string; version: number }[] = t.about.filter((a) => a.artifact && typeof a.version === "number") as any;
    // an approach approval may instead pin the whole plan artifact
    if (t.type === "approach_approval" && t.payload.plan && typeof t.payload.plan_version === "number")
      pins.push({ artifact: t.payload.plan, version: t.payload.plan_version });
    for (const p of pins) {
      if (artifact && p.artifact !== artifact) continue;
      // a section pin looks only at that section; a change elsewhere in the artifact does not touch it
      const current = p.section ? secVersion.get(`${p.artifact} ${p.section}`) : artVersion.get(p.artifact);
      if (current === undefined || p.version >= current) continue;
      out.push(compact({ todo: t.id, type: t.type, to: t.to, requester: t.requester, artifact: p.artifact, section: p.section, approved_version: p.version, current_version: current }));
    }
  }
  return out;
}

/**
 * Budget periods that went over their limit. The ledger is replayed in time order: a draw adds to
 * the running total of the period containing its time, a refund takes away from the period
 * containing its own time, and the total is compared after each draw with the limit in force at
 * that draw's time, taken from the limit's change history. A period that went over stays listed
 * even when a later refund or a raised limit brings it back under.
 */
export async function overLimit(sql: Sql, actor: Actor, budget?: string) {
  const ws = actor.workspace_id;
  const budgets = await sql`select * from budgets where workspace_id = ${ws} and (${budget ?? null}::text is null or id = ${budget ?? null}) order by id`;
  if (budget && !budgets.length) refuse(`unknown budget ${budget}`);
  const out: unknown[] = [];
  for (const b of budgets) {
    // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
    const history = await sql`select coalesce(effective_at, at) as at, from_value, to_value from changes where workspace_id = ${ws} and entity = ${b.id} and field = 'limit' order by coalesce(effective_at, at), id`;
    const rows = await sql`select id, quantity, unit, at, reverses from consumptions where budget_id = ${b.id} order by at, id`;
    const [length] = b.period ? await sql`select months, days from enum_values where workspace_id = ${ws} and key = ${b.period.enum} and value = ${b.period.value}` : [null];
    const current: Amount | null = b.limit_quantity === null ? null : { quantity: Number(b.limit_quantity), unit: b.limit_unit };
    // before the first recorded change the limit is that change's `from`; with no change, the stored limit
    const limitAt = (at: Date): Amount | null => {
      let limit: Amount | null = history.length ? history[0].from_value : current;
      for (const h of history) if (new Date(h.at) <= at) limit = h.to_value;
      return limit;
    };
    const expires = b.expires_at ? new Date(b.expires_at) : null;
    const periods = new Map<string, { start: Date; end: Date | null; total: number; over?: Record<string, unknown>; peak: number; limit: Amount | null }>();
    for (const r of rows) {
      const at = new Date(r.at);
      const limit = limitAt(at);
      // a row in another unit cannot be weighed against this limit
      if (limit && !sameUnit(limit.unit, r.unit)) continue;
      const w = periodWindow(new Date(b.starts_at), at, length ?? null, expires);
      const key = w.start.toISOString();
      const p = periods.get(key) ?? periods.set(key, { start: w.start, end: w.end, total: 0, peak: 0, limit: null }).get(key)!;
      if (r.reverses) {
        p.total -= Number(r.quantity);
        continue;
      }
      p.total += Number(r.quantity);
      p.limit = limit;
      if (!limit || p.total <= limit.quantity) continue;
      p.peak = Math.max(p.peak, p.total - limit.quantity);
      p.over ??= { at: at.toISOString(), consumption: r.id, running_total: p.total, limit };
    }
    for (const p of periods.values())
      if (p.over)
        out.push({
          budget: b.id,
          resource: b.resource_id,
          period: compact({ start: iso(p.start), end: iso(p.end) }),
          went_over: p.over,
          over_by_at_most: p.peak,
          net_total: p.total,
          // against the limit in force at the period's last draw
          back_under: p.limit ? p.total <= p.limit.quantity : true,
        });
  }
  return out;
}

export const tools: Tool[] = [
  {
    name: "todo_link",
    description:
      "Add a link from one TODO to another after raising: depends_on, caused_by, supersedes, part_of, duplicate_of, handover_of, revises. Read it as: todo <rel> target. " +
      "supersedes makes the target void (you must be the requester of both). Use todo_escalate for escalation_of and todo_void for invalidated_by.",
    input: linkInput,
    run: (sql, actor, a) => linkTodo(sql, actor, a),
  },
  {
    name: "todo_unlink",
    description: "End a link. It stays in the TODO's history with ended_at set and no longer makes anybody wait.",
    input: unlinkInput,
    run: (sql, actor, a) => unlinkTodo(sql, actor, a),
  },
  {
    name: "todo_handover",
    description: "Hand an open TODO you are the requester of to another harness. The same TODO continues under the new requester.",
    input: handoverInput,
    run: (sql, actor, a) => handoverTodo(sql, actor, a),
  },
  {
    name: "todo_reroute",
    description: "Pass an open TODO addressed to your function on to the function that really owns the answer. Not for resource requests: those follow the resource.",
    input: rerouteInput,
    run: (sql, actor, a) => rerouteTodo(sql, actor, a),
  },
  {
    name: "todo_escalate",
    description: "Ask your function's deadlock-breaker (escalates_to) to settle a TODO you raised or were asked. Raises a new TODO that is an escalation_of it; the original waits on it.",
    input: escalateInput,
    run: (sql, actor, a) => escalateTodo(sql, actor, a),
  },
  {
    name: "todo_void",
    description: "Take back a decision your function made: marks the resolution voided, with a cause. An approval that is voided can no longer be drawn under.",
    input: voidInput,
    run: (sql, actor, a) => voidTodo(sql, actor, a),
  },
  {
    name: "todo_accept",
    description: "As the requester, record your verdict on the resolution you got (a registry value, e.g. sufficient or insufficient).",
    input: acceptInput,
    run: (sql, actor, a) => acceptTodo(sql, actor, a),
  },
  {
    name: "waiting",
    description:
      "What an open TODO is waiting on: other TODOs (after the wait has moved through superseded, handed-over and duplicate TODOs) and initiatives it awaits. Give an id, or leave it out for every open TODO of your active harness.",
    input: z.object({ id: z.string().optional() }),
    readOnly: true,
    run: (sql, actor, a) => waiting(sql, actor, a.id),
  },
  {
    name: "cycles",
    description: "Groups of open TODOs that wait on each other, so none can finish without someone breaking the loop.",
    input: z.object({}),
    readOnly: true,
    run: (sql, actor) => cycles(sql, actor),
  },
  {
    name: "stale_approvals",
    description: "Approvals that still hold but were given on an older version of a section or artifact than the one stored now. Optionally for one artifact.",
    input: z.object({ artifact: z.string().optional() }),
    readOnly: true,
    run: (sql, actor, a) => staleApprovals(sql, actor, a.artifact),
  },
  {
    name: "over_limit",
    description: "Budget periods in which draws went over the limit in force at the time, replayed from the ledger and the limit's history. A refund does not erase the record.",
    input: z.object({ budget: z.string().optional() }),
    readOnly: true,
    run: (sql, actor, a) => overLimit(sql, actor, a.budget),
  },
];
