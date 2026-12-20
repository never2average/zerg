// Identity plane: who is calling, on which device, acting as which harness.
import { recordChange, type Sql } from "@zerg/db";

export type Actor = {
  workspace_id: string;
  key_id: string;
  /** The account every action is recorded under: the harness in use. */
  harness_id: string;
  function_id: string;
  /** The human using the harness; null for a background agent. */
  person_id: string | null;
  device_id: string | null;
};

export class IdentityError extends Error {}

const hash = (secret: string) => new Bun.CryptoHasher("sha256").update(secret).digest("hex");

/**
 * Issue a key. Give person + device for a human (they act as their active
 * harness), or harness for a background agent. The secret is returned once.
 * A revoked device gets no new keys.
 */
export async function issueKey(
  sql: Sql,
  k: { workspace_id: string; person_id?: string; device_id?: string; harness_id?: string; expires_at?: Date },
): Promise<{ key_id: string; token: string }> {
  if (k.device_id) {
    const [device] = await sql`select revoked_at from devices where id = ${k.device_id} and workspace_id = ${k.workspace_id}`;
    if (!device) throw new IdentityError(`unknown device ${k.device_id}`);
    if (device.revoked_at) throw new IdentityError(`${k.device_id} is revoked, and a revoked device gets no new keys`);
  }
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const [row] = await sql`
    insert into api_keys (workspace_id, person_id, device_id, harness_id, secret_hash, expires_at)
    values (${k.workspace_id}, ${k.person_id ?? null}, ${k.device_id ?? null}, ${k.harness_id ?? null}, ${hash(secret)}, ${k.expires_at ?? null})
    returning key_id`;
  return { key_id: row.key_id, token: `zk_${row.key_id}_${secret}` };
}

export async function revokeKey(sql: Sql, key_id: string) {
  await sql`update api_keys set revoked_at = now() where key_id = ${key_id} and revoked_at is null`;
}

/** True unless the harness, or any harness up its delegation chain, is revoked. */
export async function hasAuthority(sql: Sql, harness_id: string): Promise<boolean> {
  const [row] = await sql`
    with recursive chain as (
      select id, delegated_by, revoked_at, 1 as depth from harnesses where id = ${harness_id}
      union all
      select h.id, h.delegated_by, h.revoked_at, c.depth + 1
      from harnesses h join chain c on h.id = c.delegated_by where c.depth < 50
    )
    select count(*)::int as n, count(*) filter (where revoked_at is not null and revoked_at <= now())::int as revoked from chain`;
  return row.n > 0 && row.revoked === 0;
}

/** May this person make this harness their active one? */
export async function canPlay(sql: Sql, person_id: string, harness_id: string): Promise<boolean> {
  const [row] = await sql`
    select
      h.person_id = ${person_id} as own,
      exists (select 1 from harness_players where harness_id = h.id) as has_list,
      exists (select 1 from harness_players where harness_id = h.id and person_id = ${person_id}) as listed,
      exists (
        select 1 from function_members m
        where m.function_id = h.function_id and m.person_id = ${person_id}
          and (m.member_from is null or m.member_from <= now())
          and (m.member_until is null or m.member_until > now())
      ) as member
    from harnesses h where h.id = ${harness_id} and h.revoked_at is null`;
  if (!row) return false;
  if (row.own) return true;
  return row.has_list ? row.listed : row.member;
}

/**
 * Make a person's stored active harness one they may use, inside the caller's
 * transaction. "They must be one of its players": when they no longer are (a
 * membership ended, they were taken off the players, the harness or one up its
 * delegation chain was revoked) they are moved back to their own harness, and
 * the move is recorded. With no harness of their own left, they have none.
 */
export async function settleActiveHarness(
  tx: Sql,
  workspace_id: string,
  person_id: string,
  record: { by?: string; cause?: string } = {},
): Promise<{ active: string | null; moved_from?: string }> {
  const [person] = await tx`select active_harness from people where id = ${person_id} and workspace_id = ${workspace_id} for update`;
  const active: string | null = person?.active_harness ?? null;
  if (!active) return { active: null };
  if ((await canPlay(tx, person_id, active)) && (await hasAuthority(tx, active))) return { active };
  let fallback: string | null = null;
  for (const own of await tx`select id from harnesses where person_id = ${person_id} and revoked_at is null order by created_at, id`)
    if (await hasAuthority(tx, own.id)) {
      fallback = own.id;
      break;
    }
  await tx`update people set active_harness = ${fallback} where id = ${person_id}`;
  await recordChange(tx, {
    workspace_id,
    // nobody asked for this move: it follows from what ended, so the harness left behind is its cause
    by: record.by ?? fallback ?? active,
    entity: person_id,
    field: "active_harness",
    from: active,
    to: fallback,
    cause: record.cause ?? active,
  });
  return { active: fallback, moved_from: active };
}

