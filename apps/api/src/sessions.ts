// Sessions: registered under a harness's TODO list, their transcript kept in the
// object store, and shared with other accounts or people.
import { z } from "zod";
import { recordChange } from "@zerg/db";
import { type Actor, type Sql, compact, dbNow, iso, refuse, some } from "./common";
import { getObject, putObject, storeBase } from "./objectstore";

export const sessionInput = z.object({ todos: z.array(z.string()).optional().describe("TODOs this session is relevant to.") });

/** Register a session under the active harness's TODO list. Returns where its JSONL goes. */
export async function startSession(sql: Sql, actor: Actor, raw: z.infer<typeof sessionInput>) {
  const input = sessionInput.parse(raw);
  if (!actor.device_id) refuse("this key is not tied to a device, and every session needs a device tag");
  const base = storeBase();
  return sql.begin(async (tx) => {
    const [{ id }] = await tx`select mint_id('SES') as id`;
    const uri = `${base}/${actor.workspace_id}/${actor.harness_id}/${id}.jsonl`;
    await tx`
      insert into sessions (id, workspace_id, harness_id, uri, device_id, started_by, person_id)
      values (${id}, ${actor.workspace_id}, ${actor.harness_id}, ${uri}, ${actor.device_id}, ${actor.harness_id}, ${actor.person_id})`;
    for (const t of input.todos ?? []) {
      const [todo] = await tx`select 1 from todos where id = ${t} and raised_by = ${actor.harness_id}`;
      if (!todo) refuse(`${t} is not in this harness's TODO list`);
      await tx`insert into todo_sessions (todo_id, session_id) values (${t}, ${id})`;
    }
    return { id: id as string, uri };
  });
}

export async function endSession(sql: Sql, actor: Actor, id: string) {
  const rows = await sql`update sessions set ended_at = now() where id = ${id} and harness_id = ${actor.harness_id} and ended_at is null returning id`;
  if (!rows.length) refuse(`${id} is not an open session of this harness`);
  return { id };
}

// ───────────────────────── who may do what ─────────────────────────

type Can = "own" | "respond" | "read";
type SessionRow = { id: string; workspace_id: string; harness_id: string; uri: string };

/**
 * What the actor may do with a session, strongest first, or null.
 * own: acting as the harness whose TODO list the session sits under.
 * respond / read: a participant, as this account or as this person.
 * read: also the function asked by a live TODO that names the session, so the resolver has the context.
 */
async function standing(tx: Sql, actor: Actor, s: SessionRow): Promise<Can | null> {
  if (s.harness_id === actor.harness_id) return "own";
  const rows = await tx`
    select can from session_participants
    where session_id = ${s.id} and (until is null or until > now())
      and (account_id = ${actor.harness_id} or person_id = ${actor.person_id})`;
  if (rows.some((r: { can: string }) => r.can === "respond")) return "respond";
  if (rows.length) return "read";
  const [asked] = await tx`
    select 1 from todos t
    where t.workspace_id = ${s.workspace_id} and t.to_function = ${actor.function_id} and t.state_means <> 'void'
      and (t.about @> ${[{ session: s.id }]}::jsonb or exists (select 1 from todo_sessions ts where ts.todo_id = t.id and ts.session_id = ${s.id}))
    limit 1`;
  return asked ? "read" : null;
}

async function find(tx: Sql, actor: Actor, id: string, lock = false): Promise<SessionRow> {
  const [s] = lock
    ? await tx`select id, workspace_id, harness_id, uri from sessions where id = ${id} and workspace_id = ${actor.workspace_id} for update`
    : await tx`select id, workspace_id, harness_id, uri from sessions where id = ${id} and workspace_id = ${actor.workspace_id}`;
  if (!s) refuse(`unknown session ${id}`);
  return s as SessionRow;
}

// ───────────────────────── the transcript ─────────────────────────

