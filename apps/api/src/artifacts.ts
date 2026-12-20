// Artifacts: versioned documents whose sections are each owned by one function.
import { z } from "zod";
import { type Actor, type Sql, ENUM, compact, enumRow, initialValue, iso, refuse } from "./common";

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
        values (${a.id}, ${s.key}, ${s.title ?? null}, ${s.owner}, ${mine ? (s.content ?? null) : null}, ${mine && s.content ? actor.harness_id : null}, ${mine && s.content ? new Date() : null})`;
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

/** Write a section your function owns, or add a new one owned by your function. */
export async function writeSection(sql: Sql, actor: Actor, raw: z.infer<typeof writeInput>) {
  const input = writeInput.parse(raw);
  return sql.begin(async (tx) => {
    const ws = actor.workspace_id;
    const [a] = await tx`select id, version from artifacts where id = ${input.artifact} and workspace_id = ${ws} for update`;
    if (!a) refuse(`unknown artifact ${input.artifact}`);
    const [s] = await tx`select owner, version from artifact_sections where artifact_id = ${a.id} and key = ${input.key}`;
    if (s && s.owner !== actor.function_id) refuse(`section "${input.key}" is owned by ${s.owner}; raise a TODO to that function instead`);
    if (input.sources?.length && (await tx`select id from todos where workspace_id = ${ws} and id in ${tx(input.sources)}`).length !== new Set(input.sources).size)
      refuse("sources must name TODOs in this workspace");
    const sources = tx.array(input.sources ?? [], "TEXT");
    if (s)
      await tx`
        update artifact_sections set content = ${input.content}, title = coalesce(${input.title ?? null}, title), updated_by = ${actor.harness_id},
               updated_at = now(), sources = ${sources}, version = version + 1
        where artifact_id = ${a.id} and key = ${input.key}`;
    else
      await tx`
        insert into artifact_sections (artifact_id, key, title, owner, content, updated_by, updated_at, sources)
        values (${a.id}, ${input.key}, ${input.title ?? null}, ${actor.function_id}, ${input.content}, ${actor.harness_id}, now(), ${sources})`;
    // any section change bumps the artifact's version
    await tx`update artifacts set version = version + 1 where id = ${a.id}`;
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
  const [sections, relations, events, blockers] = await Promise.all([
    tx`select * from artifact_sections where artifact_id = ${id} order by key`,
    tx`select * from artifact_relations where artifact_id = ${id} order by id`,
    tx`select * from artifact_events where artifact_id = ${id} order by at, id`,
    tx`select todo_id from artifact_blockers where artifact_id = ${id} order by todo_id`,
  ]);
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
