// Setting up and running a company over MCP, so nobody needs database access.
//
// Three kinds of caller are allowed to change things here:
//   - a workspace admin (people.workspace_admin) sets up the company itself:
//     functions, people, membership, the harness library, devices and keys;
//   - a current member of a function, acting as one of that function's
//     harnesses, manages what the function owns: resources, context, approval
//     rules, measures, optimized workflows, its enums and its schedules;
//   - a person manages their own devices and keys.
// Being an admin does not let anyone edit what a function owns: the one
// exception is moving a resource to another function, which only an admin can do.
//
// Every change is written to the change history (recordChange).
import { z } from "zod";
import { Cron } from "croner";
import { recordChange } from "@zerg/db";
import { canPlay, hasAuthority, settleActiveHarness } from "@zerg/identity";
import { type Actor, type EnumValue, type Sql, ENUM, actsFor, checkEnums, compact, dbNow, isCurrentMember, isDateTime, iso, refuse, requireMember } from "./common";
import { readEnums, readFunction } from "./company";
import { enrolDevice, insertPerson } from "./setup";
import type { Tool } from "./tools";

const enumValue = z.object({ enum: z.string().min(1), value: z.string().min(1) }).strict();
const amount = z.object({ quantity: z.number().min(0), unit: enumValue }).strict();
const when = z.string().refine(isDateTime, "must be a date-time with its offset, e.g. 2027-01-31T00:00:00Z");
const MEANS = ["pending", "held", "positive", "negative", "void"] as const;

/** A tool whose whole body runs in one transaction, so a refusal leaves nothing behind. */
function tool<S extends z.ZodType>(
  name: string,
  description: string,
  input: S,
  run: (tx: Sql, actor: Actor, a: z.infer<S>) => Promise<unknown>,
  readOnly = false,
): Tool {
  return { name, description, input, readOnly, run: (sql, actor, args) => sql.begin((tx) => run(tx, actor, input.parse(args ?? {}))) };
}

/** jsonb comes back with its keys reordered, so values are compared key-order blind. */
const canon = (v: unknown): string =>
  v === null || v === undefined
    ? "null"
    : Array.isArray(v)
      ? `[${v.map(canon).join(",")}]`
      : typeof v === "object"
        ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`
        : JSON.stringify(v);
const same = (a: unknown, b: unknown) => canon(a) === canon(b);

const changer = (tx: Sql, actor: Actor) => (entity: string, field: string, from: unknown, to: unknown, cause?: string) =>
  recordChange(tx, { workspace_id: actor.workspace_id, by: actor.harness_id, entity, field, from, to, cause });

// ───────────────────────── who may do what ───────────────────────────────────

async function isAdmin(tx: Sql, actor: Actor): Promise<boolean> {
  if (!actor.person_id) return false; // a background agent is never an admin
  const [p] = await tx`select workspace_admin from people where id = ${actor.person_id}`;
  return !!p?.workspace_admin;
}

async function requireAdmin(tx: Sql, actor: Actor, what: string) {
  if (!(await isAdmin(tx, actor))) refuse(`only a workspace admin can ${what}; admin_list shows who to ask`);
}

// ───────────────────────── lookups that refuse ───────────────────────────────

async function functionRow(tx: Sql, ws: string, id: string, lock = false) {
  const [f] = lock
    ? await tx`select * from functions where id = ${id} and workspace_id = ${ws} for update`
    : await tx`select * from functions where id = ${id} and workspace_id = ${ws}`;
  if (!f) refuse(`unknown function ${id}`);
  return f;
}

async function personRow(tx: Sql, ws: string, id: string, lock = false) {
  const [p] = lock
    ? await tx`select * from people where id = ${id} and workspace_id = ${ws} for update`
    : await tx`select * from people where id = ${id} and workspace_id = ${ws}`;
  if (!p) refuse(`unknown person ${id}`);
  return p;
}

async function harnessRow(tx: Sql, ws: string, id: string) {
  const [h] = await tx`select * from harnesses where id = ${id} and workspace_id = ${ws} for update`;
  if (!h) refuse(`unknown harness ${id}`);
  return h;
}

async function peopleExist(tx: Sql, ws: string, ids: string[], what: string) {
  if (!ids.length) return;
  const rows = await tx`select id from people where workspace_id = ${ws} and id in ${tx(ids)}`;
  const found = new Set(rows.map((r: { id: string }) => r.id));
  const missing = ids.filter((i) => !found.has(i));
  if (missing.length) refuse(`${what} must be people in this workspace; unknown: ${missing.join(", ")}`);
}

async function artifactExists(tx: Sql, ws: string, id: string | null | undefined) {
  if (!id) return;
  const [a] = await tx`select 1 from artifacts where id = ${id} and workspace_id = ${ws}`;
  if (!a) refuse(`unknown artifact ${id}`);
}

const memberShape = (m: any) => compact({ person: m.person_id as string, role: m.role, from: iso(m.member_from), until: iso(m.member_until) });

// ───────────────────────── active harnesses ──────────────────────────────────

/**
 * People whose active harness they may no longer use would be locked out: a
 * key without a usable active harness cannot even call harness_switch. Move
 * each of them back to their own harness, if they still have one that works.
 * The same rule identity applies when a person's key is next used
 * (settleActiveHarness), run here at once for everyone the change touches.
 */
async function moveOffUnusable(tx: Sql, actor: Actor, harness_ids: string[], cause: string) {
  if (!harness_ids.length) return [];
  const moved: { person: string; active_harness: string | null }[] = [];
  const people = await tx`select id from people where workspace_id = ${actor.workspace_id} and active_harness in ${tx(harness_ids)} order by id for update`;
  for (const p of people) {
    const settled = await settleActiveHarness(tx, actor.workspace_id, p.id, { by: actor.harness_id, cause });
    if (settled.moved_from) moved.push({ person: p.id, active_harness: settled.active });
  }
  return moved;
}

/** The shared harnesses of a function: the ones a membership of it is what lets a person use. */
const sharedHarnesses = async (tx: Sql, function_id: string) =>
  (await tx`select id from harnesses where function_id = ${function_id} and person_id is null`).map((h: { id: string }) => h.id as string);

// ───────────────────────── 1. workspace administration ───────────────────────

const functionCreate = tool(
  "function_create",
  "Admin only. Create a function. It starts with no members and owns nothing; add people with person_add or member_set.",
  z.object({ name: z.string().min(1), escalates_to: z.string().optional().describe("Person who breaks a deadlock between this function and another.") }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "create a function");
    const ws = actor.workspace_id;
    const [taken] = await tx`select id from functions where workspace_id = ${ws} and name = ${a.name}`;
    if (taken) refuse(`there is already a function called "${a.name}" (${taken.id})`);
    if (a.escalates_to) await personRow(tx, ws, a.escalates_to);
    const [f] = await tx`insert into functions (workspace_id, name, escalates_to) values (${ws}, ${a.name}, ${a.escalates_to ?? null}) returning *`;
    await changer(tx, actor)(f.id, "created", null, compact({ name: a.name, escalates_to: a.escalates_to }));
    return readFunction(tx, f);
  },
);

const functionUpdate = tool(
  "function_update",
  "Admin only. Rename a function or set who it escalates to (a person; null clears it).",
  z.object({ function: z.string(), name: z.string().min(1).optional(), escalates_to: z.string().nullable().optional() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "rename a function or set who it escalates to");
    const ws = actor.workspace_id;
    const f = await functionRow(tx, ws, a.function, true);
    const change = changer(tx, actor);
    if (a.name !== undefined && a.name !== f.name) {
      const [taken] = await tx`select id from functions where workspace_id = ${ws} and name = ${a.name}`;
      if (taken) refuse(`there is already a function called "${a.name}" (${taken.id})`);
      await tx`update functions set name = ${a.name} where id = ${f.id}`;
      await change(f.id, "name", f.name, a.name);
    }
    if (a.escalates_to !== undefined && a.escalates_to !== f.escalates_to) {
      if (a.escalates_to) await personRow(tx, ws, a.escalates_to);
      await tx`update functions set escalates_to = ${a.escalates_to} where id = ${f.id}`;
      await change(f.id, "escalates_to", f.escalates_to, a.escalates_to);
    }
    return readFunction(tx, await functionRow(tx, ws, f.id));
  },
);

const personAdd = tool(
  "person_add",
  "Admin only. Add a person to the company: they become a member of the function and get their own harness there, made active. Enrol a device for them with device_enrol so they can connect.",
  z.object({ name: z.string().min(1), email: z.string().email().optional(), function: z.string(), role: enumValue.optional(), from: when.optional().describe("Start of the membership. Default: now.") }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "add a person");
    const ws = actor.workspace_id;
    await functionRow(tx, ws, a.function);
    await checkEnums(tx, ws, [a.role]);
    if (a.email) {
      const [taken] = await tx`select id from people where workspace_id = ${ws} and lower(email) = lower(${a.email})`;
      if (taken) refuse(`${taken.id} already has the email ${a.email}`);
    }
    const p = await insertPerson(tx, ws, { name: a.name, email: a.email, function_id: a.function, role: a.role, from: a.from });
    const change = changer(tx, actor);
    await change(p.person_id, "created", null, compact({ name: a.name, email: a.email }));
    await change(a.function, `members.${p.person_id}`, null, compact({ person: p.person_id, role: a.role, from: iso(p.member_from) }));
    await change(p.harness_id, "created", null, { name: p.harness_name, function: a.function, person: p.person_id });
    await change(p.person_id, "active_harness", null, p.harness_id);
    return { person_id: p.person_id, harness_id: p.harness_id, function: a.function };
  },
);

const personSetHarness = tool(
  "person_set_harness",
  "Admin only. Set a person's active harness, for someone left without a usable one (they cannot call harness_switch themselves). The person must be allowed to use that harness.",
  z.object({ person: z.string(), harness: z.string() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "set another person's active harness");
    const ws = actor.workspace_id;
    const p = await personRow(tx, ws, a.person, true);
    const h = await harnessRow(tx, ws, a.harness);
    if (!(await canPlay(tx, p.id, h.id))) refuse(`${p.id} is not a player of ${h.id}; add them with harness_set_players or member_set first`);
    if (!(await hasAuthority(tx, h.id))) refuse(`${h.id} has been revoked, or was delegated by a harness that has`);
    if (p.active_harness !== h.id) {
      await tx`update people set active_harness = ${h.id} where id = ${p.id}`;
      await changer(tx, actor)(p.id, "active_harness", p.active_harness, h.id);
    }
    return { person: p.id, active_harness: h.id };
  },
);

const memberSet = tool(
  "member_set",
  "Admin only. Make a person a member of a function, or change the role or dates of a membership. Without `until` the membership is open-ended.",
  z.object({ function: z.string(), person: z.string(), role: enumValue.nullable().optional(), from: when.optional().describe("Default: now for a new membership, unchanged for a current one."), until: when.optional() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "change who is a member of a function");
    const ws = actor.workspace_id;
    const f = await functionRow(tx, ws, a.function, true);
    await personRow(tx, ws, a.person);
    await checkEnums(tx, ws, [a.role]);
    const [cur] = await tx`select * from function_members where function_id = ${f.id} and person_id = ${a.person}`;
    // the database's clock: "is a current member" is decided there, against these same dates
    const now = await dbNow(tx);
    const running = cur && (!cur.member_until || new Date(cur.member_until) > now);
    const from = new Date(a.from ?? (running && cur.member_from ? cur.member_from : now));
    const until = a.until ? new Date(a.until) : null;
    if (until && until <= from) refuse("`until` must be later than `from`");
    const role = a.role === undefined ? (cur?.role ?? null) : a.role;
    const [row] = await tx`
      insert into function_members (function_id, person_id, role, member_from, member_until)
      values (${f.id}, ${a.person}, ${role}::jsonb, ${from}, ${until})
      on conflict (function_id, person_id) do update set role = excluded.role, member_from = excluded.member_from, member_until = excluded.member_until
      returning *`;
    if (!cur || !same(memberShape(cur), memberShape(row))) await changer(tx, actor)(f.id, `members.${a.person}`, cur ? memberShape(cur) : null, memberShape(row));
    // new dates can end a membership as surely as member_end does: a start moved into the future, an end already passed
    const moved = await moveOffUnusable(tx, actor, await sharedHarnesses(tx, f.id), f.id);
    return compact({ function: f.id, ...memberShape(row), moved: moved.length ? moved : undefined });
  },
);

const memberEnd = tool(
  "member_end",
  "Admin only. End a person's membership of a function, now or at a given time. Their own harness in that function keeps working until it is revoked with harness_revoke.",
  z.object({ function: z.string(), person: z.string(), until: when.optional().describe("Default: now.") }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "end a membership");
    const ws = actor.workspace_id;
    const f = await functionRow(tx, ws, a.function, true);
    const [cur] = await tx`select * from function_members where function_id = ${f.id} and person_id = ${a.person}`;
    if (!cur) refuse(`${a.person} is not a member of ${f.id}`);
    const now = await dbNow(tx);
    if (cur.member_until && new Date(cur.member_until) <= now) refuse(`${a.person}'s membership of ${f.id} already ended on ${iso(cur.member_until)}`);
    const until = new Date(a.until ?? now);
    if (cur.member_from && until < new Date(cur.member_from)) refuse("a membership cannot end before it starts");
    const [row] = await tx`update function_members set member_until = ${until} where function_id = ${f.id} and person_id = ${a.person} returning *`;
    await changer(tx, actor)(f.id, `members.${a.person}`, memberShape(cur), memberShape(row));
    // if it has ended already, a shared harness of the function may no longer be theirs to use
    const moved = await moveOffUnusable(tx, actor, await sharedHarnesses(tx, f.id), f.id);
    return compact({ function: f.id, ...memberShape(row), moved: moved.length ? moved : undefined });
  },
);

