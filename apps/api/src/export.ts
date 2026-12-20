// The whole workspace as one document in the shape of packages/schema.
import { type Sql, compact, iso, some } from "./common";
import { readArtifact } from "./artifacts";
import { readEnums, readFunction } from "./company";
import { TODO_TYPES, readTodo } from "./todos";

export async function exportWorkspace(sql: Sql, workspace_id: string) {
  const ws = workspace_id;
  const [people, fns, harnesses, todos, sessions, artifacts, consumptions, changes] = await Promise.all([
    sql`select * from people where workspace_id = ${ws} order by id`,
    sql`select * from functions where workspace_id = ${ws} order by id`,
    sql`select h.*, array(select person_id from harness_players p where p.harness_id = h.id order by person_id) as players from harnesses h where workspace_id = ${ws} order by id`,
    sql`select id, raised_by, type from todos where workspace_id = ${ws} order by created_at, id`,
    sql`select * from sessions where workspace_id = ${ws} order by started_at, id`,
    sql`select id from artifacts where workspace_id = ${ws} order by created_at, id`,
    sql`select * from consumptions where workspace_id = ${ws} order by at, id`,
    sql`select * from changes where workspace_id = ${ws} order by at, id`,
  ]);

  const lists = new Map<string, Record<string, unknown[]>>();
  const listOf = (h: string) => {
    if (!lists.has(h)) lists.set(h, Object.fromEntries([...TODO_TYPES, "sessions"].map((k) => [k, []])));
    return lists.get(h)!;
  };
  for (const t of todos) {
    const { raised_by: _, ...todo } = await readTodo(sql, ws, t.id);
    listOf(t.raised_by)[t.type]!.push(todo);
  }
  for (const s of sessions)
    listOf(s.harness_id).sessions!.push(
      compact({ id: s.id, uri: s.uri, device: { id: s.device_id }, started_by: s.started_by, person: s.person_id, redacted: s.redacted, visible_to: s.visible_to, started_at: iso(s.started_at), ended_at: iso(s.ended_at) }),
    );

  return {
    as_of: new Date().toISOString(),
    people: people.map((p: any) => compact({ id: p.id, name: p.name, email: p.email, active_harness: p.active_harness })),
    functions: await Promise.all(fns.map((f: any) => readFunction(sql, f))),
    harnesses: harnesses.map((h: any) =>
      compact({
        name: h.name,
        description: h.description,
        players: h.players.length ? h.players : undefined,
        account: compact({ id: h.id, person: h.person_id, function: h.function_id, harness: h.kind, delegated_by: h.delegated_by, created_at: iso(h.created_at), revoked_at: iso(h.revoked_at) }),
        todos: listOf(h.id),
      }),
    ),
    artifacts: await Promise.all(artifacts.map((a: any) => readArtifact(sql, ws, a.id))),
    enums: await readEnums(sql, ws),
    consumptions: consumptions.map((c: any) =>
      compact({ id: c.id, resource: c.resource_id, amount: { quantity: Number(c.quantity), unit: c.unit }, by: c.by, person: c.person, at: iso(c.at), budget: c.budget_id, todo: c.todo_id, purpose: c.purpose, initiatives: some(c.initiatives), reverses: c.reverses }),
    ),
    changes: changes.map((c: any) =>
      compact({ id: c.id, at: iso(c.at), by: c.by, entity: c.entity, field: c.field, from: c.from_value, to: c.to_value, cause: c.cause, effective_at: iso(c.effective_at) }),
    ),
  };
}