/** The envelope the platform fixes around every line. `content` is the harness's own and is never read here. */
export type Line = { id: number; by: string; person?: string; device?: string; at: string; content: string };
type Author = { harness_id: string; person_id: string | null; device_id: string | null };

const partUri = (s: SessionRow, part: number) => `${s.uri}/${String(part).padStart(8, "0")}.jsonl`;

const digestOf = (contents: string[]) => new Bun.CryptoHasher("sha256").update(contents.join("\n")).digest("hex");

/**
 * Append lines as one new part object. The caller holds the session row lock
 * (find with lock), which is what keeps part and line numbers in order.
 * The object is written before the index row: if the transaction then fails,
 * the stray object is not in the index and the next append overwrites it.
 */
async function appendLines(tx: Sql, s: SessionRow, author: Author, contents: string[], when?: Date) {
  const [last] = await tx`select part, first_line + line_count as next, at from session_parts where session_id = ${s.id} order by part desc limit 1`;
  // The time is read under the session lock and never runs backwards, so lines read in id order are in time order.
  // `when` is for a line that records something already timed (a TODO's resolution): a second reading of the
  // clock would put the line and the decision it records at two different times.
  const now = when ?? (await dbNow(tx));
  const at = last && new Date(last.at) > now ? new Date(last.at) : now;
  const part = (last?.part ?? 0) + 1;
  const first = (last?.next ?? 1) as number;
  const lines: Line[] = contents.map((content, i) =>
    compact({ id: first + i, by: author.harness_id, person: author.person_id, device: author.device_id, at: at.toISOString(), content }) as Line,
  );
  const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  await putObject(partUri(s, part), body);
  await tx`
    insert into session_parts (session_id, part, first_line, line_count, bytes, by, person_id, device_id, at, digest)
    values (${s.id}, ${part}, ${first}, ${lines.length}, ${Buffer.byteLength(body)}, ${author.harness_id}, ${author.person_id}, ${author.device_id}, ${at}, ${digestOf(contents)})`;
  return { first, last: first + lines.length - 1 };
}

export const appendInput = z.object({
  id: z.string(),
  lines: z.array(z.string().max(1_000_000)).min(1).max(1000).describe("JSONL lines, in order. Each is stored as given, inside an envelope the platform adds."),
  after: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Id of the last line you know is stored (0: none). Send it with every append: if these same lines were already stored after that line, because an earlier answer never reached you, they are not stored twice and you get the ids they have."),
});

/** Append to a session of the active harness, or to one shared with the caller to respond in. */
export async function appendSession(sql: Sql, actor: Actor, raw: z.infer<typeof appendInput>) {
  const input = appendInput.parse(raw);
  return sql.begin(async (tx) => {
    const s = await find(tx, actor, input.id, true);
    const can = await standing(tx, actor, s);
    if (!can) refuse(`${s.id} is not a session of this harness and has not been shared with you`);
    if (can === "read") refuse(`${s.id} is shared with you to read only; ask its harness to share it with can: "respond"`);
    // A client that timed out cannot tell a lost request from a lost answer, and sends the batch again.
    // It says how far it knows the transcript: the same lines from the same account after that point
    // are that batch, already stored. A transcript is append-only, so storing it twice could never be undone.
    if (input.after !== undefined) {
      const [again] = await tx`
        select first_line, line_count from session_parts
        where session_id = ${s.id} and first_line > ${input.after} and by = ${actor.harness_id}
          and line_count = ${input.lines.length} and digest = ${digestOf(input.lines)}
        order by part limit 1`;
      if (again) return { id: s.id, first: again.first_line as number, last: (again.first_line + again.line_count - 1) as number, already_stored: true };
    }
    // no check on ended_at: a reply can arrive after the run that started the session has stopped
    const { first, last } = await appendLines(tx, s, actor, input.lines);
    return { id: s.id, first, last };
  });
}