const adminSet = tool(
  "admin_set",
  "Admin only. Grant (admin: true) or revoke (admin: false) workspace admin for a person. The last admin cannot be revoked.",
  z.object({ person: z.string(), admin: z.boolean() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "grant or revoke admin");
    const ws = actor.workspace_id;
    // one at a time per workspace, so two revocations cannot each leave the other as "the last admin"
    await tx`select 1 from workspaces where id = ${ws} for update`;
    const p = await personRow(tx, ws, a.person, true);
    if (p.workspace_admin !== a.admin) {
      if (!a.admin) {
        const [{ n }] = await tx`select count(*)::int as n from people where workspace_id = ${ws} and workspace_admin`;
        if (n <= 1) refuse("this is the last workspace admin; grant admin to someone else first");
      }
      await tx`update people set workspace_admin = ${a.admin} where id = ${p.id}`;
      await changer(tx, actor)(p.id, "admin", p.workspace_admin, a.admin);
    }
    return { person: p.id, admin: a.admin };
  },
);

const adminList = tool(
  "admin_list",
  "The workspace admins: the people who can create functions, add people, manage the harness library and enrol devices.",
  z.object({}),
  async (tx, actor) => tx`select id, name from people where workspace_id = ${actor.workspace_id} and workspace_admin order by name, id`,
  true,
);

const harnessCreate = tool(
  "harness_create",
  "Admin only. Add a harness to the library, acting within one function. Without `players` every current member of the function may switch to it. " +
    "The same harness serves the compute area: give it a schedule (schedule_create) to run it as a background agent, or a key of its own (device_enrol with `harness`) for a machine you host.",
  z.object({
    name: z.string().min(1),
    function: z.string(),
    description: z.string().optional(),
    kind: z.string().min(1).optional().describe("Name of the connecting harness; opaque to the platform. Default: pi."),
    players: z.array(z.string()).optional().describe("People who may make it their active harness."),
    delegated_by: z.string().optional().describe("Harness that delegates to this one. This harness loses its authority when that one is revoked."),
  }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "add a harness to the library");
    const ws = actor.workspace_id;
    await functionRow(tx, ws, a.function);
    const players = [...new Set(a.players ?? [])];
    await peopleExist(tx, ws, players, "players");
    if (a.delegated_by) {
      await harnessRow(tx, ws, a.delegated_by);
      if (!(await hasAuthority(tx, a.delegated_by))) refuse(`${a.delegated_by} has no authority to delegate: it, or a harness up its chain, is revoked`);
    }
    const [h] = await tx`
      insert into harnesses (workspace_id, function_id, name, description, kind, delegated_by)
      values (${ws}, ${a.function}, ${a.name}, ${a.description ?? null}, ${a.kind ?? "pi"}, ${a.delegated_by ?? null}) returning id, kind`;
    for (const p of players) await tx`insert into harness_players (harness_id, person_id) values (${h.id}, ${p})`;
    await changer(tx, actor)(h.id, "created", null, compact({ name: a.name, function: a.function, description: a.description, harness: h.kind, players: players.length ? players.sort() : undefined, delegated_by: a.delegated_by }));
    return compact({ id: h.id as string, name: a.name, function: a.function, players: players.length ? players : undefined, delegated_by: a.delegated_by });
  },
);

const harnessSetPlayers = tool(
  "harness_set_players",
  "Admin only. Set who may make a shared harness their active one. An empty list means every current member of its function. Anyone using it who is no longer a player is moved back to their own harness.",
  z.object({ harness: z.string(), players: z.array(z.string()) }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "set a harness's players");
    const ws = actor.workspace_id;
    const h = await harnessRow(tx, ws, a.harness);
    if (h.person_id) refuse(`${h.id} is ${h.person_id}'s own harness; only a shared harness has players`);
    const players = [...new Set(a.players)].sort();
    await peopleExist(tx, ws, players, "players");
    const before = (await tx`select person_id from harness_players where harness_id = ${h.id} order by person_id`).map((r: { person_id: string }) => r.person_id);
    let moved: unknown[] = [];
    if (!same(before, players)) {
      await tx`delete from harness_players where harness_id = ${h.id}`;
      for (const p of players) await tx`insert into harness_players (harness_id, person_id) values (${h.id}, ${p})`;
      await changer(tx, actor)(h.id, "players", before, players);
      moved = await moveOffUnusable(tx, actor, [h.id], h.id);
    }
    return compact({ harness: h.id as string, players, moved: moved.length ? moved : undefined });
  },
);

