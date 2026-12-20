// Setting up and running a company through MCP alone, against a real Postgres.
// Only the workspace and its first person are made directly (what bootstrap does);
// everything after that goes through the tools, as an admin or as a function member.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { runNext } from "../../compute/src/index";
import { tick } from "../../crons/src/index";
import { exportWorkspace } from "../src/export";
import { handle } from "../src/server";
import { addFunction, addPerson, createWorkspace, enrolDevice } from "../src/setup";

const usd = { enum: "unit", value: "usd" };
const read = { enum: "access_level", value: "read" };
let server: ReturnType<typeof Bun.serve>;
let ws: string;
const fn: Record<string, string> = {};
const who: Record<string, { person_id?: string; harness_id: string; token: string; device_id?: string; key_id?: string }> = {};
const res: Record<string, string> = {};
const lib: Record<string, string> = {};

async function call(token: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}
/** Call a tool as someone; returns the parsed result, or throws the refusal text. */
const as = (name: string, tool: string, args: Record<string, unknown> = {}) => call(who[name]!.token, tool, args);
const status = async (token: string) => (await fetch(`${server.url}mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" })).status;

const NOT_ADMIN = /only a workspace admin/;

/** As the admin: add a person to a function and enrol their laptop. */
async function hire(name: string, f: string) {
  const p = await as("ada", "person_add", { name, email: `${name}@example.com`, function: fn[f] });
  const d = await as("ada", "device_enrol", { person: p.person_id, kind: "laptop", label: `${name}'s laptop` });
  who[name] = { person_id: p.person_id, harness_id: p.harness_id, token: d.token, device_id: d.device_id, key_id: d.key_id };
}

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Admin Co");
  fn.Ops = await addFunction(sql, ws, "Ops");
  const p = await addPerson(sql, ws, { name: "ada", function_id: fn.Ops });
  const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
  who.ada = { ...p, token: d.token };
});
afterAll(async () => {
  await server.stop(true);
});

test("the bootstrap person is the first admin, and nobody after them is one by default", async () => {
  expect((await as("ada", "admin_list")).map((p: any) => p.id)).toEqual([who.ada!.person_id]);
  const second = await addPerson(sql, ws, { name: "second", function_id: fn.Ops! });
  const [row] = await sql`select workspace_admin from people where id = ${second.person_id}`;
  expect(row.workspace_admin).toBe(false);
});

test("functions and people are created by admins only", async () => {
  for (const f of ["Finance", "Engineering"]) fn[f] = (await as("ada", "function_create", { name: f })).id;
  await expect(as("ada", "function_create", { name: "Finance" })).rejects.toThrow(/already a function/);
  await hire("bo", "Finance");
  await hire("eve", "Engineering");
  await hire("hal", "Finance");

  // a person added over MCP can connect and is acting as their own harness
  const me = await as("bo", "whoami");
  expect(me).toMatchObject({ harness_id: who.bo!.harness_id, function_id: fn.Finance, person_id: who.bo!.person_id, device_id: who.bo!.device_id });
  expect((await as("bo", "admin_list")).map((p: any) => p.name)).toEqual(["ada"]);

  await expect(as("bo", "function_create", { name: "Shadow IT" })).rejects.toThrow(NOT_ADMIN);
  await expect(as("bo", "person_add", { name: "crony", function: fn.Finance })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "person_add", { name: "bo again", email: "BO@example.com", function: fn.Finance })).rejects.toThrow(/already has the email/);
  await expect(as("ada", "person_add", { name: "nobody", function: "FN-0" })).rejects.toThrow(/unknown function/);
});

test("renaming a function and setting who it escalates to", async () => {
  await expect(as("bo", "function_update", { function: fn.Finance, name: "Treasury" })).rejects.toThrow(NOT_ADMIN);
  const f = await as("ada", "function_update", { function: fn.Finance, name: "Treasury", escalates_to: who.ada!.person_id });
  expect(f).toMatchObject({ id: fn.Finance, name: "Treasury", escalates_to: who.ada!.person_id });
  await expect(as("ada", "function_update", { function: fn.Finance, name: "Ops" })).rejects.toThrow(/already a function/);
  await expect(as("ada", "function_update", { function: fn.Finance, escalates_to: fn.Ops })).rejects.toThrow(/unknown person/);
  await as("ada", "function_update", { function: fn.Finance, name: "Finance" });
  const history = await as("ada", "audit", { entity: fn.Finance, field: "name" });
  expect(history.changes.map((c: any) => [c.from, c.to])).toEqual([["Treasury", "Finance"], ["Finance", "Treasury"]]);
});