export const readInput = z.object({
  id: z.string(),
  from: z.number().int().min(1).optional().describe("First line id to return. Defaults to 1."),
  limit: z.number().int().min(1).max(2000).optional().describe("Most lines to return. Defaults to 500."),
});

/** Lines in order. `next` is the line id to ask for to continue, when there is more. */
export async function readSession(sql: Sql, actor: Actor, raw: z.infer<typeof readInput>) {
  const input = readInput.parse(raw);
  const s = await find(sql, actor, input.id);
  if (!(await standing(sql, actor, s))) refuse(`${s.id} is not a session of this harness and has not been shared with you`);
  const from = input.from ?? 1;
  const limit = input.limit ?? 500;
  const parts = await sql`
    select part, first_line, line_count from session_parts
    where session_id = ${s.id} and first_line + line_count > ${from} order by part`;
  // only the parts that hold the asked-for lines are fetched
  const wanted: { part: number }[] = [];
  let covered = 0;
  let total = 0;
  for (const p of parts) {
    const here = p.first_line + p.line_count - Math.max(from, p.first_line);
    total += here;
    if (covered < limit) {
      wanted.push(p);
      covered += here;
    }
  }
  const bodies = await Promise.all(wanted.map((p) => getObject(partUri(s, p.part))));
  const lines: Line[] = [];
  for (const body of bodies)
    for (const text of body.split("\n")) {
      if (!text) continue;
      const line = JSON.parse(text) as Line;
      if (line.id >= from && lines.length < limit) lines.push(line);
    }
  return compact({ id: s.id, lines, next: total > lines.length ? from + lines.length : undefined });
}

/** The answer to a TODO that points into a session, written there as a line by the resolver, at the time of the resolution. */
export async function answerInSession(
  tx: Sql,
  actor: Actor,
  todo: { id: string; about: unknown },
  outcome: string,
  answer: string | undefined,
  at: Date,
): Promise<number | undefined> {
  const ref = (Array.isArray(todo.about) ? todo.about : []).find((a) => a && typeof a.session === "string") as { session: string; entry?: number } | undefined;
  if (!ref) return undefined;
  // the TODO is the resolver's standing to write this one line; no participant row is needed
  const s = await find(tx, actor, ref.session, true);
  const content = JSON.stringify(compact({ type: "todo_resolution", todo: todo.id, in_reply_to: ref.entry, outcome, answer }));
  return (await appendLines(tx, s, actor, [content], at)).first;
}

/**
 * A TODO may point at a session, or at one line of it, to ask for an answer
 * in place. Only the harness that owns the session can invite that way, and
 * the line has to exist.
 */
export async function checkSessionRefs(tx: Sql, actor: Actor, about: Record<string, unknown>[]) {
  const refs = about.filter((a) => a.session !== undefined || a.entry !== undefined);
  if (!refs.length) return;
  if (refs.length > 1) refuse("a TODO can point into one session only, since its answer is written to one place");
  const { session, entry } = refs[0]!;
  if (typeof session !== "string") refuse('an "entry" in about needs the "session" it is a line of');
  const s = await find(tx, actor, session as string);
  if (s.harness_id !== actor.harness_id) refuse(`${s.id} belongs to another harness's TODO list; only that harness can ask for an answer in it`);
  if (entry === undefined) return;
  if (!Number.isInteger(entry) || (entry as number) < 1) refuse('"entry" is a line id: a whole number from 1');
  const [last] = await tx`select coalesce(max(first_line + line_count - 1), 0)::int as n from session_parts where session_id = ${s.id}`;
  if ((entry as number) > last.n) refuse(`${s.id} has no line ${entry}; it has ${last.n}`);
}

// ───────────────────────── listing ─────────────────────────

const listed = (r: any) =>
  compact({
    id: r.id,
    harness: r.harness_id,
    uri: r.uri,
    device: r.device_id,
    started_by: r.started_by,
    person: r.person_id,
    started_at: iso(r.started_at),
    ended_at: iso(r.ended_at),
    lines: r.lines,
    todos: some(r.todos),
    can: r.can,
  });