const harnessRevoke = tool(
  "harness_revoke",
  "Admin only. Revoke a harness: it, and every harness it delegated to, can no longer act, and its own keys stop working. Its TODO list and sessions are kept. People using it are moved back to their own harness.",
  z.object({ harness: z.string() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "revoke a harness");
    const ws = actor.workspace_id;
    const h = await harnessRow(tx, ws, a.harness);
    if (h.revoked_at) refuse(`${h.id} was already revoked on ${iso(h.revoked_at)}`);
    if (h.id === actor.harness_id) refuse("you are acting as this harness; switch to another one (harness_switch) before revoking it");
    const change = changer(tx, actor);
    const [row] = await tx`update harnesses set revoked_at = now() where id = ${h.id} returning revoked_at`;
    await change(h.id, "revoked_at", null, iso(row.revoked_at));
    for (const k of await tx`update api_keys set revoked_at = now() where harness_id = ${h.id} and revoked_at is null returning key_id`)
      await change(k.key_id, "revoked_at", null, iso(row.revoked_at), h.id);
    // everything down the delegation chain has lost its authority too
    const chain = await tx`
      with recursive down as (
        select id, 1 as depth from harnesses where id = ${h.id}
        union all
        select c.id, d.depth + 1 from harnesses c join down d on c.delegated_by = d.id where d.depth < 50
      ) select distinct id from down`;
    const ids = chain.map((r: { id: string }) => r.id);
    const moved = await moveOffUnusable(tx, actor, ids, h.id);
    return compact({ harness: h.id as string, revoked_at: iso(row.revoked_at), without_authority: ids.filter((i: string) => i !== h.id), moved: moved.length ? moved : undefined });
  },
);

const harnessSetDelegation = tool(
  "harness_set_delegation",
  "Admin only. Say which harness delegates to this one (null: none). A delegate's authority ends when its delegator, or any harness further up, is revoked.",
  z.object({ harness: z.string(), delegated_by: z.string().nullable() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "set delegation");
    const ws = actor.workspace_id;
    const h = await harnessRow(tx, ws, a.harness);
    if (a.delegated_by === h.delegated_by) return { harness: h.id, delegated_by: h.delegated_by };
    if (a.delegated_by) {
      await harnessRow(tx, ws, a.delegated_by);
      const [loop] = await tx`
        with recursive up as (
          select id, delegated_by, 1 as depth from harnesses where id = ${a.delegated_by}
          union all
          select p.id, p.delegated_by, u.depth + 1 from harnesses p join up u on p.id = u.delegated_by where u.depth < 50
        ) select 1 from up where id = ${h.id}`;
      if (loop) refuse(`${a.delegated_by} is ${h.id} itself or already gets its authority from it; delegation cannot go in a circle`);
      if (!(await hasAuthority(tx, a.delegated_by))) refuse(`${a.delegated_by} has no authority to delegate: it, or a harness up its chain, is revoked`);
    }
    await tx`update harnesses set delegated_by = ${a.delegated_by} where id = ${h.id}`;
    await changer(tx, actor)(h.id, "delegated_by", h.delegated_by, a.delegated_by);
    return { harness: h.id, delegated_by: a.delegated_by };
  },
);

const deviceEnrol = tool(
  "device_enrol",
  "Admin only. Enrol a device and issue the key it connects with. Give `person` for someone's laptop or phone (the key acts as their active harness), " +
    "or `harness` for a machine that runs a shared harness as a background agent. The token is returned once and never stored: pass it on now.",
  z.object({
    person: z.string().optional(),
    harness: z.string().optional(),
    label: z.string().optional(),
    kind: z.string().optional().describe("A value of the device_kind enum, e.g. laptop, phone, server."),
    expires_at: when.optional().describe("When the key stops working. Default: never."),
  }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "enrol a device");
    const ws = actor.workspace_id;
    if (!!a.person === !!a.harness) refuse("give exactly one of `person` (their device) or `harness` (a machine that runs it)");
    if (a.person) await personRow(tx, ws, a.person);
    if (a.harness) {
      const h = await harnessRow(tx, ws, a.harness);
      if (h.person_id) refuse(`${h.id} is ${h.person_id}'s own harness; a key of its own would act as them with nobody present. Enrol a device for the person instead`);
      if (!(await hasAuthority(tx, h.id))) refuse(`${h.id} has been revoked, or was delegated by a harness that has`);
    }
    if (a.kind) await checkEnums(tx, ws, [{ enum: "device_kind", value: a.kind }]);
    if (a.expires_at && new Date(a.expires_at) <= new Date()) refuse("`expires_at` is in the past");
    const d = await enrolDevice(tx, ws, { person_id: a.person, harness_id: a.harness, label: a.label, kind: a.kind, expires_at: a.expires_at ? new Date(a.expires_at) : undefined });
    const change = changer(tx, actor);
    await change(d.device_id, "enrolled", null, compact({ person: a.person, harness: a.harness, label: a.label, kind: a.kind }));
    await change(d.key_id, "issued", null, compact({ device: d.device_id, person: a.person, harness: a.harness, expires_at: iso(a.expires_at) }));
    return compact({ device_id: d.device_id, key_id: d.key_id, token: d.token, person: a.person, harness: a.harness, expires_at: iso(a.expires_at) });
  },
);

const keyShape = (k: any) =>
  compact({ key_id: k.key_id as string, person: k.person_id, harness: k.harness_id, created_at: iso(k.created_at), expires_at: iso(k.expires_at), revoked_at: iso(k.revoked_at), last_used_at: iso(k.last_used_at) });

const deviceList = tool(
  "device_list",
  "Devices and the keys issued to them (never the secrets). An admin sees every device in the workspace; anyone else sees their own.",
  z.object({ person: z.string().optional().describe("Only this person's devices."), include_revoked: z.boolean().optional() }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const admin = await isAdmin(tx, actor);
    if (!admin && !actor.person_id) refuse("a background agent has no devices of its own; only a workspace admin can list the workspace's devices");
    if (!admin && a.person && a.person !== actor.person_id) refuse("you can list only your own devices; a workspace admin can list anyone's");
    const person = admin ? (a.person ?? null) : actor.person_id;
    const all = !!a.include_revoked;
    // one after the other: on Bun 1.3 queries sent side by side on a transaction's connection can stall while the pool is busy
    const devices = await tx`select * from devices where workspace_id = ${ws} and (${person}::text is null or person_id = ${person}) and (${all} or revoked_at is null)
         order by enrolled_at desc, id desc limit 500`;
    const keys = await tx`select * from api_keys where workspace_id = ${ws} and (${person}::text is null or person_id = ${person}) and (${all} or revoked_at is null)
         order by created_at desc, key_id desc limit 2000`;
    const known = new Set(devices.map((d: { id: string }) => d.id));
    return {
      devices: devices.map((d: any) =>
        compact({ id: d.id, person: d.person_id, kind: d.kind, label: d.label, enrolled_at: iso(d.enrolled_at), revoked_at: iso(d.revoked_at), keys: keys.filter((k: any) => k.device_id === d.id).map(keyShape) }),
      ),
      // a key can exist without a listed device: one issued with none, or left on a revoked one
      other_keys: keys.filter((k: any) => !k.device_id || !known.has(k.device_id)).map((k: any) => compact({ ...keyShape(k), device: k.device_id })),
    };
  },
  true,
);

/** A person may revoke what is theirs; an admin, anything in the workspace. */
async function requireOwnerOrAdmin(tx: Sql, actor: Actor, owner: string | null, what: string) {
  if (owner && owner === actor.person_id) return;
  if (!(await isAdmin(tx, actor))) refuse(`${what} is not yours; only its owner or a workspace admin can revoke it`);
}

const keyRevoke = tool(
  "key_revoke",
  "Revoke one key, at once. You may revoke your own keys; an admin may revoke any key.",
  z.object({ key: z.string() }),
  async (tx, actor, a) => {
    const [k] = await tx`select * from api_keys where key_id = ${a.key} and workspace_id = ${actor.workspace_id} for update`;
    if (!k) refuse(`unknown key ${a.key}`);
    await requireOwnerOrAdmin(tx, actor, k.person_id, a.key);
    if (k.revoked_at) refuse(`${a.key} was already revoked on ${iso(k.revoked_at)}`);
    const [row] = await tx`update api_keys set revoked_at = now() where key_id = ${k.key_id} returning revoked_at`;
    await changer(tx, actor)(k.key_id, "revoked_at", null, iso(row.revoked_at));
    return { key: k.key_id, revoked_at: iso(row.revoked_at) };
  },
);