test("membership: added with dates and ended by admins", async () => {
  const until = new Date(Date.now() + 30 * 864e5).toISOString();
  await expect(as("bo", "member_set", { function: fn.Finance, person: who.eve!.person_id })).rejects.toThrow(NOT_ADMIN);
  const m = await as("ada", "member_set", { function: fn.Ops, person: who.eve!.person_id, until });
  expect(m).toMatchObject({ function: fn.Ops, person: who.eve!.person_id, until });
  await expect(as("ada", "member_set", { function: fn.Ops, person: who.eve!.person_id, from: until, until })).rejects.toThrow(/later than/);
  await expect(as("ada", "member_set", { function: fn.Ops, person: who.eve!.person_id, role: { enum: "role", value: "lead" } })).rejects.toThrow(/not a value/);

  await expect(as("bo", "member_end", { function: fn.Ops, person: who.eve!.person_id })).rejects.toThrow(NOT_ADMIN);
  const ended = await as("ada", "member_end", { function: fn.Ops, person: who.eve!.person_id });
  // by the database's clock, which is the one membership is decided on
  const [{ past }] = await sql`select ${ended.until}::timestamptz <= now() as past`;
  expect(past).toBe(true);
  await expect(as("ada", "member_end", { function: fn.Ops, person: who.eve!.person_id })).rejects.toThrow(/already ended/);
  await expect(as("ada", "member_end", { function: fn.Ops, person: who.bo!.person_id })).rejects.toThrow(/not a member/);
  const ops = (await as("ada", "company", { function: fn.Ops })).functions[0];
  expect(ops.members.find((x: any) => x.person === who.eve!.person_id).until).toBe(ended.until);
  // the stint is in the history: joined, then ended
  const history = await as("ada", "audit", { entity: fn.Ops, field: "members" });
  expect(history.changes.filter((c: any) => c.field === `members.${who.eve!.person_id}`).length).toBe(2);
});

test("admin is granted and revoked by admins, and the last admin stays", async () => {
  await expect(as("bo", "admin_set", { person: who.bo!.person_id, admin: true })).rejects.toThrow(NOT_ADMIN);
  await as("ada", "admin_set", { person: who.bo!.person_id, admin: true });
  const made = await as("bo", "function_create", { name: "Legal" }); // bo is an admin now
  fn.Legal = made.id;
  await as("bo", "admin_set", { person: who.ada!.person_id, admin: false });
  await expect(as("ada", "function_create", { name: "Coup" })).rejects.toThrow(NOT_ADMIN);
  await expect(as("bo", "admin_set", { person: who.bo!.person_id, admin: false })).rejects.toThrow(/last workspace admin/);
  await as("bo", "admin_set", { person: who.ada!.person_id, admin: true });
  await as("ada", "admin_set", { person: who.bo!.person_id, admin: false });
  expect((await as("eve", "admin_list")).map((p: any) => p.name)).toEqual(["ada"]);
  const [chg] = await sql`select from_value, to_value, by from changes where entity = ${who.bo!.person_id} and field = 'admin' order by at limit 1`;
  expect(chg).toMatchObject({ from_value: false, to_value: true, by: who.ada!.harness_id });
});

test("the harness library: created, shared out and delegated by admins", async () => {
  await expect(as("bo", "harness_create", { name: "Finance close", function: fn.Finance })).rejects.toThrow(NOT_ADMIN);
  lib.close = (await as("ada", "harness_create", { name: "Finance close", function: fn.Finance, description: "Month end" })).id;
  await expect(as("ada", "harness_create", { name: "x", function: fn.Finance, players: ["PER-0"] })).rejects.toThrow(/unknown: PER-0/);

  // no players named: the function's current members may use it
  const can = async (name: string, h: string) => (await as(name, "harness_library")).find((x: any) => x.id === h).can_switch;
  expect(await can("bo", lib.close!)).toBe(true);
  expect(await can("eve", lib.close!)).toBe(false);
  await as("bo", "harness_switch", { harness: lib.close });

  await expect(as("bo", "harness_set_players", { harness: lib.close, players: [who.eve!.person_id] })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "harness_set_players", { harness: who.bo!.harness_id, players: [who.eve!.person_id] })).rejects.toThrow(/own harness/);
  // bo was using it and is no longer a player: moved back to his own harness, not locked out
  const set = await as("ada", "harness_set_players", { harness: lib.close, players: [who.eve!.person_id] });
  expect(set.moved).toEqual([{ person: who.bo!.person_id, active_harness: who.bo!.harness_id }]);
  expect((await as("bo", "whoami")).harness_id).toBe(who.bo!.harness_id);
  expect(await can("eve", lib.close!)).toBe(true);
  await as("eve", "harness_switch", { harness: lib.close });
  expect((await as("eve", "whoami")).function_id).toBe(fn.Finance);
  // back to the function's members: eve is not one
  expect((await as("ada", "harness_set_players", { harness: lib.close, players: [] })).moved).toEqual([{ person: who.eve!.person_id, active_harness: who.eve!.harness_id }]);
  expect((await as("eve", "whoami")).function_id).toBe(fn.Engineering);

  // an admin can put someone on a harness they may use, and only on one they may use
  await expect(as("bo", "person_set_harness", { person: who.bo!.person_id, harness: lib.close })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "person_set_harness", { person: who.eve!.person_id, harness: lib.close })).rejects.toThrow(/not a player/);
  expect(await as("ada", "person_set_harness", { person: who.bo!.person_id, harness: lib.close })).toEqual({ person: who.bo!.person_id, active_harness: lib.close });
  await as("bo", "harness_switch", { harness: who.bo!.harness_id });
});

