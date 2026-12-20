// The whole workspace as one document in the shape of packages/schema.
import { type Sql, compact, iso, some } from "./common";
import { readArtifact } from "./artifacts";
import { readEnums, readFunction } from "./company";
import { exportSessions } from "./sessions";
import { TODO_TYPES, readTodo } from "./todos";

export async function exportWorkspace(sql: Sql, workspace_id: string) {
  const ws = workspace_id;
  // one after the other: on Bun 1.3 queries sent side by side can stall while transactions hold the rest of the pool
  const people = await sql`select * from people where workspace_id = ${ws} order by id`;
  const fns = await sql`select * from functions where workspace_id = ${ws} order by id`;
  const harnesses = await sql`select h.*, array(select person_id from harness_players p where p.harness_id = h.id order by person_id) as players from harnesses h where workspace_id = ${ws} order by id`;
  const todos = await sql`select id, raised_by, type from todos where workspace_id = ${ws} order by created_at, id`;
  const sessions = await exportSessions(sql, ws);
  const artifactIds = await sql`select id from artifacts where workspace_id = ${ws} order by created_at, id`;
  const consumptions = await sql`select * from consumptions where workspace_id = ${ws} order by at, id`;
  const changes = await sql`select * from changes where workspace_id = ${ws} order by at, id`;
  const functions = [];
  for (const f of fns) functions.push(await readFunction(sql, f));
  const artifacts = [];
  for (const a of artifactIds) artifacts.push(await readArtifact(sql, ws, a.id));

  const lists = new Map<string, Record<string, unknown[]>>();
  const listOf = (h: string) => {
    if (!lists.has(h)) lists.set(h, Object.fromEntries([...TODO_TYPES, "sessions"].map((k) => [k, []])));
    return lists.get(h)!;
  };
  for (const t of todos) {
    const { raised_by: _, ...todo } = await readTodo(sql, ws, t.id);
    listOf(t.raised_by)[t.type]!.push(todo);
  }
  for (const s of sessions) listOf(s.harness_id).sessions!.push(s.session);

  return {
    as_of: new Date().toISOString(),
    people: people.map((p: any) => compact({ id: p.id, name: p.name, email: p.email, active_harness: p.active_harness, admin: p.workspace_admin || undefined })),
    functions,
    harnesses: harnesses.map((h: any) =>
      compact({
        name: h.name,
        description: h.description,
        players: h.players.length ? h.players : undefined,
        account: compact({ id: h.id, person: h.person_id, function: h.function_id, harness: h.kind, delegated_by: h.delegated_by, created_at: iso(h.created_at), revoked_at: iso(h.revoked_at) }),
        todos: listOf(h.id),
      }),
    ),
    artifacts,
    enums: await readEnums(sql, ws),
    consumptions: consumptions.map((c: any) =>
      compact({ id: c.id, resource: c.resource_id, amount: { quantity: Number(c.quantity), unit: c.unit }, by: c.by, person: c.person, at: iso(c.at), budget: c.budget_id, todo: c.todo_id, purpose: c.purpose, initiatives: some(c.initiatives), reverses: c.reverses }),
    ),
    changes: changes.map((c: any) =>
      compact({ id: c.id, at: iso(c.at), by: c.by, entity: c.entity, field: c.field, from: c.from_value, to: c.to_value, cause: c.cause, effective_at: iso(c.effective_at) }),
    ),
  };
}