const deviceRevoke = tool(
  "device_revoke",
  "Revoke a device and every key issued to it, at once: for a lost or retired machine. You may revoke your own devices; an admin may revoke any.",
  z.object({ device: z.string() }),
  async (tx, actor, a) => {
    const [d] = await tx`select * from devices where id = ${a.device} and workspace_id = ${actor.workspace_id} for update`;
    if (!d) refuse(`unknown device ${a.device}`);
    await requireOwnerOrAdmin(tx, actor, d.person_id, a.device);
    if (d.revoked_at) refuse(`${a.device} was already revoked on ${iso(d.revoked_at)}`);
    const change = changer(tx, actor);
    const [row] = await tx`update devices set revoked_at = now() where id = ${d.id} returning revoked_at`;
    await change(d.id, "revoked_at", null, iso(row.revoked_at));
    const keys = await tx`update api_keys set revoked_at = now() where device_id = ${d.id} and revoked_at is null returning key_id`;
    for (const k of keys) await change(k.key_id, "revoked_at", null, iso(row.revoked_at), d.id);
    return { device: d.id, revoked_at: iso(row.revoked_at), keys_revoked: keys.map((k: { key_id: string }) => k.key_id) };
  },
);

// ───────────────────────── 2. what a function manages for itself ─────────────

const resourceShape = (r: any) =>
  compact({ id: r.id as string, name: r.name, class: r.class, classification: r.classification, capacity: r.capacity, capacity_period: r.capacity_period, access_levels: r.access_levels, person: r.person_id, function: r.function_id });

const resourceFields = {
  classification: enumValue.nullable().optional(),
  capacity: amount.nullable().optional(),
  capacity_period: enumValue.nullable().optional().describe("A value of the period enum."),
  access_levels: z.array(enumValue).min(1).nullable().optional().describe("For data and platform access: the levels that can be granted."),
  person: z.string().nullable().optional().describe("For a people's-time resource: whose time it is."),
};

async function checkResourceFields(tx: Sql, ws: string, a: { class?: EnumValue; classification?: EnumValue | null; capacity?: { unit: EnumValue } | null; capacity_period?: EnumValue | null; access_levels?: EnumValue[] | null; person?: string | null }) {
  await checkEnums(tx, ws, [a.class, a.classification, a.capacity?.unit, a.capacity_period, ...(a.access_levels ?? [])]);
  if (a.capacity_period && a.capacity_period.enum !== ENUM.period) refuse(`capacity_period must be a value of the "${ENUM.period}" enum`);
  if (a.person) await personRow(tx, ws, a.person);
}

const resourceCreate = tool(
  "resource_create",
  "Create a resource owned by your function: money, compute, people's time, data or platform access. Other functions must ask your function before they consume it. You must be a current member of the function your harness acts within.",
  z.object({ name: z.string().min(1), class: enumValue.describe("e.g. {enum: resource_class, value: money}"), ...resourceFields }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    await requireMember(tx, actor, actor.function_id, "a new resource of your function");
    await checkResourceFields(tx, ws, a);
    const [r] = await tx`
      insert into resources (workspace_id, function_id, name, class, classification, capacity, capacity_period, access_levels, person_id)
      values (${ws}, ${actor.function_id}, ${a.name}, ${a.class}::jsonb, ${a.classification ?? null}::jsonb, ${a.capacity ?? null}::jsonb,
              ${a.capacity_period ?? null}::jsonb, ${a.access_levels ?? null}::jsonb, ${a.person ?? null})
      returning *`;
    const { id: _, function: owner, ...stored } = resourceShape(r);
    await changer(tx, actor)(r.id, "created", null, { ...stored, owner });
    return resourceShape(r);
  },
);

const resourceUpdate = tool(
  "resource_update",
  "Change a resource your function owns: its name, class, classification, capacity, capacity period, access levels or person. Send null to clear an optional field. To move it to another function, an admin uses resource_transfer.",
  z.object({ resource: z.string(), name: z.string().min(1).optional(), class: enumValue.optional(), ...resourceFields }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const [r] = await tx`select * from resources where id = ${a.resource} and workspace_id = ${ws} for update`;
    if (!r) refuse(`unknown resource ${a.resource}`);
    await requireMember(tx, actor, r.function_id, a.resource);
    await checkResourceFields(tx, ws, a);
    if (a.access_levels !== undefined) {
      // a budget that grants a level the resource no longer offers would be left granting nothing
      const offered = new Set((a.access_levels ?? []).map(canon));
      const granted = await tx`select id, access from budgets where resource_id = ${r.id} and access is not null and (expires_at is null or expires_at > now())`;
      const stranded = granted.filter((b: any) => !offered.has(canon(b.access)));
      if (stranded.length)
        refuse(`${stranded.map((b: any) => `${b.id} grants "${b.access.value}"`).join("; ")}: change or delete those budgets (resource_budget_crud) before removing the access level`);
    }
    const change = changer(tx, actor);
    if (a.name !== undefined && a.name !== r.name) {
      await tx`update resources set name = ${a.name} where id = ${r.id}`;
      await change(r.id, "name", r.name, a.name);
    }
    if (a.person !== undefined && a.person !== r.person_id) {
      await tx`update resources set person_id = ${a.person} where id = ${r.id}`;
      await change(r.id, "person", r.person_id, a.person);
    }
    for (const f of ["class", "classification", "capacity", "capacity_period", "access_levels"] as const) {
      if (a[f] === undefined || same(r[f], a[f])) continue;
      await tx`update resources set ${tx(f)} = ${a[f]}::jsonb where id = ${r.id}`;
      await change(r.id, f, r[f], a[f]);
    }
    const [now] = await tx`select * from resources where id = ${r.id}`;
    return resourceShape(now);
  },
);

const resourceTransfer = tool(
  "resource_transfer",
  "Admin only. Move a resource to another function. Its budgets move with it; the old owner's approval rules for it are dropped. Refused while TODOs about it are still open with the old owner, or while approvals the old owner gave on it can still be drawn on.",
  z.object({ resource: z.string(), to: z.string().describe("Function that will own the resource.") }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "move a resource to another function");
    const ws = actor.workspace_id;
    const [r] = await tx`select * from resources where id = ${a.resource} and workspace_id = ${ws} for update`;
    if (!r) refuse(`unknown resource ${a.resource}`);
    await functionRow(tx, ws, a.to);
    const from: string = r.function_id;
    if (from === a.to) refuse(`${r.id} already belongs to ${a.to}`);
    // an open request was routed to the old owner and only that function could decide it
    const open = await tx`
      select id from todos
      where workspace_id = ${ws} and to_function = ${from} and state_means in ('pending', 'held')
        and type in ('resource_consumption_approval', 'resource_budget_crud')
        and (payload->>'resource' = ${r.id} or payload->'budget'->>'resource' = ${r.id}
             or payload->>'target' in (select id from budgets where resource_id = ${r.id}))
      order by created_at limit 20`;
    if (open.length) refuse(`${open.map((t: { id: string }) => t.id).join(", ")} about ${r.id} are still open with ${from}; resolve or withdraw them first`);
    // An approval is the word of the function that gave it. Moved along, it would be a grant the new owner
    // never gave and, having decided nothing, could not take back; left behind, it would be one nobody could.
    const standing = await tx`
      select id from todos
      where workspace_id = ${ws} and type = 'resource_consumption_approval' and payload->>'resource' = ${r.id}
        and state_means = 'positive' and resolution->'voided' is null
        and (resolution->'grant'->>'expires_at')::timestamptz > now()
      order by created_at limit 20`;
    if (standing.length)
      refuse(
        `${standing.map((t: { id: string }) => t.id).join(", ")}: approvals ${from} gave on ${r.id} still hold. ` +
          `${from} takes them back (todo_void) or they run out before the resource moves; ${a.to} then decides new requests itself`,
      );
    const change = changer(tx, actor);
    await tx`update resources set function_id = ${a.to} where id = ${r.id}`;
    await change(r.id, "owner", from, a.to);
    const budgets = await tx`update budgets set function_id = ${a.to} where resource_id = ${r.id} and function_id = ${from} returning id`;
    for (const b of budgets) await change(b.id, "owner", from, a.to, r.id);
    const before = await approvalsOf(tx, from);
    const dropped = await tx`delete from approval_rules where function_id = ${from} and resource_id = ${r.id} returning id`;
    if (dropped.length) await change(from, "owns.approvals", before, await approvalsOf(tx, from), r.id);
    return { resource: r.id, from, to: a.to, budgets_moved: budgets.map((b: { id: string }) => b.id), approval_rules_dropped: dropped.length };
  },
);

const contextShape = (c: any) => compact({ topic: c.topic as string, description: c.description, artifact: c.artifact_id, contact: c.contact });

