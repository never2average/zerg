// Session transcripts and sharing, through MCP over HTTP, against a real Postgres
// (DATABASE_URL) and a real S3-compatible store: the MinIO in docker-compose.yml,
// unless S3_* says otherwise (test/env.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "@zerg/db";
import { validateWorkspace } from "@zerg/schema";
import { exportWorkspace } from "../src/export";
import { deleteObject, getObject, listObjects } from "../src/objectstore";
import { handle } from "../src/server";
import { addFunction, addHarness, addPerson, createWorkspace, enrolDevice } from "../src/setup";

let server: ReturnType<typeof Bun.serve>;
let ws: string;
const fn: Record<string, string> = {};
const who: Record<string, { person_id: string; harness_id: string; token: string; device_id: string }> = {};

async function as(name: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}mcp`), { requestInit: { headers: { authorization: `Bearer ${who[name]!.token}` } } }));
  const r: any = await client.callTool({ name: tool, arguments: args });
  await client.close();
  const text = r.content[0].text as string;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: handle });
  ws = await createWorkspace(sql, "Sessions Co");
  for (const f of ["Engineering", "Finance", "Infosec"]) fn[f] = await addFunction(sql, ws, f);
  for (const [name, f] of [["asha", "Engineering"], ["eli", "Engineering"], ["bo", "Finance"], ["cy", "Infosec"], ["dee", "Infosec"]] as const) {
    const p = await addPerson(sql, ws, { name, function_id: fn[f]! });
    const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop" });
    const [dev] = await sql`select device_id from api_keys where key_id = ${d.token.split("_")[1]!}`;
    who[name] = { ...p, token: d.token, device_id: dev.device_id };
  }
});
afterAll(async () => {
  await server.stop(true);
});

let ses: string;
let uri: string;

test("lines are appended as numbered parts in the object store, each in the platform's envelope", async () => {
  const s = await as("asha", "session_start", {});
  ses = s.id;
  uri = s.uri;
  expect(uri).toBe(`${process.env.ZERG_OBJECT_STORE_URL}/${ws}/${who.asha!.harness_id}/${ses}.jsonl`);
  expect((await as("asha", "session_read", { id: ses })).lines).toEqual([]);
  // a test database that was dropped and recreated mints the same ids again: clear what an earlier run left at this address
  for (const stale of await listObjects(`${uri}/`)) await deleteObject(stale);

  const first = JSON.stringify({ role: "user", text: "ship it?" });
  expect(await as("asha", "session_append", { id: ses, lines: [first, "not json at all"] })).toEqual({ id: ses, first: 1, last: 2 });
  expect(await as("asha", "session_append", { id: ses, lines: ["third\nwith a newline"] })).toEqual({ id: ses, first: 3, last: 3 });

  // what is really in the bucket: two part objects under the session's address
  const parts = await listObjects(`${uri}/`);
  expect(parts).toEqual([`${uri}/00000001.jsonl`, `${uri}/00000002.jsonl`]);
  const stored = (await getObject(parts[0]!)).trimEnd().split("\n").map((l) => JSON.parse(l));
  expect(stored.length).toBe(2);
  expect(stored[0]).toEqual({ id: 1, by: who.asha!.harness_id, person: who.asha!.person_id, device: who.asha!.device_id, at: stored[0].at, content: first });
  expect(new Date(stored[0].at).getTime()).toBeGreaterThan(Date.now() - 60_000);

  const all = await as("asha", "session_read", { id: ses });
  expect(all.lines.map((l: any) => l.id)).toEqual([1, 2, 3]);
  expect(all.lines.map((l: any) => l.content)).toEqual([first, "not json at all", "third\nwith a newline"]);
  expect(all.next).toBeUndefined();
  expect((await as("asha", "session_read", { id: ses, from: 3 })).lines.map((l: any) => l.id)).toEqual([3]);
  const page = await as("asha", "session_read", { id: ses, limit: 1 });
  expect(page.lines.map((l: any) => l.id)).toEqual([1]);
  expect(page.next).toBe(2);
  expect((await as("asha", "session_read", { id: ses, from: 4 })).lines).toEqual([]);

  await expect(as("asha", "session_append", { id: ses, lines: [] })).rejects.toThrow();
  await expect(as("asha", "session_read", { id: "SES-0" })).rejects.toThrow(/unknown session/);
  await expect(sql`update session_parts set line_count = 9 where session_id = ${ses}`.execute()).rejects.toThrow(/append-only/);
});

test("concurrent appends keep line ids unique and in order", async () => {
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => as("asha", "session_append", { id: ses, lines: [`c${i}a`, `c${i}b`] })));
  expect(results.map((r) => r.first).sort((a, b) => a - b)).toEqual([4, 6, 8, 10, 12, 14]);
  const { lines } = await as("asha", "session_read", { id: ses, from: 4 });
  expect(lines.map((l: any) => l.id)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  // each call's two lines stayed together
  for (let i = 0; i < lines.length; i += 2) expect(lines[i].content.slice(0, 2)).toBe(lines[i + 1].content.slice(0, 2));
});

test("a session belongs to the harness's TODO list: anyone acting as that harness reads and appends", async () => {
  const shared = await addHarness(sql, ws, { name: "Eng on-call", function_id: fn.Engineering! });
  await as("asha", "harness_switch", { harness: shared });
  const s = await as("asha", "session_start", {});
  await as("asha", "session_append", { id: s.id, lines: ["from asha"] });
  // her personal harness's session is not in this list
  expect((await as("asha", "session_list")).own.map((x: any) => x.id)).toEqual([s.id]);
  await expect(as("asha", "session_read", { id: ses })).rejects.toThrow(/not a session of this harness/);

  // eli has never been told about it; he switches to the same harness and picks it up
  await expect(as("eli", "session_read", { id: s.id })).rejects.toThrow(/not a session of this harness/);
  await as("eli", "harness_switch", { harness: shared });
  expect(await as("eli", "session_append", { id: s.id, lines: ["from eli"] })).toEqual({ id: s.id, first: 2, last: 2 });
  const { lines } = await as("eli", "session_read", { id: s.id });
  expect(lines.map((l: any) => [l.by, l.person, l.content])).toEqual([
    [shared, who.asha!.person_id, "from asha"],
    [shared, who.eli!.person_id, "from eli"],
  ]);
  expect((await as("eli", "session_list")).own[0]).toMatchObject({ id: s.id, lines: 2, harness: shared });
  await as("eli", "session_end", { id: s.id });
  expect((await as("eli", "session_list", { open_only: true })).own).toEqual([]);

  await as("asha", "harness_switch", { harness: who.asha!.harness_id });
  await as("eli", "harness_switch", { harness: who.eli!.harness_id });
  await expect(as("eli", "session_append", { id: s.id, lines: ["x"] })).rejects.toThrow(/not a session of this harness/);
});

test("sharing: read may only read, respond may append under its own account, and only the owner shares", async () => {
  await expect(as("bo", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);
  await expect(as("bo", "session_share", { id: ses, account: who.bo!.harness_id, can: "respond" })).rejects.toThrow(/only that harness/);
  await expect(as("asha", "session_share", { id: ses, can: "read" })).rejects.toThrow(/an account or a person/);
  await expect(as("asha", "session_share", { id: ses, account: who.bo!.harness_id, person: who.bo!.person_id, can: "read" })).rejects.toThrow(/an account or a person/);
  await expect(as("asha", "session_share", { id: ses, account: who.asha!.harness_id, can: "read" })).rejects.toThrow(/already belongs/);
  await expect(as("asha", "session_share", { id: ses, account: "ACC-0", can: "read" })).rejects.toThrow(/unknown or revoked account/);
  await expect(as("asha", "session_share", { id: ses, person: who.bo!.person_id, can: "read", until: "2020-01-01T00:00:00Z" })).rejects.toThrow(/in the past/);

  // by account, read only
  const shared = await as("asha", "session_share", { id: ses, account: who.bo!.harness_id, can: "read" });
  expect(shared.participants).toMatchObject([{ account: who.bo!.harness_id, can: "read", invited_by: who.asha!.harness_id }]);
  expect((await as("bo", "session_read", { id: ses, limit: 2 })).lines.length).toBe(2);
  await expect(as("bo", "session_append", { id: ses, lines: ["hi"] })).rejects.toThrow(/read only/);
  expect((await as("bo", "session_list")).shared).toMatchObject([{ id: ses, can: "read", harness: who.asha!.harness_id }]);
  expect((await as("bo", "session_list")).own).toEqual([]);

  // sharing again raises it to respond; the line is recorded under bo's account, person and device
  await as("asha", "session_share", { id: ses, account: who.bo!.harness_id, can: "respond" });
  const r = await as("bo", "session_append", { id: ses, lines: ["finance says yes"] });
  expect(r.first).toBe(16);
  const [line] = (await as("asha", "session_read", { id: ses, from: 16 })).lines;
  expect(line).toMatchObject({ id: 16, by: who.bo!.harness_id, person: who.bo!.person_id, device: who.bo!.device_id, content: "finance says yes" });
  // a participant cannot pass the session on, or drop others
  await expect(as("bo", "session_share", { id: ses, person: who.cy!.person_id, can: "read" })).rejects.toThrow(/only that harness/);
  await expect(as("bo", "session_unshare", { id: ses, account: who.bo!.harness_id })).rejects.toThrow(/only that harness/);

  // by person: it follows cy whichever harness cy has active
  const until = new Date(Date.now() + 3600_000).toISOString();
  await as("asha", "session_share", { id: ses, person: who.cy!.person_id, can: "read", until });
  const other = await addHarness(sql, ws, { name: "Infosec review", function_id: fn.Infosec! });
  await as("cy", "harness_switch", { harness: other });
  expect((await as("cy", "session_read", { id: ses, limit: 1 })).lines.length).toBe(1);
  await as("cy", "harness_switch", { harness: who.cy!.harness_id });
  // dee is in the same function but was not invited
  await expect(as("dee", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);

  // the export shows who can read now, and validates
  let doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  const exported = () => doc.harnesses.flatMap((h: any) => h.todos.sessions).find((s: any) => s.id === ses) as any;
  expect(exported().visible_to.sort()).toEqual([who.bo!.harness_id, who.cy!.person_id].sort());
  expect(exported().participants).toMatchObject([
    { account: who.bo!.harness_id, can: "respond", invited_by: who.asha!.harness_id },
    { person: who.cy!.person_id, can: "read", until },
  ]);

  // a share that has run out no longer lets anyone in, and leaves visible_to
  await sql`update session_participants set until = now() - interval '1 minute' where session_id = ${ses} and person_id = ${who.cy!.person_id}`;
  await expect(as("cy", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);
  doc = await exportWorkspace(sql, ws);
  expect(exported().visible_to).toEqual([who.bo!.harness_id]);
  expect(exported().participants.length).toBe(2);

  // unsharing shuts bo out at once, and every step is in the version history
  await expect(as("asha", "session_unshare", { id: ses, account: who.dee!.harness_id })).rejects.toThrow(/is not shared with/);
  expect((await as("asha", "session_unshare", { id: ses, account: who.bo!.harness_id })).participants.length).toBe(1);
  await expect(as("bo", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);
  await expect(as("bo", "session_append", { id: ses, lines: ["still here?"] })).rejects.toThrow(/has not been shared with you/);
  expect((await as("bo", "session_list")).shared).toEqual([]);
  const history = await sql`select from_value, to_value, by from changes where entity = ${ses} and field = ${"participants." + who.bo!.harness_id} order by at, id`;
  expect(history.map((c: any) => [c.from_value?.can ?? null, c.to_value?.can ?? null])).toEqual([[null, "read"], ["read", "respond"], ["respond", null]]);
  expect(history.every((c: any) => c.by === who.asha!.harness_id)).toBe(true);
  doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
  expect(exported().visible_to).toEqual([]);
});

test("a TODO that points at a session line is answered inline by the resolver", async () => {
  const about = (entry?: number) => [compact({ session: ses, entry })];
  const ask = (name: string, a: unknown[]) => as(name, "todo_raise", { type: "context_clarification", to: fn.Infosec, payload: { question: "May this leave the EU?" }, about: a });
  await expect(ask("bo", about(2))).rejects.toThrow(/only that harness can ask/);
  await expect(ask("asha", about(99))).rejects.toThrow(/has no line 99/);
  await expect(ask("asha", [{ entry: 2 }])).rejects.toThrow(/needs the "session"/);
  await expect(ask("asha", [{ session: ses, entry: 1 }, { session: ses, entry: 2 }])).rejects.toThrow(/one session only/);
  await expect(ask("asha", [{ session: ses, entry: 1.5 }])).rejects.toThrow(/whole number/);

  const t = await ask("asha", about(2));
  expect(t.about).toEqual([{ session: ses, entry: 2 }]);
  // the function asked can read the session for context without being a participant; others still cannot
  expect((await as("dee", "session_read", { id: ses, from: 2, limit: 1 })).lines[0].content).toBe("not json at all");
  await expect(as("dee", "session_append", { id: ses, lines: ["sneaking in"] })).rejects.toThrow(/read only/);
  await expect(as("bo", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);

  const before = (await as("asha", "session_list")).own.find((s: any) => s.id === ses).lines;
  const done = await as("dee", "todo_resolve", { id: t.id, outcome: "answered", answer: "No. EU only." });
  expect(done.resolution.entry).toBe(before + 1);
  expect(done.resolution.answer).toBe("No. EU only.");
  const [line] = (await as("asha", "session_read", { id: ses, from: done.resolution.entry })).lines;
  expect(line).toMatchObject({ id: done.resolution.entry, by: who.dee!.harness_id, person: who.dee!.person_id, device: who.dee!.device_id, at: done.resolution.at });
  expect(JSON.parse(line.content)).toEqual({ type: "todo_resolution", todo: t.id, in_reply_to: 2, outcome: "answered", answer: "No. EU only." });

  // a withdrawn TODO stops giving the function it asked a way in
  const t2 = await as("asha", "todo_raise", { type: "approach_approval", to: fn.Finance, payload: { summary: "Prepay" }, about: about() });
  expect((await as("bo", "session_read", { id: ses, limit: 1 })).lines.length).toBe(1);
  await as("asha", "todo_set_state", { id: t2.id, state: "withdrawn" });
  await expect(as("bo", "session_read", { id: ses })).rejects.toThrow(/has not been shared with you/);

  // a TODO with no session in its about is resolved as before, with no entry
  const plain = await as("asha", "todo_raise", { type: "context_clarification", to: fn.Infosec, payload: { question: "Anything else?" } });
  expect((await as("dee", "todo_resolve", { id: plain.id, outcome: "answered", answer: "No" })).resolution.entry).toBeUndefined();

  const doc = await exportWorkspace(sql, ws);
  expect(validateWorkspace(doc)).toEqual([]);
});

const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