test("delegation and revocation", async () => {
  lib.temp = (await as("ada", "harness_create", { name: "Temp", function: fn.Finance })).id;
  lib.delegate = (await as("ada", "harness_create", { name: "Temp delegate", function: fn.Finance, players: [who.bo!.person_id] })).id;
  await expect(as("bo", "harness_set_delegation", { harness: lib.delegate, delegated_by: lib.temp })).rejects.toThrow(NOT_ADMIN);
  expect(await as("ada", "harness_set_delegation", { harness: lib.delegate, delegated_by: lib.temp })).toEqual({ harness: lib.delegate, delegated_by: lib.temp });
  await expect(as("ada", "harness_set_delegation", { harness: lib.temp, delegated_by: lib.delegate })).rejects.toThrow(/circle/);
  await expect(as("ada", "harness_set_delegation", { harness: lib.temp, delegated_by: lib.temp })).rejects.toThrow(/circle/);

  await as("bo", "harness_switch", { harness: lib.delegate });
  await expect(as("bo", "harness_revoke", { harness: lib.temp })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "harness_revoke", { harness: who.ada!.harness_id })).rejects.toThrow(/acting as this harness/);
  // revoking the delegator ends the delegate's authority; bo, who was using the delegate, is moved off it
  const gone = await as("ada", "harness_revoke", { harness: lib.temp });
  expect(gone.without_authority).toEqual([lib.delegate]);
  expect(gone.moved).toEqual([{ person: who.bo!.person_id, active_harness: who.bo!.harness_id }]);
  expect((await as("bo", "whoami")).harness_id).toBe(who.bo!.harness_id);
  await expect(as("bo", "harness_switch", { harness: lib.delegate })).rejects.toThrow(/revoked/);
  await expect(as("ada", "harness_revoke", { harness: lib.temp })).rejects.toThrow(/already revoked/);
  expect((await as("ada", "harness_library")).some((h: any) => h.id === lib.temp)).toBe(false);
  await expect(as("ada", "harness_create", { name: "y", function: fn.Finance, delegated_by: lib.temp })).rejects.toThrow(/no authority to delegate/);
});

test("devices and keys: enrolled by admins, the token shown once", async () => {
  await expect(as("bo", "device_enrol", { person: who.bo!.person_id })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "device_enrol", {})).rejects.toThrow(/exactly one/);
  await expect(as("ada", "device_enrol", { person: who.bo!.person_id, kind: "toaster" })).rejects.toThrow(/not a value/);
  await expect(as("ada", "device_enrol", { harness: who.bo!.harness_id })).rejects.toThrow(/own harness/);

  const phone = await as("ada", "device_enrol", { person: who.hal!.person_id, kind: "phone", label: "hal's phone" });
  expect(phone.token).toMatch(/^zk_KEY-\d+_/);
  expect((await call(phone.token, "whoami")).device_id).toBe(phone.device_id);
  // only the hash is kept: the token cannot be read back
  const [stored] = await sql`select secret_hash from api_keys where key_id = ${phone.key_id}`;
  expect(phone.token).not.toContain(stored.secret_hash);
  expect(JSON.stringify(await as("ada", "device_list", { include_revoked: true }))).not.toContain(phone.token.split("_")[2]);

  // a machine that runs a shared harness: its key is the harness, with no person behind it
  const box = await as("ada", "device_enrol", { harness: lib.close, kind: "server", label: "close runner" });
  who.agent = { harness_id: lib.close!, token: box.token, device_id: box.device_id, key_id: box.key_id };
  expect(await as("agent", "whoami")).toMatchObject({ harness_id: lib.close, person_id: null, device_id: box.device_id, function_id: fn.Finance });

  // listing: an admin sees everyone's, a person their own, a background agent none
  const all = await as("ada", "device_list");
  expect(all.devices.map((d: any) => d.id)).toEqual(expect.arrayContaining([who.bo!.device_id, who.hal!.device_id, phone.device_id, box.device_id]));
  const mine = await as("hal", "device_list");
  expect(mine.devices.map((d: any) => d.id).sort()).toEqual([who.hal!.device_id, phone.device_id].sort());
  expect(mine.devices.find((d: any) => d.id === phone.device_id).keys.map((k: any) => k.key_id)).toEqual([phone.key_id]);
  expect((await as("ada", "device_list", { person: who.hal!.person_id })).devices.length).toBe(2);
  await expect(as("hal", "device_list", { person: who.bo!.person_id })).rejects.toThrow(/only your own/);
  await expect(as("agent", "device_list")).rejects.toThrow(/background agent/);

  // revoking: your own, or anything as an admin
  await expect(as("eve", "key_revoke", { key: phone.key_id })).rejects.toThrow(/not yours/);
  await expect(as("eve", "device_revoke", { device: phone.device_id })).rejects.toThrow(/not yours/);
  await expect(as("hal", "key_revoke", { key: box.key_id })).rejects.toThrow(/not yours/);
  await as("hal", "key_revoke", { key: phone.key_id });
  expect(await status(phone.token)).toBe(401);
  await expect(as("hal", "key_revoke", { key: phone.key_id })).rejects.toThrow(/already revoked/);

  const tablet = await as("ada", "device_enrol", { person: who.hal!.person_id, label: "hal's tablet" });
  expect(await status(tablet.token)).not.toBe(401);
  const lost = await as("ada", "device_revoke", { device: tablet.device_id });
  expect(lost.keys_revoked).toEqual([tablet.key_id]);
  expect(await status(tablet.token)).toBe(401);
  expect((await as("hal", "device_list")).devices.map((d: any) => d.id)).not.toContain(tablet.device_id);
  expect((await as("hal", "device_list", { include_revoked: true })).devices.find((d: any) => d.id === tablet.device_id).revoked_at).toBeDefined();
  const own = await as("ada", "device_enrol", { person: who.hal!.person_id, label: "hal's spare" });
  expect((await as("hal", "device_revoke", { device: own.device_id })).keys_revoked).toEqual([own.key_id]);
});