const contextSet = tool(
  "context_set",
  "Add a topic your function is the authority on, or change the entry with that topic. Other harnesses read these to know which function to ask. Send null to clear an optional field.",
  z.object({ topic: z.string().min(1), description: z.string().nullable().optional(), artifact: z.string().nullable().optional(), contact: z.string().nullable().optional().describe("Person to ask.") }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const fn = actor.function_id;
    await requireMember(tx, actor, fn, "your function's context");
    await functionRow(tx, ws, fn, true); // topics are the key: serialise writers so one topic stays one entry
    await artifactExists(tx, ws, a.artifact);
    if (a.contact) await personRow(tx, ws, a.contact);
    const [cur] = await tx`select * from context_entries where function_id = ${fn} and topic = ${a.topic} order by id limit 1`;
    const next = {
      description: a.description === undefined ? (cur?.description ?? null) : a.description,
      artifact_id: a.artifact === undefined ? (cur?.artifact_id ?? null) : a.artifact,
      contact: a.contact === undefined ? (cur?.contact ?? null) : a.contact,
    };
    const [row] = cur
      ? await tx`update context_entries set description = ${next.description}, artifact_id = ${next.artifact_id}, contact = ${next.contact} where id = ${cur.id} returning *`
      : await tx`insert into context_entries (function_id, topic, description, artifact_id, contact) values (${fn}, ${a.topic}, ${next.description}, ${next.artifact_id}, ${next.contact}) returning *`;
    if (!cur || !same(contextShape(cur), contextShape(row))) await changer(tx, actor)(fn, `owns.context.${a.topic}`, cur ? contextShape(cur) : null, contextShape(row));
    return { function: fn, ...contextShape(row) };
  },
);

const contextRemove = tool(
  "context_remove",
  "Remove a topic from your function's context.",
  z.object({ topic: z.string().min(1) }),
  async (tx, actor, a) => {
    const fn = actor.function_id;
    await requireMember(tx, actor, fn, "your function's context");
    const gone = await tx`delete from context_entries where function_id = ${fn} and topic = ${a.topic} returning *`;
    if (!gone.length) refuse(`your function has no context entry with the topic "${a.topic}"`);
    await changer(tx, actor)(fn, `owns.context.${a.topic}`, contextShape(gone[0]), null);
    return { function: fn, removed: a.topic };
  },
);

async function approvalsOf(tx: Sql, function_id: string) {
  const rows = await tx`select * from approval_rules where function_id = ${function_id} order by id`;
  return rows.map((r: any) => compact({ resource: r.resource_id as string | null, up_to: r.up_to, approvers: r.approvers as string[] }));
}

const approvalsSet = tool(
  "approvals_set",
  "Replace your function's approval rules: who in the function may approve requests for its resources, and up to what amount. A rule without `resource` covers every resource the function owns. " +
    "With no rules at all, any member may approve. Send the whole list; an empty list removes every rule.",
  z.object({ rules: z.array(z.object({ resource: z.string().optional(), up_to: amount.optional(), approvers: z.array(z.string()).min(1) }).strict()) }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const fn = actor.function_id;
    await requireMember(tx, actor, fn, "your function's approval rules");
    await functionRow(tx, ws, fn, true);
    for (const r of a.rules) {
      if (r.resource) {
        const [res] = await tx`select function_id from resources where id = ${r.resource} and workspace_id = ${ws}`;
        if (!res) refuse(`unknown resource ${r.resource}`);
        if (res.function_id !== fn) refuse(`${r.resource} belongs to ${res.function_id}; a function sets approval rules only for what it owns`);
      }
      await checkEnums(tx, ws, [r.up_to?.unit]);
      // someone outside the function could never decide the request: it is addressed to the function
      for (const p of r.approvers) if (!(await isCurrentMember(tx, fn, p))) refuse(`${p} is not a current member of ${fn}, so cannot be one of its approvers`);
    }
    const before = await approvalsOf(tx, fn);
    const rules = a.rules.map((r) => compact({ resource: r.resource, up_to: r.up_to, approvers: [...new Set(r.approvers)].sort() }));
    if (!same(before, rules)) {
      await tx`delete from approval_rules where function_id = ${fn}`;
      for (const r of rules)
        await tx`insert into approval_rules (function_id, resource_id, up_to, approvers) values (${fn}, ${r.resource ?? null}, ${r.up_to ?? null}::jsonb, ${tx.array(r.approvers!, "TEXT")})`;
      await changer(tx, actor)(fn, "owns.approvals", before, rules);
    }
    return { function: fn, approvals: await approvalsOf(tx, fn) };
  },
);

const measuresSet = tool(
  "measures_set",
  "Replace your function's measures (its KPIs), each with a key, a name and an optional target. Send the whole list.",
  z.object({ measures: z.array(z.object({ key: z.string().min(1), name: z.string().min(1), target: amount.optional() }).strict()) }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const fn = actor.function_id;
    await requireMember(tx, actor, fn, "your function's measures");
    const f = await functionRow(tx, ws, fn, true);
    const keys = a.measures.map((m) => m.key);
    if (new Set(keys).size !== keys.length) refuse("each measure needs its own key");
    await checkEnums(tx, ws, a.measures.map((m) => m.target?.unit));
    if (!same(f.measures, a.measures)) {
      await tx`update functions set measures = ${a.measures}::jsonb where id = ${fn}`;
      await changer(tx, actor)(fn, "measures", f.measures, a.measures);
    }
    return { function: fn, measures: a.measures };
  },
);

const optimizedSet = tool(
  "optimized_set",
  "Replace the list of workflows your function has optimized and runs in its own harness. Listed so others can discover them; the platform does not run them. Send the whole list.",
  z.object({ optimized: z.array(z.object({ name: z.string().min(1), description: z.string().optional(), artifact: z.string().optional() }).strict()) }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const fn = actor.function_id;
    await requireMember(tx, actor, fn, "your function's optimized workflows");
    const f = await functionRow(tx, ws, fn, true);
    for (const o of a.optimized) await artifactExists(tx, ws, o.artifact);
    if (!same(f.optimized, a.optimized)) {
      await tx`update functions set optimized = ${a.optimized}::jsonb where id = ${fn}`;
      await changer(tx, actor)(fn, "optimized", f.optimized, a.optimized);
    }
    return { function: fn, optimized: a.optimized };
  },
);

// ───────────────────────── 3. the enum registry ──────────────────────────────

type ValueRow = {
  value: string;
  label: string | null;
  terminal: boolean | null;
  next: string[] | null;
  deprecated: boolean | null;
  initial: boolean | null;
  means: (typeof MEANS)[number] | null;
  months: number | null;
  days: number | null;
};
const VALUE_FIELDS = ["label", "terminal", "next", "deprecated", "initial", "means", "months", "days"] as const;

const valueFields = {
  label: z.string().nullable().optional(),
  means: z.enum(MEANS).nullable().optional().describe("What the platform may conclude from a state, status or outcome."),
  initial: z.boolean().nullable().optional().describe("For state and status enums: a value a new record may start in."),
  terminal: z.boolean().nullable().optional().describe("For state enums: no further transitions."),
  next: z.array(z.string()).nullable().optional().describe("For state enums: allowed following values."),
  months: z.number().int().min(1).nullable().optional().describe("For period enums: length in calendar months."),
  days: z.number().int().min(1).nullable().optional().describe("For period enums shorter than a month: length in days."),
};

const valueShape = (v: ValueRow) => compact({ value: v.value, label: v.label, terminal: v.terminal, next: v.next, deprecated: v.deprecated, initial: v.initial, means: v.means, months: v.months, days: v.days });

/** An enum with an owner function is edited by that function's members; one without, by admins. */
async function enumForEdit(tx: Sql, actor: Actor, key: string) {
  const [e] = await tx`select key, version, owner from enums where workspace_id = ${actor.workspace_id} and key = ${key} for update`;
  if (!e) refuse(`unknown enum "${key}"; a workspace admin can create it with enum_create`);
  if (e.owner) {
    if (!(await actsFor(tx, actor, e.owner)))
      refuse(`the "${key}" enum is owned by ${e.owner}; only a current member of that function, acting as one of its harnesses, can change it. Raise a TODO to ${e.owner} instead`);
  } else await requireAdmin(tx, actor, `change the "${key}" enum, which no function owns`);
  return e as { key: string; version: number; owner: string | null };
}

const valuesOf = async (tx: Sql, ws: string, key: string) => (await tx`select * from enum_values where workspace_id = ${ws} and key = ${key} order by value`) as unknown as ValueRow[];

const live = (v: ValueRow) => !v.deprecated;

/** What one value must satisfy on its own, and against the other values of its enum. */
function checkValue(key: string, v: ValueRow, all: ValueRow[]) {
  if (v.months && v.days) refuse("a period is measured in months or in days, not both");
  const known = new Set(all.map((x) => x.value));
  const unknown = (v.next ?? []).filter((n) => !known.has(n));
  if (unknown.length) refuse(`\`next\` names values the "${key}" enum does not have: ${unknown.join(", ")}`);
  if (v.terminal && v.next?.length) refuse("a terminal value has no following values; clear `next` or `terminal`");
}