/** Sessions under the active harness's TODO list, and those shared with the caller. */
export async function listSessions(sql: Sql, actor: Actor, open_only = false) {
  // one after the other: Bun's pool can stall when queries run side by side next to open transactions
  const own = await sql`
      select s.*,
        (select coalesce(max(first_line + line_count - 1), 0)::int from session_parts sp where sp.session_id = s.id) as lines,
        array(select todo_id from todo_sessions ts where ts.session_id = s.id order by todo_id) as todos from sessions s
      where s.harness_id = ${actor.harness_id} and s.workspace_id = ${actor.workspace_id} and (${!open_only} or s.ended_at is null)
      order by s.started_at desc, s.id desc limit 200`;
  const shared = await sql`
      select s.*,
        (select coalesce(max(first_line + line_count - 1), 0)::int from session_parts sp where sp.session_id = s.id) as lines,
        array(select todo_id from todo_sessions ts where ts.session_id = s.id order by todo_id) as todos,
        (select case when bool_or(p.can = 'respond') then 'respond' else 'read' end from session_participants p
         where p.session_id = s.id and (p.until is null or p.until > now())
           and (p.account_id = ${actor.harness_id} or p.person_id = ${actor.person_id})) as can
      from sessions s
      where s.workspace_id = ${actor.workspace_id} and s.harness_id <> ${actor.harness_id} and (${!open_only} or s.ended_at is null)
        and exists (select 1 from session_participants p
                    where p.session_id = s.id and (p.until is null or p.until > now())
                      and (p.account_id = ${actor.harness_id} or p.person_id = ${actor.person_id}))
      order by s.started_at desc, s.id desc limit 200`;
  return { own: own.map(listed), shared: shared.map(listed) };
}

// ───────────────────────── sharing ─────────────────────────

const participant = (p: any) =>
  compact({ account: p.account_id, person: p.person_id, can: p.can, invited_by: p.invited_by, invited_by_person: p.invited_by_person, at: iso(p.at), until: iso(p.until) });

const whom = {
  id: z.string(),
  account: z.string().optional().describe("A harness: anyone acting as it takes part. Give this or person."),
  person: z.string().optional().describe("A person: they take part whichever harness they have active. Give this or account."),
};
export const shareInput = z.object({
  ...whom,
  can: z.enum(["read", "respond"]).describe("read: see the lines. respond: also append lines, recorded under their own account."),
  until: z.string().datetime({ offset: true }).optional().describe("When the share ends. Left out, it lasts until unshared."),
});
export const unshareInput = z.object(whom);
type Whom = z.infer<typeof unshareInput>;

/** As the owning harness, find the session and the participant row named, locked. */
async function ownedForSharing(tx: Sql, actor: Actor, input: Whom) {
  if (!input.account === !input.person) refuse("name an account or a person, one of the two");
  const s = await find(tx, actor, input.id, true);
  if (s.harness_id !== actor.harness_id) refuse(`${s.id} belongs to another harness's TODO list; only that harness can change who it is shared with`);
  const [row] = input.account
    ? await tx`select * from session_participants where session_id = ${s.id} and account_id = ${input.account}`
    : await tx`select * from session_participants where session_id = ${s.id} and person_id = ${input.person!}`;
  return { s, row };
}

const shareState = (p: any) => (p ? compact({ can: p.can, until: iso(p.until) }) : null);