test("a function manages its own resources; nobody else does, admin or not", async () => {
  // hal leaves Finance but still holds his own harness there: no longer a current member
  await as("ada", "member_end", { function: fn.Finance, person: who.hal!.person_id });

  const cash = await as("bo", "resource_create", { name: "Cloud spend", class: { enum: "resource_class", value: "money" }, capacity: { quantity: 100000, unit: usd }, capacity_period: { enum: "period", value: "quarter" } });
  res.cash = cash.id;
  expect(cash).toMatchObject({ function: fn.Finance, capacity: { quantity: 100000, unit: usd } });
  res.tool = (await as("bo", "resource_create", { name: "Ledger system", class: { enum: "resource_class", value: "platform_access" }, access_levels: [read, { enum: "access_level", value: "write" }] })).id;
  await expect(as("hal", "resource_create", { name: "Slush fund", class: { enum: "resource_class", value: "money" } })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "resource_create", { name: "Gold", class: { enum: "resource_class", value: "bullion" } })).rejects.toThrow(/not a value/);
  await expect(as("bo", "resource_create", { name: "Odd", class: { enum: "resource_class", value: "money" }, capacity_period: usd })).rejects.toThrow(/period/);

  const up = await as("bo", "resource_update", { resource: res.cash, name: "Cloud budget", capacity: { quantity: 120000, unit: usd }, capacity_period: null });
  expect(up).toMatchObject({ name: "Cloud budget", capacity: { quantity: 120000, unit: usd } });
  expect(up.capacity_period).toBeUndefined();
  await expect(as("eve", "resource_update", { resource: res.cash, name: "Mine now" })).rejects.toThrow(/belongs to/);
  await expect(as("ada", "resource_update", { resource: res.cash, name: "Admin's now" })).rejects.toThrow(/belongs to/); // admin is not ownership
  await expect(as("hal", "resource_update", { resource: res.cash, name: "Still mine" })).rejects.toThrow(/not a current member/);
  // the function's own background agent acts for it
  expect((await as("agent", "resource_update", { resource: res.cash, classification: { enum: "access_level", value: "admin" } })).classification.value).toBe("admin");

  const fields = (await sql`select field from changes where entity = ${res.cash} order by at, split_part(id, '-', 2)::bigint`).map((c: any) => c.field);
  expect(fields).toEqual(["created", "name", "capacity", "capacity_period", "classification"]);
  const company = (await as("eve", "company", { function: fn.Finance })).functions[0];
  expect(company.owns.resources.map((r: any) => r.name)).toEqual(["Cloud budget", "Ledger system"]);
});

test("context, approval rules, measures and optimized workflows belong to the function", async () => {
  const c = await as("bo", "context_set", { topic: "Vendor payment terms", description: "Net 30 unless agreed", contact: who.bo!.person_id });
  expect(c).toMatchObject({ function: fn.Finance, topic: "Vendor payment terms", contact: who.bo!.person_id });
  await as("bo", "context_set", { topic: "Vendor payment terms", description: "Net 45 unless agreed" }); // same topic: the entry changes
  await as("bo", "context_set", { topic: "Chart of accounts" });
  await expect(as("hal", "context_set", { topic: "Petty cash" })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "context_set", { topic: "x", contact: "PER-0" })).rejects.toThrow(/unknown person/);
  await expect(as("hal", "context_remove", { topic: "Chart of accounts" })).rejects.toThrow(/not a current member/);
  // eve's function has no such topic: one function cannot reach another's context
  await expect(as("eve", "context_remove", { topic: "Chart of accounts" })).rejects.toThrow(/no context entry/);
  await as("bo", "context_remove", { topic: "Chart of accounts" });

  const rules = [{ resource: res.tool, approvers: [who.bo!.person_id] }, { up_to: { quantity: 5000, unit: usd }, approvers: [who.bo!.person_id] }];
  expect((await as("bo", "approvals_set", { rules })).approvals).toEqual(rules);
  await expect(as("hal", "approvals_set", { rules: [] })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "approvals_set", { rules: [{ approvers: [who.eve!.person_id] }] })).rejects.toThrow(/cannot be one of its approvers/);
  await expect(as("eve", "approvals_set", { rules: [{ resource: res.cash, approvers: [who.eve!.person_id] }] })).rejects.toThrow(/sets approval rules only for what it owns/);

  const measures = [{ key: "dso", name: "Days sales outstanding", target: { quantity: 40, unit: { enum: "unit", value: "hour" } } }];
  expect((await as("bo", "measures_set", { measures })).measures).toEqual(measures);
  await expect(as("hal", "measures_set", { measures: [] })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "measures_set", { measures: [...measures, { key: "dso", name: "again" }] })).rejects.toThrow(/own key/);
  const optimized = [{ name: "Month-end close", description: "Runs in the Finance close harness" }];
  expect((await as("bo", "optimized_set", { optimized })).optimized).toEqual(optimized);
  await expect(as("hal", "optimized_set", { optimized: [] })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "optimized_set", { optimized: [{ name: "x", artifact: "ART-0" }] })).rejects.toThrow(/unknown artifact/);

  const f = (await as("eve", "company", { function: fn.Finance })).functions[0];
  expect(f.owns.context).toEqual([{ topic: "Vendor payment terms", description: "Net 45 unless agreed", contact: who.bo!.person_id }]);
  expect(f.owns.approvals).toEqual(rules);
  expect(f.measures).toEqual(measures);
  expect(f.optimized).toEqual(optimized);
  // eve's own function was not touched by any of it
  expect((await as("eve", "company", { function: fn.Engineering })).functions[0].owns.context).toEqual([]);
  const topic = await as("bo", "audit", { entity: fn.Finance, field: "owns.context.Vendor payment terms" });
  expect(topic.changes.map((x: any) => x.to.description)).toEqual(["Net 45 unless agreed", "Net 30 unless agreed"]);
});