/** Refuse a change that would leave the enum unable to do what the platform asks of it. */
function checkEnumStillWorks(key: string, before: ValueRow[], after: ValueRow[]) {
  // a new TODO or artifact starts in the enum's initial value: once it has one it must keep one
  if (before.some((v) => live(v) && v.initial) && !after.some((v) => live(v) && v.initial))
    refuse(`this would leave the "${key}" enum with no initial value, and nothing new could be created; mark another value initial first`);
  if (key === ENUM.todoState) {
    // a resolved TODO moves to the terminal state that has no meaning of its own; its meaning comes from the outcome
    const resolved = (vs: ValueRow[]) => vs.some((v) => live(v) && v.terminal && !v.means);
    if (resolved(before) && !resolved(after))
      refuse(`the "${key}" enum must keep a terminal value with no meaning of its own: resolved TODOs sit there and take their meaning from the outcome`);
  }
}

/** Refuse a change to a value that stored records depend on staying as it is. */
async function checkNotStranding(tx: Sql, ws: string, key: string, before: ValueRow, after: ValueRow) {
  const ev = { enum: key, value: before.value };
  const count = async (q: Promise<any[]>) => (await q)[0].n as number;

  if ((after.means ?? null) !== (before.means ?? null)) {
    // records keep the meaning their state had when they entered it; changing it here would make them disagree with the registry
    const n =
      (await count(tx`select count(*)::int as n from todos where workspace_id = ${ws} and (state = ${ev}::jsonb or resolution->'outcome' = ${ev}::jsonb)`)) +
      (await count(tx`select count(*)::int as n from artifacts where workspace_id = ${ws} and status = ${ev}::jsonb`));
    if (n) refuse(`${n} stored record(s) are in "${before.value}" with its current meaning; add a new value with the meaning you want and deprecate this one once nothing sits in it`);
  }

  const closes = (!!after.terminal && !before.terminal) || (!!after.deprecated && !before.deprecated);
  if (closes) {
    // an open record in a value that is terminal or deprecated could never move on
    const n =
      (await count(tx`select count(*)::int as n from todos where workspace_id = ${ws} and state = ${ev}::jsonb and state_means in ('pending', 'held')`)) +
      (await count(tx`select count(*)::int as n from artifacts where workspace_id = ${ws} and status = ${ev}::jsonb and status_means in ('pending', 'held')`));
    if (n) refuse(`${n} open record(s) are in "${before.value}" and would be stuck there; move them on first`);
  }

  const budgets = (extra: boolean) => tx`
    select count(*)::int as n from budgets
    where workspace_id = ${ws} and (expires_at is null or expires_at > now())
      and (period = ${ev}::jsonb or (${extra} and (limit_unit = ${ev}::jsonb or access = ${ev}::jsonb or per_action_limit->'unit' = ${ev}::jsonb)))`;

  if (!!after.deprecated && !before.deprecated) {
    // a deprecated value is refused wherever it is used, so a live budget or approval counted in it could no longer be drawn on
    const n =
      (await count(budgets(true))) +
      (await count(tx`
        select count(*)::int as n from todos
        where workspace_id = ${ws} and type = 'resource_consumption_approval'
          and (payload->'amount'->'unit' = ${ev}::jsonb or payload->'access' = ${ev}::jsonb)
          and (state_means in ('pending', 'held')
               or (state_means = 'positive' and (resolution->'grant'->>'expires_at')::timestamptz > now()))`));
    if (n) refuse(`${n} live budget(s) or approval(s) use "${before.value}" and could no longer be drawn on; change or end them first`);
  }

  if ((after.months ?? null) !== (before.months ?? null) || (after.days ?? null) !== (before.days ?? null)) {
    // a budget's limit is counted per period: a new length would re-cut every past period
    const n = await count(budgets(false));
    if (n) refuse(`${n} live budget(s) are counted per "${before.value}"; add a new period value instead of changing the length of this one`);
  }
}

async function writeValue(tx: Sql, ws: string, key: string, v: ValueRow) {
  await tx`
    insert into enum_values (workspace_id, key, value, label, terminal, next, deprecated, initial, means, months, days)
    values (${ws}, ${key}, ${v.value}, ${v.label}, ${v.terminal}, ${v.next ? tx.array(v.next, "TEXT") : null}, ${v.deprecated}, ${v.initial}, ${v.means}, ${v.months}, ${v.days})
    on conflict (workspace_id, key, value) do update set
      label = excluded.label, terminal = excluded.terminal, next = excluded.next, deprecated = excluded.deprecated,
      initial = excluded.initial, means = excluded.means, months = excluded.months, days = excluded.days`;
}

/** Every change to an enum is a new version of it. */
async function bumpEnum(tx: Sql, actor: Actor, e: { key: string; version: number }) {
  await tx`update enums set version = ${e.version + 1} where workspace_id = ${actor.workspace_id} and key = ${e.key}`;
  await changer(tx, actor)(actor.workspace_id, `enums.${e.key}.version`, e.version, e.version + 1);
}

const rowFrom = (v: { value: string } & Partial<Omit<ValueRow, "value">>): ValueRow => ({
  value: v.value,
  label: v.label ?? null,
  terminal: v.terminal ?? null,
  next: v.next ?? null,
  deprecated: v.deprecated ?? null,
  initial: v.initial ?? null,
  means: v.means ?? null,
  months: v.months ?? null,
  days: v.days ?? null,
});

const enumCreate = tool(
  "enum_create",
  "Admin only. Add a new enum to the registry with its first values, optionally owned by a function whose members then maintain it.",
  z.object({
    key: z.string().regex(/^[a-z][a-z0-9_.]*$/, "lower case letters, digits, _ and ."),
    owner: z.string().optional(),
    values: z.array(z.object({ value: z.string().min(1), ...valueFields }).strict()).min(1),
  }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "create an enum");
    const ws = actor.workspace_id;
    const [taken] = await tx`select 1 from enums where workspace_id = ${ws} and key = ${a.key}`;
    if (taken) refuse(`the "${a.key}" enum already exists; add to it with enum_value_add`);
    if (a.owner) await functionRow(tx, ws, a.owner);
    const rows = a.values.map(rowFrom);
    if (new Set(rows.map((r) => r.value)).size !== rows.length) refuse("each value may appear once");
    for (const r of rows) checkValue(a.key, r, rows);
    await tx`insert into enums (workspace_id, key, owner) values (${ws}, ${a.key}, ${a.owner ?? null})`;
    for (const r of rows) await writeValue(tx, ws, a.key, r);
    await changer(tx, actor)(ws, `enums.${a.key}`, null, compact({ key: a.key, version: 1, owner: a.owner, values: rows.map(valueShape) }));
    return (await readEnums(tx, ws, a.key))[0];
  },
);

const enumSetOwner = tool(
  "enum_set_owner",
  "Admin only. Give an enum to a function, whose members then maintain it, or take it back (owner: null) so admins do.",
  z.object({ key: z.string(), owner: z.string().nullable() }),
  async (tx, actor, a) => {
    await requireAdmin(tx, actor, "change who owns an enum");
    const ws = actor.workspace_id;
    const [e] = await tx`select key, version, owner from enums where workspace_id = ${ws} and key = ${a.key} for update`;
    if (!e) refuse(`unknown enum "${a.key}"`);
    if (a.owner) await functionRow(tx, ws, a.owner);
    if (e.owner !== a.owner) {
      await tx`update enums set owner = ${a.owner} where workspace_id = ${ws} and key = ${a.key}`;
      await changer(tx, actor)(ws, `enums.${a.key}.owner`, e.owner, a.owner);
      await bumpEnum(tx, actor, e);
    }
    return (await readEnums(tx, ws, a.key))[0];
  },
);

const enumValueAdd = tool(
  "enum_value_add",
  "Add a value to an enum. An enum owned by a function is changed by that function's current members; one with no owner, by workspace admins. Bumps the enum's version.",
  z.object({ key: z.string(), value: z.string().min(1), ...valueFields }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const e = await enumForEdit(tx, actor, a.key);
    const before = await valuesOf(tx, ws, a.key);
    if (before.some((v) => v.value === a.value)) refuse(`"${a.value}" is already a value of the "${a.key}" enum; change it with enum_value_update`);
    const { key: _, ...fields } = a;
    const row = rowFrom(fields);
    checkValue(a.key, row, [...before, row]);
    await writeValue(tx, ws, a.key, row);
    await changer(tx, actor)(ws, `enums.${a.key}.values.${a.value}`, null, valueShape(row));
    await bumpEnum(tx, actor, e);
    return (await readEnums(tx, ws, a.key))[0];
  },
);