/** Resolve a bearer token to the actor, or throw IdentityError. */
export async function authenticate(sql: Sql, token: string | null | undefined): Promise<Actor> {
  const m = /^zk_([A-Z]+-\d+)_(.+)$/.exec(token ?? "");
  if (!m) throw new IdentityError("missing or malformed key");
  // a key on a revoked device is a revoked key, whenever it was issued
  const [key] = await sql`
    select k.key_id, k.workspace_id, k.person_id, k.device_id, k.harness_id, k.secret_hash, p.active_harness
    from api_keys k left join people p on p.id = k.person_id left join devices d on d.id = k.device_id
    where k.key_id = ${m[1]} and k.revoked_at is null and (k.expires_at is null or k.expires_at > now())
      and d.revoked_at is null`;
  if (!key) throw new IdentityError("unknown, expired or revoked key");
  const given = Buffer.from(hash(m[2]!));
  const stored = Buffer.from(key.secret_hash as string);
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) throw new IdentityError("unknown, expired or revoked key");

  let harness_id: string | null = key.harness_id ?? key.active_harness;
  if (key.person_id) {
    // Checked on every request, not only when someone switches: a membership ends by date,
    // or a harness is revoked, with no call from this person in between. Whoever may no
    // longer use their active harness acts as their own from here on.
    const usable = !!harness_id && (await canPlay(sql, key.person_id, harness_id)) && (await hasAuthority(sql, harness_id));
    if (!usable) {
      const had = harness_id;
      harness_id = (await sql.begin((tx) => settleActiveHarness(tx, key.workspace_id, key.person_id))).active;
      if (!harness_id)
        throw new IdentityError(
          had
            ? `you may no longer use ${had}, and you have no harness of your own to fall back to: ask a workspace admin to set one (person_set_harness)`
            : "no active harness: ask a workspace admin to set one (person_set_harness)",
        );
    }
  } else if (!harness_id || !(await hasAuthority(sql, harness_id))) throw new IdentityError("this harness has been revoked");

  const [h] = await sql`select function_id from harnesses where id = ${harness_id}`;
  await sql`update api_keys set last_used_at = now() where key_id = ${key.key_id}`;
  return {
    workspace_id: key.workspace_id,
    key_id: key.key_id,
    harness_id: harness_id!,
    function_id: h.function_id,
    person_id: key.person_id,
    device_id: key.device_id,
  };
}

/** Switch a person's active harness to an existing one from the library. */
export async function switchHarness(sql: Sql, actor: { workspace_id: string; person_id: string | null }, harness_id: string) {
  if (!actor.person_id) throw new IdentityError("only a person can switch harness");
  const person_id = actor.person_id;
  await sql.begin(async (tx) => {
    // The checks and the write are one step. Locks are taken in the order the admin tools take
    // them (harness, function, person), and conflict with harness_revoke and harness_set_players
    // (the harness row) and with member_set and member_end (the function row): none of them can
    // commit between the check below and the write, which would leave the person on a harness
    // that is no longer theirs to use.
    const [target] = await tx`select id, function_id from harnesses where id = ${harness_id} and workspace_id = ${actor.workspace_id} for share`;
    if (!target) throw new IdentityError("you are not a player of that harness");
    await tx`select 1 from functions where id = ${target.function_id} for share`;
    const [before] = await tx`select active_harness from people where id = ${person_id} and workspace_id = ${actor.workspace_id} for update`;
    if (!before || !(await canPlay(tx, person_id, harness_id))) throw new IdentityError("you are not a player of that harness");
    if (!(await hasAuthority(tx, harness_id))) throw new IdentityError("that harness has been revoked");
    if (before.active_harness === harness_id) return;
    await tx`update people set active_harness = ${harness_id} where id = ${person_id}`;
    await recordChange(tx, {
      workspace_id: actor.workspace_id,
      by: harness_id,
      entity: person_id,
      field: "active_harness",
      from: before.active_harness,
      to: harness_id,
    });
  });
}
