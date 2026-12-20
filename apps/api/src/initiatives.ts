// Initiatives: relations between artifacts, the TODOs an artifact is blocked by, and one initiative's roll-up.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Means, type Sql, ENUM, compact, iso, refuse, requireDecider } from "./common";
import { readArtifact } from "./artifacts";
import type { Tool } from "./tools";

const RELS = ["depends_on", "merged_into", "split_from", "follows", "part_of", "occurrence_of"] as const;
/** The two relations a roll-up follows. */
const ROLL_UP = ["merged_into", "part_of"];

/** The artifact, locked, for the function that opened it: relations and blockers are part of the artifact. */
async function ownArtifact(tx: Sql, actor: Actor, id: string, what: string) {
  const [a] = await tx`
    select a.id, h.function_id as opener_function from artifacts a left join harnesses h on h.id = a.opened_by
    where a.id = ${id} and a.workspace_id = ${actor.workspace_id} for update of a`;
  if (!a) refuse(`unknown artifact ${id}`);
  if (a.opener_function !== actor.function_id) refuse(`only the function that opened ${id} can change ${what}; raise a TODO to it instead`);
  await requireDecider(tx, actor, `change ${what}`);
  return a;
}

/** Every initiative whose records roll up into `id`: itself, and those merged into or part of it, transitively, through live relations. */
async function rollUpSet(tx: Sql, ws: string, id: string): Promise<Map<string, { rel: string; into: string } | null>> {
  const rows = await tx`
    select r.artifact_id, r.rel, r.target_id from artifact_relations r join artifacts a on a.id = r.artifact_id
    where a.workspace_id = ${ws} and r.rel in ${tx(ROLL_UP)} and (r.ended_at is null or r.ended_at > now()) order by r.id`;
  const set = new Map<string, { rel: string; into: string } | null>([[id, null]]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows)
      if (set.has(r.target_id) && !set.has(r.artifact_id)) {
        set.set(r.artifact_id, { rel: r.rel, into: r.target_id });
        grew = true;
      }
  }
  return set;
}

export const relateInput = z.object({
  artifact: z.string().describe("The artifact the relation starts from. Read it as: artifact <rel> target."),
  rel: z.enum(RELS),
  target: z.string(),
  section: z.string().optional().describe("Section of the target the relation is about."),
});

export async function relateArtifact(sql: Sql, actor: Actor, raw: z.infer<typeof relateInput>) {
  const input = relateInput.parse(raw);
  if (input.artifact === input.target) refuse("an artifact cannot be related to itself");
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const a = await ownArtifact(tx, actor, input.artifact, "its relations");
    if (!(await tx`select 1 from artifacts where id = ${input.target} and workspace_id = ${ws}`).length) refuse(`unknown artifact ${input.target}`);
    if (input.section && !(await tx`select 1 from artifact_sections where artifact_id = ${input.target} and key = ${input.section}`).length)
      refuse(`${input.target} has no section "${input.section}"`);
    const [dup] = await tx`
      select 1 from artifact_relations where artifact_id = ${a.id} and rel = ${input.rel} and target_id = ${input.target} and (ended_at is null or ended_at > now())`;
    if (dup) refuse(`${a.id} already ${input.rel} ${input.target}`);
    // a roll-up loop would make each initiative contain the other
    if (ROLL_UP.includes(input.rel) && (await rollUpSet(tx, ws, a.id)).has(input.target))
      refuse(`${input.target} already rolls up into ${a.id}; end that relation first`);
    await tx`insert into artifact_relations (artifact_id, rel, target_id, section, by) values (${a.id}, ${input.rel}, ${input.target}, ${input.section ?? null}, ${actor.harness_id})`;
    await recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity: a.id, field: "relations", from: null, to: compact({ rel: input.rel, artifact: input.target, section: input.section }) });
    return readArtifact(tx, ws, a.id);
  });
}

export const unrelateInput = z.object({ artifact: z.string(), rel: z.enum(RELS), target: z.string() });