const enumValueUpdate = tool(
  "enum_value_update",
  "Change a value of an enum: deprecate it (deprecated: true) or bring it back, or set its label, means, next, terminal, initial, months or days (null clears). " +
    "Values are never deleted, because stored records name them. Refused if it would strand stored data: for example removing the only initial todo_state, " +
    "or deprecating a unit a live budget is counted in. Same callers as enum_value_add. Bumps the enum's version.",
  z.object({ key: z.string(), value: z.string(), deprecated: z.boolean().nullable().optional(), ...valueFields }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    const e = await enumForEdit(tx, actor, a.key);
    const before = await valuesOf(tx, ws, a.key);
    const cur = before.find((v) => v.value === a.value);
    if (!cur) return refuse(`"${a.value}" is not a value of the "${a.key}" enum; add it with enum_value_add`);
    const next: ValueRow = { ...cur };
    for (const f of VALUE_FIELDS) if (a[f] !== undefined) (next as Record<string, unknown>)[f] = a[f];
    // false and null read the same; keep what was stored unless it really changes
    const changed = VALUE_FIELDS.filter((f) => (typeof next[f] === "boolean" || typeof cur[f] === "boolean" ? !!next[f] !== !!cur[f] : !same(cur[f], next[f])));
    if (!changed.length) return (await readEnums(tx, ws, a.key))[0];
    const after = before.map((v) => (v.value === a.value ? next : v));
    checkValue(a.key, next, after);
    checkEnumStillWorks(a.key, before, after);
    await checkNotStranding(tx, ws, a.key, cur, next);
    await writeValue(tx, ws, a.key, next);
    const change = changer(tx, actor);
    for (const f of changed) await change(ws, `enums.${a.key}.values.${a.value}.${f}`, cur[f], next[f]);
    await bumpEnum(tx, actor, e);
    return (await readEnums(tx, ws, a.key))[0];
  },
);

// ───────────────────────── 4. schedules for background agents ────────────────

/** The next time a cron expression fires (UTC), or a refusal that says what is wrong with it. */
function nextRun(cron: string, after = new Date()): Date {
  // croner also takes a single date, six or seven fields and names like @daily. A schedule is a repeating
  // five-field expression and nothing else: a one-off date would fire once and then have no next run.
  if (cron.trim().split(/\s+/).length !== 5 || cron.includes("@"))
    refuse(`"${cron}" is not a cron expression of five fields; use minute hour day month weekday in UTC, e.g. "0 2 * * *" for 02:00 every day. For a single run, use run_now`);
  let next: Date | null;
  try {
    next = new Cron(cron, { timezone: "UTC" }).nextRun(after);
  } catch (e) {
    return refuse(`"${cron}" is not a cron expression (${(e as Error).message}); use five fields in UTC, e.g. "0 2 * * *" for 02:00 every day`);
  }
  return next ?? refuse(`"${cron}" never fires again`);
}

const scheduleShape = (s: any) =>
  compact({ id: s.id as string, harness: s.harness_id, cron: s.cron, prompt: s.prompt, enabled: s.enabled, next_run_at: s.enabled ? iso(s.next_run_at) : undefined, created_at: iso(s.created_at) });

/**
 * A harness the caller may have run unattended. A run acts under the harness's
 * own account with the caller's prompt, so deciding what it runs is using the
 * harness: the caller has to be someone who may use it themselves.
 */
async function schedulableHarness(tx: Sql, actor: Actor, id: string) {
  const h = await harnessRow(tx, actor.workspace_id, id);
  await requireMember(tx, actor, h.function_id, `${h.id}`);
  if (h.person_id && h.person_id !== actor.person_id) refuse(`${h.id} is ${h.person_id}'s own harness; only they can have it run unattended`);
  if (actor.person_id && !(await canPlay(tx, actor.person_id, h.id)))
    refuse(`${h.id} is limited to its players and you are not one of them, so you cannot say what it runs; ask an admin to add you with harness_set_players`);
  if (!(await hasAuthority(tx, h.id))) refuse(`${h.id} has been revoked, or was delegated by a harness that has`);
  return h;
}

/** A schedule of a harness of the caller's function. */
async function ownSchedule(tx: Sql, actor: Actor, id: string) {
  const [s] = await tx`
    select s.*, h.function_id from schedules s join harnesses h on h.id = s.harness_id
    where s.id = ${id} and s.workspace_id = ${actor.workspace_id} and s.deleted_at is null for update of s`;
  if (!s) refuse(`unknown schedule ${id}`);
  await requireMember(tx, actor, s.function_id, id);
  return s;
}

const scheduleCreate = tool(
  "schedule_create",
  "Run a harness of your own function as a background agent on a cron schedule (UTC). Each time it fires, the compute area starts the harness with the prompt, acting under the harness's own account with nobody present.",
  z.object({ harness: z.string(), cron: z.string().min(1).describe('Five fields, UTC, e.g. "0 2 * * *".'), prompt: z.string().min(1), enabled: z.boolean().optional() }),
  async (tx, actor, a) => {
    const h = await schedulableHarness(tx, actor, a.harness);
    const next = nextRun(a.cron);
    const [s] = await tx`
      insert into schedules (workspace_id, harness_id, cron, prompt, enabled, next_run_at)
      values (${actor.workspace_id}, ${h.id}, ${a.cron}, ${a.prompt}, ${a.enabled ?? true}, ${next}) returning *`;
    await changer(tx, actor)(s.id, "created", null, { harness: h.id, cron: a.cron, prompt: a.prompt, enabled: s.enabled });
    return scheduleShape(s);
  },
);

const scheduleUpdate = tool(
  "schedule_update",
  "Change a schedule of a harness of your own function: its cron expression or prompt, or switch it on (enabled: true) or off (enabled: false).",
  z.object({ schedule: z.string(), cron: z.string().min(1).optional(), prompt: z.string().min(1).optional(), enabled: z.boolean().optional() }),
  async (tx, actor, a) => {
    const s = await ownSchedule(tx, actor, a.schedule);
    const change = changer(tx, actor);
    const cron = a.cron ?? s.cron;
    const enabled = a.enabled ?? s.enabled;
    // What the harness runs and when is decided only by someone who may use it; switching a schedule
    // off stays open to every member of the function, like deleting it.
    if (cron !== s.cron || (a.prompt !== undefined && a.prompt !== s.prompt) || (enabled && !s.enabled)) await schedulableHarness(tx, actor, s.harness_id);
    // counted from now: a schedule switched back on does not fire for the slots it missed
    const next = cron !== s.cron || (enabled && !s.enabled) ? nextRun(cron) : s.next_run_at;
    if (cron !== s.cron) await change(s.id, "cron", s.cron, cron);
    if (a.prompt !== undefined && a.prompt !== s.prompt) await change(s.id, "prompt", s.prompt, a.prompt);
    if (enabled !== s.enabled) await change(s.id, "enabled", s.enabled, enabled);
    const [row] = await tx`update schedules set cron = ${cron}, prompt = ${a.prompt ?? s.prompt}, enabled = ${enabled}, next_run_at = ${next} where id = ${s.id} returning *`;
    return scheduleShape(row);
  },
);

const scheduleDelete = tool(
  "schedule_delete",
  "Delete a schedule of a harness of your own function. Its past runs are kept.",
  z.object({ schedule: z.string() }),
  async (tx, actor, a) => {
    const s = await ownSchedule(tx, actor, a.schedule);
    await tx`update schedules set enabled = false, deleted_at = now() where id = ${s.id}`;
    await changer(tx, actor)(s.id, "deleted", false, true);
    return { schedule: s.id, deleted: true };
  },
);

/**
 * Whose schedules and runs the caller may see: an admin, everyone's; otherwise
 * their function's. `player` is set for a person who is not an admin: of a
 * harness limited to its players they see the prompts and output only if they
 * are one, since those are what the harness was told and what it said.
 */
async function visibleFunction(tx: Sql, actor: Actor): Promise<{ fn: string | null; player: string | null }> {
  if (await isAdmin(tx, actor)) return { fn: null, player: null };
  if (!(await actsFor(tx, actor, actor.function_id))) refuse(`you are not a current member of ${actor.function_id}, so you cannot see its schedules and runs`);
  return { fn: actor.function_id, player: actor.person_id };
}

const scheduleList = tool(
  "schedule_list",
  "Schedules of your function's harnesses, with when each fires next. A workspace admin sees every function's.",
  z.object({ harness: z.string().optional() }),
  async (tx, actor, a) => {
    const { fn, player } = await visibleFunction(tx, actor);
    const rows = await tx`
      select s.*, h.name as harness_name, h.function_id,
             (select row_to_json(r) from (select id, status, queued_at, finished_at from runs where schedule_id = s.id order by queued_at desc, id desc limit 1) r) as last_run
      from schedules s join harnesses h on h.id = s.harness_id
      where s.workspace_id = ${actor.workspace_id} and s.deleted_at is null
        and (${fn}::text is null or h.function_id = ${fn}) and (${a.harness ?? null}::text is null or s.harness_id = ${a.harness ?? null})
        and (${player}::text is null or h.person_id = ${player} or not exists (select 1 from harness_players x where x.harness_id = h.id)
             or exists (select 1 from harness_players x where x.harness_id = h.id and x.person_id = ${player}))
      order by s.created_at, s.id limit 500`;
    return rows.map((s: any) =>
      compact({
        ...scheduleShape(s),
        harness_name: s.harness_name,
        function: s.function_id,
        last_run: s.last_run ? compact({ id: s.last_run.id, status: s.last_run.status, queued_at: iso(s.last_run.queued_at), finished_at: iso(s.last_run.finished_at) }) : undefined,
      }),
    );
  },
  true,
);