test("moving a resource to another function takes an admin, and no open requests", async () => {
  // a budget on the ledger system, and an open request about it
  const b = await as("eve", "todo_raise", { type: "resource_budget_crud", payload: { op: "create", budget: { resource: res.tool, members: [who.eve!.person_id], access: read } } });
  await as("bo", "todo_resolve", { id: b.id, outcome: "approved" });
  const open = await as("eve", "todo_raise", { type: "resource_consumption_approval", payload: { resource: res.tool, access: read, purpose: "audit" } });

  // a budget still grants read: the level cannot be dropped from under it
  await expect(as("bo", "resource_update", { resource: res.tool, access_levels: [{ enum: "access_level", value: "write" }] })).rejects.toThrow(/grants "read"/);
  await expect(as("bo", "resource_transfer", { resource: res.tool, to: fn.Engineering })).rejects.toThrow(NOT_ADMIN);
  await expect(as("ada", "resource_transfer", { resource: res.tool, to: fn.Engineering })).rejects.toThrow(new RegExp(`${open.id} about ${res.tool} are still open`));
  await as("eve", "todo_set_state", { id: open.id, state: "withdrawn" });
  await expect(as("ada", "resource_transfer", { resource: res.tool, to: fn.Finance })).rejects.toThrow(/already belongs/);

  const moved = await as("ada", "resource_transfer", { resource: res.tool, to: fn.Engineering });
  expect(moved).toMatchObject({ from: fn.Finance, to: fn.Engineering, approval_rules_dropped: 1 });
  expect(moved.budgets_moved.length).toBe(1);
  const eng = (await as("bo", "company", { function: fn.Engineering })).functions[0];
  expect(eng.owns.resources.map((r: any) => r.id)).toEqual([res.tool]);
  expect(eng.owns.allocations.map((x: any) => x.id)).toEqual(moved.budgets_moved);
  expect((await as("bo", "company", { function: fn.Finance })).functions[0].owns.approvals.length).toBe(1);
  // ownership moved with it
  await expect(as("bo", "resource_update", { resource: res.tool, name: "Ours" })).rejects.toThrow(/belongs to/);
  expect((await as("eve", "resource_update", { resource: res.tool, name: "Ledger" })).name).toBe("Ledger");
  const [chg] = await sql`select from_value, to_value from changes where entity = ${res.tool} and field = 'owner'`;
  expect(chg).toMatchObject({ from_value: fn.Finance, to_value: fn.Engineering });
});