/** End a relation. It stays as history with ended_at set and drops out of roll-ups. */
export async function unrelateArtifact(sql: Sql, actor: Actor, raw: z.infer<typeof unrelateInput>) {
  const input = unrelateInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const a = await ownArtifact(tx, actor, input.artifact, "its relations");
    const live = await tx`
      select id from artifact_relations where artifact_id = ${a.id} and rel = ${input.rel} and target_id = ${input.target} and (ended_at is null or ended_at > now())`;
    if (!live.length) refuse(`${a.id} has no live ${input.rel} relation to ${input.target}`);
    const [{ ended_at }] = await tx`update artifact_relations set ended_at = now() where id in ${tx(live.map((r: any) => r.id))} returning ended_at`;
    await recordChange(tx, {
      workspace_id: ws,
      by: actor.harness_id,
      entity: a.id,
      field: "relations",
      from: { rel: input.rel, artifact: input.target },
      to: { rel: input.rel, artifact: input.target, ended_at: iso(ended_at) },
    });
    return readArtifact(tx, ws, a.id);
  });
}

export const blockInput = z.object({ artifact: z.string(), todo: z.string().describe("A TODO the artifact cannot finish without.") });

async function setBlocker(sql: Sql, actor: Actor, raw: z.infer<typeof blockInput>, add: boolean) {
  const input = blockInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const a = await ownArtifact(tx, actor, input.artifact, "what it is blocked by");
    const before: string[] = (await tx`select todo_id from artifact_blockers where artifact_id = ${a.id} order by todo_id`).map((b: any) => b.todo_id);
    if (add) {
      if (!(await tx`select 1 from todos where id = ${input.todo} and workspace_id = ${ws}`).length) refuse(`unknown TODO ${input.todo}`);
      if (before.includes(input.todo)) refuse(`${a.id} is already blocked by ${input.todo}`);
      await tx`insert into artifact_blockers (artifact_id, todo_id) values (${a.id}, ${input.todo})`;
    } else {
      if (!before.includes(input.todo)) refuse(`${a.id} is not blocked by ${input.todo}`);
      await tx`delete from artifact_blockers where artifact_id = ${a.id} and todo_id = ${input.todo}`;
    }
    // the list has no history of its own, so the change ledger keeps it
    const after = add ? [...before, input.todo].sort() : before.filter((t) => t !== input.todo);
    await recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity: a.id, field: "blocked_by", from: before, to: after });
    return readArtifact(tx, ws, a.id);
  });
}
export const blockArtifact = (sql: Sql, actor: Actor, raw: z.infer<typeof blockInput>) => setBlocker(sql, actor, raw, true);
export const unblockArtifact = (sql: Sql, actor: Actor, raw: z.infer<typeof blockInput>) => setBlocker(sql, actor, raw, false);

/**
 * One initiative rolled up. Membership is what each TODO and ledger row states itself; the roll-up
 * adds records naming initiatives merged into this one or part of it, through live relations.
 */