/** Share a session of the active harness. Sharing again changes what the participant can do, or for how long. */
export async function shareSession(sql: Sql, actor: Actor, raw: z.infer<typeof shareInput>) {
  const input = shareInput.parse(raw);
  const until = input.until ? new Date(input.until) : null;
  if (until && until <= new Date()) refuse('"until" is in the past; use session_unshare to end a share');
  return sql.begin(async (tx) => {
    const { s, row } = await ownedForSharing(tx, actor, input);
    if (input.account) {
      if (input.account === s.harness_id) refuse(`${s.id} already belongs to ${input.account}`);
      const [h] = await tx`select 1 from harnesses where id = ${input.account} and workspace_id = ${actor.workspace_id} and revoked_at is null`;
      if (!h) refuse(`unknown or revoked account ${input.account}`);
    } else {
      const [p] = await tx`select 1 from people where id = ${input.person!} and workspace_id = ${actor.workspace_id}`;
      if (!p) refuse(`unknown person ${input.person}`);
    }
    const [now] = row
      ? await tx`
          update session_participants set can = ${input.can}, until = ${until}, invited_by = ${actor.harness_id}, invited_by_person = ${actor.person_id}, at = now()
          where id = ${row.id} returning *`
      : await tx`
          insert into session_participants (session_id, account_id, person_id, can, invited_by, invited_by_person, until)
          values (${s.id}, ${input.account ?? null}, ${input.person ?? null}, ${input.can}, ${actor.harness_id}, ${actor.person_id}, ${until})
          returning *`;
    await recordChange(tx, {
      workspace_id: actor.workspace_id,
      by: actor.harness_id,
      entity: s.id,
      field: `participants.${input.account ?? input.person}`,
      from: shareState(row),
      to: shareState(now),
    });
    return { id: s.id, participants: await participants(tx, s.id) };
  });
}

export async function unshareSession(sql: Sql, actor: Actor, raw: z.infer<typeof unshareInput>) {
  const input = unshareInput.parse(raw);
  return sql.begin(async (tx) => {
    const { s, row } = await ownedForSharing(tx, actor, input);
    if (!row) refuse(`${s.id} is not shared with ${input.account ?? input.person}`);
    await tx`delete from session_participants where id = ${row.id}`;
    // the row goes; that it was there, and who ended it, stays in the version history
    await recordChange(tx, {
      workspace_id: actor.workspace_id,
      by: actor.harness_id,
      entity: s.id,
      field: `participants.${input.account ?? input.person}`,
      from: shareState(row),
      to: null,
    });
    return { id: s.id, participants: await participants(tx, s.id) };
  });
}

async function participants(tx: Sql, session_id: string) {
  const rows = await tx`select * from session_participants where session_id = ${session_id} order by id`;
  return rows.map(participant);
}

// ───────────────────────── export ─────────────────────────

/** Every session of a workspace in the schema's shape, with the harness whose TODO list it sits under. */
export async function exportSessions(sql: Sql, workspace_id: string): Promise<{ harness_id: string; session: Record<string, unknown> }[]> {
  // one query, not two side by side: the export already runs this next to seven others
  const sessions = await sql`
    select s.*, coalesce((
      select jsonb_agg(jsonb_build_object(
        'account_id', p.account_id, 'person_id', p.person_id, 'can', p.can, 'invited_by', p.invited_by,
        'at', p.at, 'until', p.until, 'current', p.until is null or p.until > now()) order by p.id)
      from session_participants p where p.session_id = s.id), '[]'::jsonb) as shares
    from sessions s where s.workspace_id = ${workspace_id} order by s.started_at, s.id`;
  return sessions.map((s: any) => {
    const mine = s.shares as any[];
    return {
      harness_id: s.harness_id as string,
      session: compact({
        id: s.id,
        uri: s.uri,
        device: { id: s.device_id },
        started_by: s.started_by,
        person: s.person_id,
        redacted: s.redacted,
        // everyone a share lets read right now; a share that has run out stays in participants only
        visible_to: mine.filter((p: any) => p.current).map((p: any) => p.account_id ?? p.person_id),
        participants: some(mine.map((p: any) => compact({ account: p.account_id, person: p.person_id, can: p.can, invited_by: p.invited_by, at: iso(p.at), until: iso(p.until) }))),
        started_at: iso(s.started_at),
        ended_at: iso(s.ended_at),
      }),
    };
  });
}