test("the enum registry: admins edit unowned enums, the owning function edits its own", async () => {
  const version = async (key: string) => (await as("eve", "enums", { key }))[0].version;
  const v0 = await version("unit");
  await expect(as("bo", "enum_value_add", { key: "unit", value: "eur" })).rejects.toThrow(NOT_ADMIN);
  const added = await as("ada", "enum_value_add", { key: "unit", value: "eur", label: "Euro" });
  expect(added.version).toBe(v0 + 1);
  expect(added.values.find((v: any) => v.value === "eur")).toEqual({ value: "eur", label: "Euro" });
  await expect(as("ada", "enum_value_add", { key: "unit", value: "eur" })).rejects.toThrow(/already a value/);
  await expect(as("ada", "enum_value_add", { key: "nope", value: "x" })).rejects.toThrow(/unknown enum/);
  // the new unit is usable at once
  expect((await as("bo", "resource_update", { resource: res.cash, capacity: { quantity: 1, unit: { enum: "unit", value: "eur" } } })).capacity.unit.value).toBe("eur");

  await expect(as("bo", "enum_value_update", { key: "unit", value: "eur", deprecated: true })).rejects.toThrow(NOT_ADMIN);
  const dep = await as("ada", "enum_value_update", { key: "unit", value: "eur", deprecated: true, label: "Euro (retired)" });
  expect(dep.version).toBe(v0 + 2);
  expect(dep.values.find((v: any) => v.value === "eur")).toEqual({ value: "eur", label: "Euro (retired)", deprecated: true });
  await expect(as("bo", "resource_update", { resource: res.cash, capacity: { quantity: 2, unit: { enum: "unit", value: "eur" } } })).rejects.toThrow(/deprecated/);
  expect((await as("ada", "enum_value_update", { key: "unit", value: "eur", deprecated: true })).version).toBe(v0 + 2); // nothing changed: no new version

  // handed to Finance: its members maintain it now, admins do not
  await expect(as("bo", "enum_set_owner", { key: "unit", owner: fn.Finance })).rejects.toThrow(NOT_ADMIN);
  expect((await as("ada", "enum_set_owner", { key: "unit", owner: fn.Finance })).owner).toBe(fn.Finance);
  expect((await as("bo", "enum_value_add", { key: "unit", value: "gbp" })).version).toBe(v0 + 4);
  await expect(as("ada", "enum_value_add", { key: "unit", value: "chf" })).rejects.toThrow(/owned by/);
  await expect(as("eve", "enum_value_update", { key: "unit", value: "gbp", label: "Pound" })).rejects.toThrow(/owned by/);
  await expect(as("hal", "enum_value_update", { key: "unit", value: "gbp", label: "Pound" })).rejects.toThrow(/owned by/);
  expect((await as("bo", "enum_value_update", { key: "unit", value: "gbp", label: "Pound" })).values.find((v: any) => v.value === "gbp").label).toBe("Pound");

  await expect(as("bo", "enum_create", { key: "role", values: [{ value: "lead" }] })).rejects.toThrow(NOT_ADMIN);
  const role = await as("ada", "enum_create", { key: "role", owner: fn.Ops, values: [{ value: "lead" }, { value: "member" }] });
  expect(role).toEqual({ key: "role", version: 1, owner: fn.Ops, values: [{ value: "lead" }, { value: "member" }] });
  await expect(as("ada", "enum_create", { key: "role", values: [{ value: "x" }] })).rejects.toThrow(/already exists/);
  expect((await as("ada", "member_set", { function: fn.Finance, person: who.bo!.person_id, role: { enum: "role", value: "lead" } })).role.value).toBe("lead");

  const history = await as("ada", "audit", { entity: ws, field: "enums.unit" });
  expect(history.changes.map((c: any) => c.field)).toEqual(
    expect.arrayContaining(["enums.unit.values.eur", "enums.unit.values.eur.deprecated", "enums.unit.values.eur.label", "enums.unit.owner", "enums.unit.version", "enums.unit.values.gbp"]),
  );
});

test("enum edits that would strand stored data are refused", async () => {
  // a live budget counted in usd per month, and TODOs sitting in the open state
  const t = await as("eve", "todo_raise", {
    type: "resource_budget_crud",
    payload: { op: "create", budget: { resource: res.cash, members: [who.eve!.person_id], limit: { quantity: 1000, unit: usd }, period: { enum: "period", value: "month" } } },
  });
  await as("bo", "todo_resolve", { id: t.id, outcome: "approved" });
  await as("eve", "todo_raise", { type: "context_clarification", to: fn.Finance, payload: { question: "Which cost centre?" } });
  await as("ada", "enum_set_owner", { key: "unit", owner: null });

  const edit = (key: string, value: string, change: Record<string, unknown>) => as("ada", "enum_value_update", { key, value, ...change });
  await expect(edit("todo_state", "open", { initial: false })).rejects.toThrow(/no initial value/);
  await expect(edit("todo_state", "open", { deprecated: true })).rejects.toThrow(/no initial value/);
  await expect(edit("artifact_status", "draft", { initial: null })).rejects.toThrow(/no initial value/);
  await expect(edit("todo_state", "resolved", { deprecated: true })).rejects.toThrow(/terminal value with no meaning/);
  await expect(edit("todo_state", "resolved", { means: "positive" })).rejects.toThrow(/terminal value with no meaning/);
  await expect(edit("todo_state", "open", { means: "held" })).rejects.toThrow(/stored record/);
  await expect(edit("todo_state", "open", { terminal: true })).rejects.toThrow(/open record/);
  await expect(edit("todo_outcome", "approved", { means: "negative" })).rejects.toThrow(/stored record/);
  await expect(edit("unit", "usd", { deprecated: true })).rejects.toThrow(/live budget/);
  await expect(edit("period", "month", { deprecated: true })).rejects.toThrow(/live budget/);
  await expect(edit("period", "month", { months: 2 })).rejects.toThrow(/counted per "month"/);
  await expect(edit("period", "week", { months: 1 })).rejects.toThrow(/not both/);
  await expect(edit("todo_state", "on_hold", { next: ["open", "limbo"] })).rejects.toThrow(/does not have: limbo/);
  await expect(edit("todo_state", "withdrawn", { next: ["open"] })).rejects.toThrow(/terminal value has no following/);
  await expect(edit("todo_state", "limbo", { label: "x" })).rejects.toThrow(/not a value/);

  // what strands nothing goes through: a second initial state, transitions, an unused period's length
  const added = await as("ada", "enum_value_add", { key: "todo_state", value: "triage", means: "pending", initial: true, next: ["open", "on_hold"] });
  expect(added.values.find((v: any) => v.value === "triage")).toEqual({ value: "triage", means: "pending", initial: true, next: ["open", "on_hold"] });
  expect((await edit("todo_state", "triage", { initial: false, next: null })).values.find((v: any) => v.value === "triage")).toEqual({ value: "triage", means: "pending", initial: false });
  expect((await edit("todo_state", "on_hold", { next: ["open", "withdrawn", "resolved"] })).values.find((v: any) => v.value === "on_hold").next).toEqual(["open", "withdrawn", "resolved"]);
  expect((await edit("period", "week", { days: 5 })).values.find((v: any) => v.value === "week").days).toBe(5);
  // nothing above broke the flow that reads these enums
  const q = await as("eve", "todo_raise", { type: "context_clarification", to: fn.Finance, payload: { question: "Still works?" } });
  expect(q.state.value).toBe("open");
  expect((await as("bo", "todo_resolve", { id: q.id, outcome: "answered", answer: "yes" })).state.value).toBe("resolved");
});