export async function initiative(sql: Sql, actor: Actor, id: string) {
  const ws = actor.workspace_id;
  const [a] = await sql`select id, title, status, status_means, version, due_at, is_initiative from artifacts where id = ${id} and workspace_id = ${ws}`;
  if (!a) refuse(`unknown artifact ${id}`);
  if (!a.is_initiative) refuse(`${id} is an artifact but not an initiative`);
  const set = await rollUpSet(sql, ws, id);
  const members = [...set.keys()];

  // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
  const todos = await sql`
      select t.id, t.type, t.to_function, t.state, t.state_means, t.resolution,
             array(select i.artifact_id from todo_initiatives i where i.todo_id = t.id and i.artifact_id in ${sql(members)} order by i.artifact_id) as named
      from todos t where t.workspace_id = ${ws} and exists (select 1 from todo_initiatives i where i.todo_id = t.id and i.artifact_id in ${sql(members)})
      order by t.created_at, t.id`;
  const enums = await sql`select key, value, means from enum_values where workspace_id = ${ws} and key in (${ENUM.todoState}, ${ENUM.todoOutcome})`;
  // each row once, however many members it names; a refund is a contra entry under its own initiatives
  const spent = await sql`
      select unit, sum(case when reverses is null then quantity else -quantity end) as net,
             sum(case when reverses is null then quantity else 0 end) as drawn, sum(case when reverses is null then 0 else quantity end) as refunded
      from consumptions where workspace_id = ${ws} and initiatives && ${sql.array(members, "TEXT")} group by unit order by unit::text`;
  const blockers = await sql`
      select t.id, t.type, t.to_function, t.state from artifact_blockers b join todos t on t.id = b.todo_id
      where b.artifact_id = ${id} and t.state_means in ('pending', 'held') order by t.id`;
  const needs = await sql`
      select r.target_id, d.title, d.status, d.status_means from artifact_relations r join artifacts d on d.id = r.target_id
      where r.artifact_id = ${id} and r.rel = 'depends_on' and (r.ended_at is null or r.ended_at > now()) order by r.id`;

  const means = new Map<string, Means | null>(enums.map((e: any) => [`${e.key} ${e.value}`, e.means]));
  // same reading as the schema's Todo.state: a state's own meaning wins, else the outcome's, or void if voided
  const meaning = (t: any): Means =>
    means.get(`${ENUM.todoState} ${t.state.value}`) ?? (t.resolution ? (t.resolution.voided ? "void" : (means.get(`${ENUM.todoOutcome} ${t.resolution.outcome?.value}`) ?? t.state_means)) : t.state_means);

  const by_state: Record<string, unknown[]> = {};
  const by_meaning: Record<string, number> = {};
  for (const t of todos) {
    const m = meaning(t);
    (by_state[t.state.value] ??= []).push(compact({ id: t.id, type: t.type, to: t.to_function, means: m, outcome: t.resolution?.outcome?.value, initiatives: t.named }));
    by_meaning[m] = (by_meaning[m] ?? 0) + 1;
  }
  // depends_on: this initiative cannot finish until the other reaches a positive status
  const unmet = needs.filter((d: any) => d.status_means !== "positive");

  return compact({
    id: a.id as string,
    title: a.title as string,
    status: a.status?.value as string | undefined,
    status_means: a.status_means as string | undefined,
    version: a.version as number,
    due_at: iso(a.due_at),
    includes: [...set].filter(([, why]) => why).map(([member, why]) => ({ initiative: member, rel: why!.rel, into: why!.into })),
    todos: { total: todos.length, by_meaning, by_state },
    // blocked while any blocker is open, whatever the status says
    blocked: blockers.length > 0,
    blocked_by: {
      todos: blockers.map((t: any) => ({ id: t.id, type: t.type, to: t.to_function, state: t.state.value })),
      initiatives: unmet.map((d: any) => compact({ id: d.target_id, title: d.title, status: d.status?.value })),
    },
    consumption: spent.map((c: any) => ({ unit: c.unit, net: Number(c.net), drawn: Number(c.drawn), refunded: Number(c.refunded) })),
  });
}

export const tools: Tool[] = [
  {
    name: "artifact_relate",
    description:
      "Relate an artifact your function opened to another: depends_on, merged_into, split_from, follows, part_of, occurrence_of. Read it as: artifact <rel> target. " +
      "merged_into and part_of make its TODOs and consumption count in the target's roll-up.",
    input: relateInput,
    run: (sql, actor, a) => relateArtifact(sql, actor, a),
  },
  {
    name: "artifact_unrelate",
    description: "End a relation of an artifact your function opened. It stays in the artifact's history with ended_at set.",
    input: unrelateInput,
    run: (sql, actor, a) => unrelateArtifact(sql, actor, a),
  },
  {
    name: "artifact_block",
    description: "Name a TODO that an artifact your function opened cannot finish without. The artifact is blocked while that TODO is open.",
    input: blockInput,
    run: (sql, actor, a) => blockArtifact(sql, actor, a),
  },
  {
    name: "artifact_unblock",
    description: "Take a TODO off the list an artifact your function opened is blocked by.",
    input: blockInput,
    run: (sql, actor, a) => unblockArtifact(sql, actor, a),
  },
  {
    name: "initiative",
    description:
      "One initiative rolled up: status, its TODOs by state, open blockers and unfinished initiatives it depends on, and net consumption per unit. Includes initiatives merged into it or part of it, transitively.",
    input: z.object({ id: z.string() }),
    readOnly: true,
    run: (sql, actor, a) => initiative(sql, actor, a.id),
  },
];
