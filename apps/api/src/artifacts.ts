// Artifacts: versioned documents whose sections are each owned by one function.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Sql, ENUM, compact, enumRow, initialValue, iso, refuse, requireDecider } from "./common";

export const createInput = z.object({
  title: z.string().min(1),
  is_initiative: z.boolean().optional(),
  parent: z.string().optional(),
  due_at: z.string().optional(),
  sections: z
    .array(z.object({ key: z.string().min(1), title: z.string().optional(), owner: z.string().describe("Function that owns the section."), content: z.string().optional() }))
    .default([]),
});

export async function createArtifact(sql: Sql, actor: Actor, raw: z.input<typeof createInput>) {
  const input = createInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const status = await initialValue(tx, ws, ENUM.artifactStatus);
    const statusValue = { enum: ENUM.artifactStatus, value: status.value };
    if (input.parent && !(await tx`select 1 from artifacts where id = ${input.parent} and workspace_id = ${ws}`).length) refuse(`unknown artifact ${input.parent}`);
    const [a] = await tx`
      insert into artifacts (workspace_id, title, parent, opened_by, status, status_means, due_at, is_initiative)
      values (${ws}, ${input.title}, ${input.parent ?? null}, ${actor.harness_id}, ${statusValue}::jsonb, ${status.means ?? "pending"}, ${input.due_at ?? null}, ${input.is_initiative ?? false})
      returning id`;
    await tx`insert into artifact_events (artifact_id, by, status, version) values (${a.id}, ${actor.harness_id}, ${statusValue}::jsonb, 1)`;
    for (const s of input.sections) {
      if (!(await tx`select 1 from functions where id = ${s.owner} and workspace_id = ${ws}`).length) refuse(`unknown function ${s.owner}`);
      // you may open a section for another function, but only they may fill it
      const mine = s.owner === actor.function_id;
      await tx`
        insert into artifact_sections (artifact_id, key, title, owner, content, updated_by, updated_at)
        values (${a.id}, ${s.key}, ${s.title ?? null}, ${s.owner}, ${mine ? (s.content ?? null) : null}, ${mine && s.content ? actor.harness_id : null}, case when ${!!(mine && s.content)} then now() end)`;
      await sectionHistory(tx, actor, a.id, s.key, null, { version: 1, title: s.title, content: mine ? s.content : undefined, owner: s.owner });
    }
    return readArtifact(tx, ws, a.id);
  });
}

export const writeInput = z.object({
  artifact: z.string(),
  key: z.string().min(1),
  content: z.string(),
  title: z.string().optional(),
  sources: z.array(z.string()).optional().describe("TODO ids this content rests on."),
});

type SectionState = { version: number; title?: string | null; content?: string | null; sources?: string[]; owner?: string };

/**
 * A section has no events of its own, so its history is kept in `changes`, one
 * row per field that changed, under the artifact: sections.<key>.version and
 * the content, title and sources behind that version. With these any earlier
 * version of a section can be read back, and so can what an approval was given on.
 */
async function sectionHistory(tx: Sql, actor: Actor, artifact_id: string, key: string, before: SectionState | null, after: SectionState) {
  const change = (field: string, from: unknown, to: unknown) =>
    recordChange(tx, { workspace_id: actor.workspace_id, by: actor.harness_id, entity: artifact_id, field: `sections.${key}.${field}`, from, to });
  if (!before && after.owner) await change("owner", null, after.owner);
  if ((before?.content ?? null) !== (after.content ?? null)) await change("content", before?.content ?? null, after.content ?? null);
  if ((before?.title ?? null) !== (after.title ?? null)) await change("title", before?.title ?? null, after.title ?? null);
  const sources = (x?: string[]) => JSON.stringify(x ?? []);
  if (sources(before?.sources) !== sources(after.sources)) await change("sources", before?.sources ?? [], after.sources ?? []);
  await change("version", before?.version ?? null, after.version);
}