test("schedules: a function runs its own harnesses in the background", async () => {
  await expect(as("eve", "schedule_create", { harness: lib.close, cron: "0 2 * * *", prompt: "Close the books" })).rejects.toThrow(/belongs to/);
  await expect(as("hal", "schedule_create", { harness: lib.close, cron: "0 2 * * *", prompt: "Close the books" })).rejects.toThrow(/not a current member/);
  await expect(as("bo", "schedule_create", { harness: lib.close, cron: "every night", prompt: "x" })).rejects.toThrow(/not a cron expression/);
  await expect(as("bo", "schedule_create", { harness: lib.delegate, cron: "0 2 * * *", prompt: "x" })).rejects.toThrow(/revoked/);
  await expect(as("bo", "schedule_create", { harness: lib.close, cron: "0 0 30 2 *", prompt: "x" })).rejects.toThrow(/never fires/);
  const s = await as("bo", "schedule_create", { harness: lib.close, cron: "0 2 * * *", prompt: "echo nightly" });
  expect(s).toMatchObject({ harness: lib.close, cron: "0 2 * * *", enabled: true });
  expect(new Date(s.next_run_at).getUTCHours()).toBe(2);
  expect(new Date(s.next_run_at).getTime()).toBeGreaterThan(Date.now());

  await expect(as("eve", "schedule_update", { schedule: s.id, prompt: "rm -rf" })).rejects.toThrow(/belongs to/);
  await expect(as("bo", "schedule_update", { schedule: s.id, cron: "61 * * * *" })).rejects.toThrow(/not a cron expression/);
  const hourly = await as("bo", "schedule_update", { schedule: s.id, cron: "30 * * * *", prompt: "echo hourly" });
  expect(new Date(hourly.next_run_at).getUTCMinutes()).toBe(30);

  // switched off, the crons master leaves it alone even when due; switched on, it counts from now
  const off = await as("bo", "schedule_update", { schedule: s.id, enabled: false });
  expect(off.enabled).toBe(false);
  expect(off.next_run_at).toBeUndefined();
  await sql`update schedules set next_run_at = now() - interval '1 day' where id = ${s.id}`;
  expect(await tick(sql)).toBe(0);
  const on = await as("bo", "schedule_update", { schedule: s.id, enabled: true });
  expect(new Date(on.next_run_at).getTime()).toBeGreaterThan(Date.now());
  await sql`update schedules set next_run_at = now() - interval '1 minute' where id = ${s.id}`;
  expect(await tick(sql)).toBe(1);

  // queue one more by hand, and a one-off
  await expect(as("eve", "run_now", { schedule: s.id })).rejects.toThrow(/belongs to/);
  await expect(as("eve", "run_now", { harness: lib.close, prompt: "x" })).rejects.toThrow(/belongs to/);
  await expect(as("bo", "run_now", { harness: who.hal!.harness_id, prompt: "x" })).rejects.toThrow(/own harness/);
  await expect(as("bo", "run_now", {})).rejects.toThrow(/give `schedule`/);
  const now = await as("bo", "run_now", { schedule: s.id });
  expect(now).toMatchObject({ harness: lib.close, schedule: s.id, status: "queued" });
  const once = await as("agent", "run_now", { harness: lib.close, prompt: "echo once" }); // the function's agent may queue itself
  expect(once.schedule).toBeUndefined();

  // the compute area carries them out; stands in for the model with a command that prints and exits
  const options = { api_url: "", command: ["bun", "-e", "console.log('x'.repeat(5000) + ' done: ' + process.argv.at(-1)); process.exit(process.argv.at(-1) === 'echo once' ? 3 : 0)"] };
  while (await runNext(sql, options));
  const runs = await as("bo", "run_list");
  expect(runs.map((r: any) => [r.id, r.status])).toEqual([[once.id, "failed"], [now.id, "succeeded"], [expect.stringMatching(/^RUN-/), "succeeded"]]);
  expect(runs[0]).toMatchObject({ prompt: "echo once", exit_code: 3, output_cut: true });
  expect(runs[0].output_tail.length).toBe(4000);
  expect(runs[0].output_tail.trimEnd().endsWith("done: echo once")).toBe(true);
  expect(runs[2].schedule).toBe(s.id);
  expect((await as("bo", "run_list", { status: "failed" })).map((r: any) => r.id)).toEqual([once.id]);
  expect((await as("bo", "run_list", { schedule: s.id, limit: 1 })).map((r: any) => r.id)).toEqual([now.id]);
  // another function sees none of it, a former member is refused, an admin sees everything
  expect(await as("eve", "run_list")).toEqual([]);
  expect(await as("eve", "schedule_list")).toEqual([]);
  await expect(as("hal", "run_list")).rejects.toThrow(/not a current member/);
  await expect(as("hal", "schedule_list")).rejects.toThrow(/not a current member/);
  expect((await as("ada", "run_list")).length).toBe(3);

  const listed = await as("bo", "schedule_list");
  expect(listed).toEqual([expect.objectContaining({ id: s.id, harness: lib.close, harness_name: "Finance close", function: fn.Finance, cron: "30 * * * *", prompt: "echo hourly", enabled: true })]);
  expect(listed[0].last_run).toMatchObject({ id: now.id, status: "succeeded" });
  expect((await as("ada", "schedule_list", { harness: lib.close })).length).toBe(1);

  await expect(as("eve", "schedule_delete", { schedule: s.id })).rejects.toThrow(/belongs to/);
  expect(await as("bo", "schedule_delete", { schedule: s.id })).toEqual({ schedule: s.id, deleted: true });
  expect(await as("bo", "schedule_list")).toEqual([]);
  await expect(as("bo", "schedule_update", { schedule: s.id, enabled: true })).rejects.toThrow(/unknown schedule/);
  await sql`update schedules set next_run_at = now() - interval '1 minute' where id = ${s.id}`;
  expect(await tick(sql)).toBe(0); // a deleted schedule never fires again
  expect((await as("bo", "run_list")).length).toBe(3); // its runs are kept
  const history = await as("bo", "audit", { entity: s.id });
  expect(history.changes.map((c: any) => c.field)).toEqual(["deleted", "enabled", "enabled", "prompt", "cron", "created"]);
});