const OUTPUT_TAIL = 4000;

const runList = tool(
  "run_list",
  "Recent background agent runs of your function's harnesses, newest first, with status, exit code and the end of the output. A workspace admin sees every function's.",
  z.object({
    schedule: z.string().optional(),
    harness: z.string().optional(),
    status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
    limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
  }),
  async (tx, actor, a) => {
    const { fn, player } = await visibleFunction(tx, actor);
    const rows = await tx`
      select r.id, r.schedule_id, r.harness_id, r.prompt, r.status, r.queued_at, r.started_at, r.finished_at, r.exit_code,
             right(r.output, ${OUTPUT_TAIL}) as output_tail, length(r.output) > ${OUTPUT_TAIL} as cut
      from runs r join harnesses h on h.id = r.harness_id
      where r.workspace_id = ${actor.workspace_id}
        and (${fn}::text is null or h.function_id = ${fn})
        and (${player}::text is null or h.person_id = ${player} or not exists (select 1 from harness_players x where x.harness_id = h.id)
             or exists (select 1 from harness_players x where x.harness_id = h.id and x.person_id = ${player}))
        and (${a.schedule ?? null}::text is null or r.schedule_id = ${a.schedule ?? null})
        and (${a.harness ?? null}::text is null or r.harness_id = ${a.harness ?? null})
        and (${a.status ?? null}::text is null or r.status = ${a.status ?? null})
      order by r.queued_at desc, split_part(r.id, '-', 2)::bigint desc limit ${a.limit ?? 20}`;
    return rows.map((r: any) =>
      compact({
        id: r.id,
        schedule: r.schedule_id,
        harness: r.harness_id,
        prompt: r.prompt,
        status: r.status,
        queued_at: iso(r.queued_at),
        started_at: iso(r.started_at),
        finished_at: iso(r.finished_at),
        exit_code: r.exit_code,
        output_tail: r.output_tail,
        output_cut: r.cut || undefined,
      }),
    );
  },
  true,
);

const runNow = tool(
  "run_now",
  "Queue one background run now, without waiting for the schedule: give `schedule` to run it with its own prompt, or `harness` and `prompt` for a one-off. The harness must be one of your own function's.",
  z.object({ schedule: z.string().optional(), harness: z.string().optional(), prompt: z.string().min(1).optional() }),
  async (tx, actor, a) => {
    if (!!a.schedule === !!a.harness) refuse("give `schedule`, or `harness` with `prompt`");
    let harness_id: string;
    let prompt: string;
    if (a.schedule) {
      const s = await ownSchedule(tx, actor, a.schedule);
      harness_id = s.harness_id;
      prompt = a.prompt ?? s.prompt;
    } else {
      if (!a.prompt) refuse("a one-off run needs a `prompt`");
      harness_id = a.harness!;
      prompt = a.prompt!;
    }
    await schedulableHarness(tx, actor, harness_id);
    const [run] = await tx`
      insert into runs (workspace_id, schedule_id, harness_id, prompt) values (${actor.workspace_id}, ${a.schedule ?? null}, ${harness_id}, ${prompt}) returning id, status, queued_at`;
    await changer(tx, actor)(run.id, "queued", null, compact({ harness: harness_id, schedule: a.schedule, prompt }));
    return compact({ id: run.id as string, harness: harness_id, schedule: a.schedule, status: run.status, queued_at: iso(run.queued_at) });
  },
);

// ───────────────────────── 5. audit ──────────────────────────────────────────

/** The function that owns an entity, or the person it belongs to; neither for what only admins may audit. */
async function ownerOf(tx: Sql, ws: string, entity: string): Promise<{ function?: string; person?: string }> {
  const one = async (q: Promise<any[]>) => (await q)[0];
  switch (entity.split("-")[0]) {
    case "FN":
      return { function: (await one(tx`select id from functions where id = ${entity} and workspace_id = ${ws}`))?.id };
    case "RES":
      return { function: (await one(tx`select function_id from resources where id = ${entity} and workspace_id = ${ws}`))?.function_id };
    case "BUD":
      return { function: (await one(tx`select function_id from budgets where id = ${entity} and workspace_id = ${ws}`))?.function_id };
    case "ACC": {
      const h = await one(tx`select function_id, person_id from harnesses where id = ${entity} and workspace_id = ${ws}`);
      return { function: h?.function_id, person: h?.person_id ?? undefined };
    }
    case "SCH":
      return { function: (await one(tx`select h.function_id from schedules s join harnesses h on h.id = s.harness_id where s.id = ${entity} and s.workspace_id = ${ws}`))?.function_id };
    case "RUN":
      return { function: (await one(tx`select h.function_id from runs r join harnesses h on h.id = r.harness_id where r.id = ${entity} and r.workspace_id = ${ws}`))?.function_id };
    case "PER":
      return { person: (await one(tx`select id from people where id = ${entity} and workspace_id = ${ws}`))?.id };
    case "DEV":
      return { person: (await one(tx`select person_id from devices where id = ${entity} and workspace_id = ${ws}`))?.person_id ?? undefined };
    case "KEY":
      return { person: (await one(tx`select person_id from api_keys where key_id = ${entity} and workspace_id = ${ws}`))?.person_id ?? undefined };
    default:
      return {};
  }
}

const audit = tool(
  "audit",
  "The change history, newest first: who changed which stored value, when, from what to what, and why. Give `entity` for one record (a function, resource, budget, harness, schedule, person, device or key); " +
    "you can read the history of what your function owns and of what is your own. Without `entity` it is the whole workspace, for workspace admins only. Enum changes are recorded on the workspace (its id as entity, field enums.<key>…). " +
    "Page with `before`, passing the `next` of the previous page. TODOs and artifacts keep their own history: read it with todo_get and artifact_get.",
  z.object({
    entity: z.string().optional(),
    field: z.string().optional().describe("Only this field, or every field under it: `members` matches members.PER-4."),
    limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
    before: z.string().optional().describe("The `next` cursor of the previous page."),
  }),
  async (tx, actor, a) => {
    const ws = actor.workspace_id;
    if (!(await isAdmin(tx, actor))) {
      if (!a.entity) refuse("only a workspace admin can read the whole workspace's history; name an `entity` your function owns");
      const owner = await ownerOf(tx, ws, a.entity!);
      const mine = (owner.person && owner.person === actor.person_id) || (owner.function && (await actsFor(tx, actor, owner.function)));
      if (!mine) refuse(`${a.entity} is neither yours nor owned by a function you are a current member of; ask a workspace admin (admin_list) for its history`);
    }
    const m = a.before === undefined ? null : /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)~(\d+)$/.exec(a.before);
    if (a.before !== undefined && !m) refuse("`before` must be the `next` value of an earlier page");
    const limit = a.limit ?? 50;
    const prefix = a.field ? `${a.field.replace(/[\\%_]/g, "\\$&")}.%` : null;
    // changes made in one transaction share a timestamp, so the id's number breaks the tie
    const rows = await tx`
      select c.*, to_char(c.at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_exact, split_part(c.id, '-', 2)::bigint as seq
      from changes c
      where c.workspace_id = ${ws}
        and (${a.entity ?? null}::text is null or c.entity = ${a.entity ?? null})
        and (${a.field ?? null}::text is null or c.field = ${a.field ?? null} or c.field like ${prefix})
        and (${m?.[1] ?? null}::timestamptz is null or (c.at, split_part(c.id, '-', 2)::bigint) < (${m?.[1] ?? null}::timestamptz, ${m?.[2] ?? null}::bigint))
      order by c.at desc, seq desc limit ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return compact({
      changes: page.map((c: any) => compact({ id: c.id, at: iso(c.at), by: c.by, entity: c.entity, field: c.field, from: c.from_value, to: c.to_value, cause: c.cause, effective_at: iso(c.effective_at) })),
      next: rows.length > limit && last ? `${last.at_exact}~${last.seq}` : undefined,
    });
  },
  true,
);

export const adminTools: Tool[] = [
  functionCreate,
  functionUpdate,
  personAdd,
  personSetHarness,
  memberSet,
  memberEnd,
  adminSet,
  adminList,
  harnessCreate,
  harnessSetPlayers,
  harnessRevoke,
  harnessSetDelegation,
  deviceEnrol,
  deviceList,
  keyRevoke,
  deviceRevoke,
  resourceCreate,
  resourceUpdate,
  resourceTransfer,
  contextSet,
  contextRemove,
  approvalsSet,
  measuresSet,
  optimizedSet,
  enumCreate,
  enumSetOwner,
  enumValueAdd,
  enumValueUpdate,
  scheduleCreate,
  scheduleUpdate,
  scheduleDelete,
  scheduleList,
  runList,
  runNow,
  audit,
];