/** Write a section your function owns, or add a new one owned by your function. */
export async function writeSection(sql: Sql, actor: Actor, raw: z.infer<typeof writeInput>) {
  const input = writeInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [a] = await tx`select id, version from artifacts where id = ${input.artifact} and workspace_id = ${ws} for update`;
    if (!a) refuse(`unknown artifact ${input.artifact}`);
    const [s] = await tx`select owner, version, title, content, sources from artifact_sections where artifact_id = ${a.id} and key = ${input.key}`;
    if (s && s.owner !== actor.function_id) refuse(`section "${input.key}" is owned by ${s.owner}; raise a TODO to that function instead`);
    // a section is the function's: written, or added in its name, only by a current member
    await requireDecider(tx, actor, "write its sections");
    const given = input.sources ? [...new Set(input.sources)] : undefined;
    if (given?.length && (await tx`select id from todos where workspace_id = ${ws} and id in ${tx(given)}`).length !== given.length) refuse("sources must name TODOs in this workspace");

    if (s) {
      const title: string | null = input.title ?? s.title;
      // "version: bumped when this section's content changes". Writing what is already there changes
      // nothing: no new version, so an approval given on this version does not turn stale.
      const sameSources = given === undefined || JSON.stringify(given) === JSON.stringify(s.sources ?? []);
      if (input.content === s.content && title === s.title && sameSources) return readArtifact(tx, ws, a.id);
      // new content rests on the sources named with it, and on none if none are named
      const sources = given ?? (input.content === s.content ? (s.sources ?? []) : []);
      await tx`
        update artifact_sections set content = ${input.content}, title = ${title}, updated_by = ${actor.harness_id},
               updated_at = now(), sources = ${tx.array(sources, "TEXT")}, version = version + 1
        where artifact_id = ${a.id} and key = ${input.key}`;
      await sectionHistory(tx, actor, a.id, input.key, { version: s.version, title: s.title, content: s.content, sources: s.sources ?? [] }, { version: s.version + 1, title, content: input.content, sources });
    } else {
      await tx`
        insert into artifact_sections (artifact_id, key, title, owner, content, updated_by, updated_at, sources)
        values (${a.id}, ${input.key}, ${input.title ?? null}, ${actor.function_id}, ${input.content}, ${actor.harness_id}, now(), ${tx.array(given ?? [], "TEXT")})`;
      await sectionHistory(tx, actor, a.id, input.key, null, { version: 1, title: input.title, content: input.content, sources: given ?? [], owner: actor.function_id });
    }
    // any section change bumps the artifact's version
    await tx`update artifacts set version = version + 1 where id = ${a.id}`;
    await recordChange(tx, { workspace_id: ws, by: actor.harness_id, entity: a.id, field: "version", from: a.version, to: a.version + 1 });
    return readArtifact(tx, ws, a.id);
  });
}

export const statusInput = z.object({ artifact: z.string(), status: z.string().describe("A value of the artifact_status enum."), note: z.string().optional() });

export async function setArtifactStatus(sql: Sql, actor: Actor, raw: z.infer<typeof statusInput>) {
  const input = statusInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [a] = await tx`
      select a.id, a.version, h.function_id as opener_function from artifacts a left join harnesses h on h.id = a.opened_by
      where a.id = ${input.artifact} and a.workspace_id = ${ws} for update of a`;
    if (!a) refuse(`unknown artifact ${input.artifact}`);
    if (a.opener_function !== actor.function_id) refuse("only the function that opened an artifact can change its status");
    await requireDecider(tx, actor, "change the status of its artifacts");
    const value = { enum: ENUM.artifactStatus, value: input.status };
    const row = await enumRow(tx, ws, value);
    if (!row.means) refuse(`"${input.status}" has no meaning set in the registry`);
    await tx`update artifacts set status = ${value}::jsonb, status_means = ${row.means} where id = ${a.id}`;
    await tx`insert into artifact_events (artifact_id, by, status, version, note) values (${a.id}, ${actor.harness_id}, ${value}::jsonb, ${a.version}, ${input.note ?? null})`;
    return readArtifact(tx, ws, a.id);
  });
}

/** One artifact in the schema's shape. */
export async function readArtifact(tx: Sql, workspace_id: string, id: string) {
  const [a] = await tx`select * from artifacts where id = ${id} and workspace_id = ${workspace_id}`;
  if (!a) refuse(`unknown artifact ${id}`);
  // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
  const sections = await tx`select * from artifact_sections where artifact_id = ${id} order by key`;
  const relations = await tx`select * from artifact_relations where artifact_id = ${id} order by id`;
  const events = await tx`select * from artifact_events where artifact_id = ${id} order by at, id`;
  const blockers = await tx`select todo_id from artifact_blockers where artifact_id = ${id} order by todo_id`;
  return compact({
    id: a.id as string,
    title: a.title as string,
    kind: a.kind,
    parent: a.parent,
    opened_by: a.opened_by,
    status: a.status,
    due_at: iso(a.due_at),
    version: a.version as number,
    is_initiative: a.is_initiative as boolean,
    created_at: iso(a.created_at),
    sections: sections.map((s: any) =>
      compact({ key: s.key, title: s.title, owner: s.owner, content: s.content, content_uri: s.content_uri, updated_by: s.updated_by, updated_at: iso(s.updated_at), sources: s.sources, version: s.version }),
    ),
    relations: relations.map((r: any) => compact({ rel: r.rel, artifact: r.target_id, section: r.section, at: iso(r.at), by: r.by, ended_at: iso(r.ended_at) })),
    events: events.map((e: any) => compact({ at: iso(e.at), by: e.by, status: e.status, version: e.version, cause: e.cause, note: e.note })),
    blocked_by: blockers.map((b: any) => b.todo_id),
  });
}

export async function listArtifacts(sql: Sql, actor: Actor, initiatives_only = false) {
  const rows = await sql`
    select id, title, is_initiative, status, version, due_at from artifacts
    where workspace_id = ${actor.workspace_id} and (${!initiatives_only} or is_initiative) order by created_at desc limit 200`;
  return rows.map((a: any) => compact({ id: a.id, title: a.title, is_initiative: a.is_initiative, status: a.status?.value, version: a.version, due_at: iso(a.due_at) }));
}