test("audit: the change history, newest first, paged, and only for what is yours", async () => {
  await expect(as("bo", "audit")).rejects.toThrow(NOT_ADMIN);
  await expect(as("eve", "audit", { entity: fn.Finance })).rejects.toThrow(/neither yours/);
  await expect(as("eve", "audit", { entity: res.cash })).rejects.toThrow(/neither yours/);
  await expect(as("hal", "audit", { entity: fn.Finance })).rejects.toThrow(/neither yours/);
  await expect(as("bo", "audit", { entity: who.eve!.person_id })).rejects.toThrow(/neither yours/);
  await expect(as("bo", "audit", { entity: ws })).rejects.toThrow(/neither yours/);
  await expect(as("ada", "audit", { before: "yesterday" })).rejects.toThrow(/`next` value/);

  // what your function owns, and what is your own
  expect((await as("bo", "audit", { entity: res.cash })).changes.length).toBeGreaterThan(4);
  expect((await as("bo", "audit", { entity: lib.close })).changes.map((c: any) => c.field)).toEqual(["players", "players", "created"]);
  expect((await as("bo", "audit", { entity: who.bo!.person_id })).changes.some((c: any) => c.field === "admin")).toBe(true);
  expect((await as("hal", "audit", { entity: who.hal!.device_id })).changes.map((c: any) => c.field)).toEqual(["enrolled"]);
  expect((await as("eve", "audit", { entity: res.tool })).changes[0]).toMatchObject({ field: "name", to: "Ledger", by: who.eve!.harness_id });

  // the whole workspace, a page at a time, with nothing skipped or repeated
  const [{ n }] = await sql`select count(*)::int as n from changes where workspace_id = ${ws}`;
  const seen: any[] = [];
  let before: string | undefined;
  do {
    const page = await as("ada", "audit", { limit: 25, before });
    expect(page.changes.length).toBeLessThanOrEqual(25);
    seen.push(...page.changes);
    before = page.next;
  } while (before);
  expect(seen.length).toBe(n);
  expect(new Set(seen.map((c) => c.id)).size).toBe(n);
  const order = seen.map((c) => [new Date(c.at).getTime(), Number(c.id.split("-")[1])] as const);
  for (let i = 1; i < order.length; i++) {
    const [a, b] = [order[i - 1]!, order[i]!];
    expect(a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])).toBe(true);
  }
  expect(seen[seen.length - 1]).toMatchObject({ entity: fn.Finance, field: "created", by: who.ada!.harness_id });
  // and the ledger itself cannot be rewritten
  await expect(sql`delete from changes where id = ${seen[0].id}`.execute()).rejects.toThrow(/append-only/);
});

test("a workspace run this way still exports in the shape of the schema", async () => {
  const doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  expect(doc.functions.map((f: any) => f.name).sort()).toEqual(["Engineering", "Finance", "Legal", "Ops"]);
  expect(doc.functions.find((f: any) => f.id === fn.Finance)!.escalates_to).toBe(who.ada!.person_id);
});
