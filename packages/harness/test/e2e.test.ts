// The real harness, end to end: the zerg launcher starts pi, pi runs an agent
// loop against a scripted model server (no model API key), and the tool calls
// go over MCP to the API plane and land in a real Postgres (DATABASE_URL) and
// the real object store (test/env.ts says which).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getObject, listObjects } from "../../../apps/api/src/objectstore";
import { runNext } from "../../../apps/compute/src/index";
import { handle } from "../../../apps/api/src/server";
import { addFunction, addHarness, addPerson, createWorkspace, enrolDevice } from "../../../apps/api/src/setup";
import { sql } from "../../db/src/index";
import zergExtension, { call, readNewLines } from "../extension/zerg";
import { Tracker } from "@zerg/tracker";

const CLI = join(import.meta.dir, "../src/cli.ts");
const tmp = mkdtempSync(join(tmpdir(), "zerg-harness-"));
const home = join(tmp, "home");
const work = join(tmp, "work");
mkdirSync(work);

let api: ReturnType<typeof Bun.serve>;
let model: ReturnType<typeof Bun.serve>;
let ws: string;
let finance: string;
let asha: { person_id: string; harness_id: string; device_id: string; token: string };
let desk: string;

// what each server saw, so the test can say what the harness actually sent
const modelRequests: any[] = [];
const modelAuth: (string | null)[] = [];
const appends: { id: string; lines: string[]; accepted: boolean }[] = [];

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => p.text ?? "").join("") : "";

/** The scripted model: look at who you are, raise a TODO as that harness, then report. */
function nextMove(body: any): { tool?: { name: string; args: unknown }; text?: string } {
  // without the platform's tools there is nothing to work through: just answer
  if (!(body.tools ?? []).some((t: any) => t.function.name === "mcp__zerg__todo_raise")) return { text: "The platform is not reachable." };
  const results = (body.messages as any[]).filter((m) => m.role === "tool").map((m) => textOf(m.content));
  if (results.length === 0) return { tool: { name: "mcp__zerg__whoami", args: {} } };
  if (results.length === 1) {
    const me = JSON.parse(results[0]!);
    return {
      tool: {
        name: "mcp__zerg__todo_raise",
        args: { type: "context_clarification", to: finance, payload: { question: `${me.harness_name} asks: what is the cloud budget this quarter?` } },
      },
    };
  }
  return { text: `Raised ${JSON.parse(results[1]!).id}.` };
}

/** An OpenAI-compatible chat completions endpoint that streams the scripted move. */
async function modelServer(req: Request): Promise<Response> {
  if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
  const body = (await req.json()) as any;
  modelRequests.push(body);
  modelAuth.push(req.headers.get("authorization"));
  const move = nextMove(body);
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const n = modelRequests.length;
  const out = move.tool
    ? chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: move.tool.name, arguments: JSON.stringify(move.tool.args) } }] }) +
      chunk({}, "tool_calls")
    : chunk({ role: "assistant", content: move.text }) + chunk({}, "stop");
  const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`;
  return new Response(out + usage + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

/** The API plane itself, with a note taken of every session_append that passes through. */
async function apiServer(req: Request): Promise<Response> {
  let call: any;
  if (req.method === "POST") call = await req.clone().json().catch(() => undefined);
  const res = await handle(req);
  if (call?.method === "tools/call" && call.params?.name === "session_append") {
    const answer = (await res.clone().json().catch(() => ({}))) as any;
    appends.push({ ...call.params.arguments, accepted: !!answer.result && !answer.result.isError });
  }
  return res;
}

/** Run the launcher the way a person would, with nothing zerg-related inherited from this shell. */
async function zerg(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const { ZERG_API_URL: _u, ZERG_KEY: _k, ...clean } = process.env;
  const p = Bun.spawn(["bun", CLI, ...args], {
    cwd: work,
    env: { ...clean, ZERG_HOME: home, PI_OFFLINE: "1", ...env },
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}

const apiUrl = () => api.url.toString().replace(/\/$/, "");

beforeAll(async () => {
  model = Bun.serve({ port: 0, fetch: modelServer });
  api = Bun.serve({ port: 0, fetch: apiServer });

  ws = await createWorkspace(sql, "Harness Test Co");
  const engineering = await addFunction(sql, ws, "Engineering");
  finance = await addFunction(sql, ws, "Finance");
  const p = await addPerson(sql, ws, { name: "asha", function_id: engineering });
  const d = await enrolDevice(sql, ws, { person_id: p.person_id, kind: "laptop", label: "asha's laptop" });
  asha = { ...p, device_id: d.device_id, token: d.token };
  desk = await addHarness(sql, ws, { name: "Release desk", function_id: engineering, description: "Shared by Engineering" });

  // the scripted model, registered the way a person would add any compatible endpoint
  mkdirSync(join(home, "agent"), { recursive: true });
  writeFileSync(
    join(home, "agent", "models.json"),
    JSON.stringify({ providers: { scripted: { baseUrl: `${model.url}v1`, api: "openai-completions", apiKey: "$SCRIPTED_KEY", models: [{ id: "scripted" }] } } }),
  );
});

afterAll(async () => {
  await Promise.all([api.stop(true), model.stop(true)]);
  rmSync(tmp, { recursive: true, force: true });
});

test("login saves the connection for this device without showing the key", async () => {
  const bad = await zerg(["login", "--url", apiUrl(), "--key", "zk_KEY-1_nope"]);
  expect(bad.code).toBe(2);
  expect(existsSync(join(home, "config.json"))).toBe(false);

  const r = await zerg(["login", "--url", `${apiUrl()}/mcp`, "--key", asha.token]);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("asha's harness");
  expect(r.stdout + r.stderr).not.toContain(asha.token);
  expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
  // the key is in the vault and nowhere else: not in the connection file, not in what pi reads
  expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain(asha.token);
  expect(readFileSync(join(home, "agent", "mcp.json"), "utf8")).not.toContain(asha.token);
  expect(r.stdout).toContain("The key is kept in");
  // and there it is encrypted
  expect(readFileSync(join(home, "vault", "vault.json"), "utf8")).not.toContain(asha.token);
  expect(statSync(join(home, "vault", "vault.json")).mode & 0o777).toBe(0o600);
});

test("the vault holds the person's own keys, shows names only, and hands them to the harness", async () => {
  // a value given as an argument is not taken: only stdin is read
  expect((await zerg(["vault", "set", "SCRIPTED_KEY", "sk-on-the-command-line"])).code).toBe(2);
  const empty = await zerg(["vault", "set", "SCRIPTED_KEY"], {}, "");
  expect(empty.code).toBe(2);
  const set = await zerg(["vault", "set", "SCRIPTED_KEY"], {}, "sk-vault-secret-123\n");
  expect(set.code).toBe(0);
  expect((await zerg(["vault", "set", "lower_case"], {}, "x")).code).toBe(2);
  expect((await zerg(["vault", "set", "ZERG_KEY"], {}, "x")).code).toBe(2);
  const list = await zerg(["vault", "list"]);
  expect(list.stdout).toContain("SCRIPTED_KEY");
  expect(list.stdout).toContain("ZERG_KEY");
  expect(list.stdout).not.toContain("sk-vault-secret-123");
  expect(list.stdout).not.toContain(asha.token);

  // locked with a passphrase, nothing on the disk opens the vault: zerg needs the passphrase to start
  const pass = { ZERG_VAULT_PASSPHRASE: "correct horse battery" };
  expect((await zerg(["vault", "lock"], pass)).code).toBe(0);
  expect(existsSync(join(home, "vault", "device.key"))).toBe(false);
  const locked = await zerg(["status"]);
  expect(locked.code).toBe(2);
  expect(locked.stderr).toContain("locked with a passphrase");
  expect((await zerg(["status"], { ZERG_VAULT_PASSPHRASE: "wrong one" })).stderr).toContain("wrong passphrase");
  expect((await zerg(["status"], pass)).stdout).toContain("asha's harness");
  expect((await zerg(["vault", "unlock"], pass)).code).toBe(0);
  expect((await zerg(["status"])).code).toBe(0);
});

test("status says who I am, which harness, and whether the API plane is reachable", async () => {
  const r = await zerg(["status"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("Reachable  yes");
  expect(r.stdout).toContain(`asha's harness (${asha.harness_id})`);
  expect(r.stdout).toContain("Engineering");
  expect(r.stdout).toContain(asha.device_id);
  expect(r.stdout).toContain(`Release desk (${desk})`);
  expect(r.stdout + r.stderr).not.toContain(asha.token);

  const down = await zerg(["status"], { ZERG_API_URL: "http://127.0.0.1:9", ZERG_KEY: asha.token });
  expect(down.code).toBe(1);
  expect(down.stdout).toContain("Reachable  no");
  expect(down.stdout + down.stderr).not.toContain(asha.token);
});

test("the harness works a task through the platform: a real agent loop raises a TODO", async () => {
  const r = await zerg(["-p", "--model", "scripted/scripted", "Ask Finance what the cloud budget is this quarter."]);
  if (r.code !== 0) console.error(r.stdout, r.stderr);
  expect(r.code).toBe(0);

  // the loop ran: whoami, then todo_raise built from what whoami answered, then the final message
  expect(modelRequests.length).toBe(3);
  // the model provider's key came out of the vault: it is in no file pi reads and was not in the shell
  expect(new Set(modelAuth)).toEqual(new Set(["Bearer sk-vault-secret-123"]));
  const declared = modelRequests[0].tools.map((t: any) => t.function.name);
  expect(declared).toContain("mcp__zerg__whoami");
  expect(declared).toContain("mcp__zerg__todo_raise");
  // the launcher's system prompt addition reached the model
  expect(JSON.stringify(modelRequests[0].messages)).toContain("Working inside a company");

  const todos = await sql`select * from todos where workspace_id = ${ws}`;
  expect(todos.length).toBe(1);
  const todo = todos[0]!;
  expect(todo.raised_by).toBe(asha.harness_id);
  expect(todo.to_function).toBe(finance);
  expect(todo.type).toBe("context_clarification");
  expect(todo.payload.question).toBe("asha's harness asks: what is the cloud budget this quarter?");
  expect(todo.state_means).toBe("pending");
  expect(r.stdout.trim()).toBe(`Raised ${todo.id}.`);

  // the session is on the harness's TODO list, tagged with this device, and closed when pi exited
  const sessions = await sql`select * from sessions where workspace_id = ${ws}`;
  expect(sessions.length).toBe(1);
  const session = sessions[0]!;
  expect(session.harness_id).toBe(asha.harness_id);
  expect(session.device_id).toBe(asha.device_id);
  expect(session.person_id).toBe(asha.person_id);
  expect(session.ended_at).not.toBeNull();

  // the transcript pi wrote went to the API plane, whole and in order
  const sent = appends.filter((a) => a.id === session.id).flatMap((a) => a.lines);
  const entries = sent.map((l) => JSON.parse(l));
  expect(entries[0].type).toBe("session");
  const said = JSON.stringify(entries);
  expect(said).toContain("Ask Finance what the cloud budget is this quarter.");
  expect(said).toContain("mcp__zerg__todo_raise");
  expect(said).toContain(`Raised ${todo.id}.`);

  // and it is what the platform now holds: read back over MCP, each line as pi wrote it,
  // in the platform's envelope naming this harness and device, with the bytes in the object store
  expect(appends.every((a) => a.accepted)).toBe(true);
  const kept = await call({ url: apiUrl(), key: asha.token }, "session_read", { id: session.id });
  expect(kept.lines.map((l: any) => l.content)).toEqual(sent);
  expect(new Set(kept.lines.map((l: any) => `${l.by} ${l.device}`))).toEqual(new Set([`${asha.harness_id} ${asha.device_id}`]));
  const parts = await listObjects(`${session.uri}/`);
  expect(parts.length).toBeGreaterThan(0);
  const stored = (await Promise.all(parts.map(getObject))).join("").trim().split("\n").map((l) => JSON.parse(l).content);
  expect(stored).toEqual(sent);
}, 120_000);

test("with the API plane unreachable the session still runs and finishes", async () => {
  const before = modelRequests.length;
  // port 9 (discard) refuses connections: pi's MCP client and the extension both find nobody home
  const r = await zerg(["-p", "--model", "scripted/scripted", "Say something."], { ZERG_API_URL: "http://127.0.0.1:9", ZERG_KEY: asha.token });
  if (r.code !== 0) console.error(r.stdout, r.stderr);
  expect(r.code).toBe(0);
  expect(modelRequests.length).toBe(before + 1);
  expect(r.stdout.trim()).toBe("The platform is not reachable.");
  expect(r.stdout + r.stderr).not.toContain(asha.token);
}, 120_000);

test("transcript lines the API plane did not take are sent again on the next flush", async () => {
  // a stand-in API plane that can be switched off, driving the extension's own handlers
  let up = false;
  const got: string[] = [];
  let ended = 0;
  const plane = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (!up) return new Response("down", { status: 503 });
      const { params } = (await req.json()) as any;
      const answer = (v: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
      if (params.name === "whoami") return answer({ harness_id: "HAR-1", harness_name: "h", function_id: "FUN-1", function_name: "f", person_id: "PER-1", device_id: "DEV-1" });
      if (params.name === "session_start") return answer({ id: "SES-1", uri: "s3://b/SES-1.jsonl" });
      if (params.name === "session_append") got.push(...params.arguments.lines);
      if (params.name === "session_end") ended++;
      return answer(params.name === "inbox" ? [] : {});
    },
  });
  const file = join(tmp, "session.jsonl");
  writeFileSync(file, '{"type":"session"}\n{"n":1}\n');

  const on: Record<string, (event: any, ctx: any) => unknown> = {};
  const saved = { url: process.env.ZERG_API_URL, key: process.env.ZERG_KEY };
  process.env.ZERG_API_URL = plane.url.toString().replace(/\/$/, "");
  process.env.ZERG_KEY = "zk_KEY-1_x";
  try {
    zergExtension({ on: (name: string, fn: any) => (on[name] = fn), registerCommand: () => {}, registerTool: () => {} } as any);
  } finally {
    for (const [k, v] of [["ZERG_API_URL", saved.url], ["ZERG_KEY", saved.key]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  const ctx = { hasUI: false, sessionManager: { getSessionFile: () => file } };
  const settle = () => new Promise((r) => setTimeout(r, 300));

  on.session_start!({}, ctx);
  const t0 = Date.now();
  on.turn_end!({}, ctx);
  expect(Date.now() - t0).toBeLessThan(50); // a flush is never waited for
  await settle();
  expect(got).toEqual([]);

  up = true;
  appendFileSync(file, '{"n":2}\n{"n":3'); // the last line is still being written
  on.turn_end!({}, ctx);
  await settle();
  expect(got).toEqual(['{"type":"session"}', '{"n":1}', '{"n":2}']);

  appendFileSync(file, "}\n");
  await on.session_shutdown!({}, ctx);
  expect(got).toEqual(['{"type":"session"}', '{"n":1}', '{"n":2}', '{"n":3}']);
  expect(ended).toBe(1);
  await plane.stop(true);
});

test("a long transcript is read in batches that leave nothing out", () => {
  const file = join(tmp, "long.jsonl");
  const lines = Array.from({ length: 450 }, (_, i) => JSON.stringify({ i, text: "é".repeat(20) }));
  writeFileSync(file, lines.join("\n") + "\n");
  const batches = readNewLines(file, 0);
  expect(batches.length).toBe(3);
  expect(batches.flatMap((b) => b.lines)).toEqual(lines);
  expect(batches.at(-1)!.end).toBe(statSync(file).size);
  expect(readNewLines(file, batches[0]!.end).flatMap((b) => b.lines)).toEqual(lines.slice(200));
  expect(readNewLines(join(tmp, "absent.jsonl"), 0)).toEqual([]);
});

test("commands and status line: /whoami, /todos, /inbox, then /switch to a harness picked from the library", async () => {
  // RPC mode is pi with its UI spoken as JSON lines, so the test can read the status line and answer the picker
  const { ZERG_API_URL: _u, ZERG_KEY: _k, ...clean } = process.env;
  const p = Bun.spawn(["bun", CLI, "--mode", "rpc", "--model", "scripted/scripted"], {
    cwd: work,
    env: { ...clean, ZERG_HOME: home, PI_OFFLINE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const records: any[] = [];
  const waiting: { want: (r: any) => boolean; done: (r: any) => void }[] = [];
  void (async () => {
    let rest = "";
    for await (const bytes of p.stdout) {
      rest += new TextDecoder().decode(bytes);
      for (let nl = rest.indexOf("\n"); nl !== -1; nl = rest.indexOf("\n")) {
        const record = JSON.parse(rest.slice(0, nl));
        rest = rest.slice(nl + 1);
        records.push(record);
        for (const w of waiting.filter((w) => w.want(record))) {
          waiting.splice(waiting.indexOf(w), 1);
          w.done(record);
        }
      }
    }
  })();
  /** The next record from pi that fits, counting ones already seen after `since`. */
  const next = (what: string, want: (r: any) => boolean, since = 0) =>
    new Promise<any>((done, fail) => {
      const seen = records.slice(since).find(want);
      if (seen) return done(seen);
      waiting.push({ want, done });
      setTimeout(() => fail(new Error(`pi never sent: ${what}`)), 20_000);
    });
  const say = (record: unknown) => {
    p.stdin.write(JSON.stringify(record) + "\n");
    p.stdin.flush();
  };
  const ui = (method: string, text: string) => (r: any) =>
    r.type === "extension_ui_request" && r.method === method && JSON.stringify(r).includes(text);

  try {
    await next("status line", ui("setStatus", "asha's harness · Engineering · inbox 0"));

    let mark = records.length;
    say({ type: "prompt", message: "/whoami" });
    const who = await next("/whoami", ui("notify", asha.harness_id), mark);
    expect(who.message).toContain("Engineering");
    expect(who.message).toContain(asha.device_id);
    expect(who.message).not.toContain(asha.token);

    mark = records.length;
    say({ type: "prompt", message: "/todos" });
    const mine = await next("/todos", ui("notify", "Context clarifications (1)"), mark);
    expect(mine.message).toContain("what is the cloud budget this quarter?");
    expect(mine.message).toContain("Budget changes (0)");

    mark = records.length;
    say({ type: "prompt", message: "/inbox" });
    await next("/inbox", ui("notify", "Inbox is empty"), mark);

    mark = records.length;
    say({ type: "prompt", message: "/switch" });
    const pick = await next("the harness picker", (r) => r.type === "extension_ui_request" && r.method === "select", mark);
    // only harnesses this person may switch to, and not the one already active
    expect(pick.options.length).toBe(1);
    expect(pick.options[0]).toContain("Release desk");
    say({ type: "extension_ui_response", id: pick.id, value: pick.options[0] });
    const now = await next("the new identity", ui("notify", "Now acting as Release desk"), mark);
    expect(now.message).toContain(desk);
    expect(now.message).toContain("Engineering");
    await next("the new status line", ui("setStatus", "Release desk · Engineering · inbox 0"), mark);
  } finally {
    p.stdin.end();
    const code = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r("still running"), 15_000))]);
    if (code === "still running") p.kill();
  }

  const [person] = await sql`select active_harness from people where id = ${asha.person_id}`;
  expect(person!.active_harness).toBe(desk);
  // the conversation was one session under each harness it was held as, both on this device, both closed
  const sessions = await sql`select harness_id, device_id, ended_at from sessions where workspace_id = ${ws} order by started_at desc limit 2`;
  expect(sessions.map((s: any) => s.harness_id)).toEqual([desk, asha.harness_id]);
  expect(sessions.every((s: any) => s.device_id === asha.device_id && s.ended_at !== null)).toBe(true);
  // and the switch is in the version history
  const changes = await sql`select to_value from changes where entity = ${asha.person_id} and field = 'active_harness'`;
  expect(changes.map((c: any) => c.to_value)).toContain(desk);
}, 60_000);

test("the local TODO list tracker keeps this device's copy, and is what /todos shows when the API plane is out of reach", async () => {
  // the runs above left a copy for each harness this device acted as
  const mine = JSON.parse(readFileSync(join(home, "tracker", `${asha.harness_id}.json`), "utf8"));
  expect(mine.mirror.harness_name).toBe("asha's harness");
  expect(mine.mirror.todos.context_clarification.map((t: any) => t.payload.question)).toContain("asha's harness asks: what is the cloud budget this quarter?");
  expect(Object.keys(mine.mirror.todos)).toEqual(["context_clarification", "approach_approval", "resource_consumption_approval", "resource_budget_crud"]);
  expect(readFileSync(join(home, "tracker", "active"), "utf8")).toBe(desk);
  expect(statSync(join(home, "tracker", `${asha.harness_id}.json`)).mode & 0o777).toBe(0o600);

  // give the active harness something to track, let one run pick it up, then cut the platform off
  await call({ url: apiUrl(), key: asha.token }, "todo_raise", { type: "context_clarification", to: finance, payload: { question: "who signs off the release?" } });
  expect((await zerg(["-p", "--model", "scripted/scripted", "Say something."])).code).toBe(0);
  const off = await zerg(["-p", "/todos"], { ZERG_API_URL: "http://127.0.0.1:9", ZERG_KEY: asha.token });
  expect(off.code).toBe(0);
  expect(off.stderr).toContain("out of reach");
  expect(off.stderr).toContain("Release desk");
  expect(off.stderr).toContain("who signs off the release?");
  expect(off.stdout + off.stderr).not.toContain(asha.token);
}, 120_000);

test("notes stay on the device; a TODO queued while the platform is out of reach is raised when it is back", async () => {
  // what the two files installed for pi are: the extension, and the tracker package beside it
  expect(existsSync(join(home, "agent", "extensions", "zerg", "tracker.ts"))).toBe(true);
  expect(readFileSync(join(home, "agent", "extensions", "zerg", "index.ts"), "utf8")).toContain('from "./tracker.ts"');

  const t = new Tracker(join(home, "tracker"), desk);
  t.addNote("draft the release checklist");
  const q = t.queue({ type: "context_clarification", to: finance, payload: { question: "queued offline: is the freeze lifted?" } });
  const bad = t.queue({ type: "context_clarification", payload: { question: "queued with nobody to ask" } });

  // out of reach: the lists are shown from this device, and nothing is sent
  const dead = { ZERG_API_URL: "http://127.0.0.1:9", ZERG_KEY: asha.token };
  const notes = await zerg(["-p", "/notes"], dead);
  expect(notes.stderr).toContain("draft the release checklist");
  const waiting = await zerg(["-p", "/outbox"], dead);
  expect(waiting.stderr).toContain(`${q.id}  waiting`);
  expect(t.read().outbox.length).toBe(2);

  // back in reach: one run sends the outbox in order
  expect((await zerg(["-p", "--model", "scripted/scripted", "Say something."])).code).toBe(0);
  const raised = await sql`select raised_by, to_function from todos where workspace_id = ${ws} and payload->>'question' = 'queued offline: is the freeze lifted?'`;
  expect(raised).toHaveLength(1);
  expect(raised[0]).toMatchObject({ raised_by: desk, to_function: finance });
  // the one the platform refused is kept with its reason, and the note never left the device
  const left = t.read();
  expect(left.outbox.map((x) => x.id)).toEqual([bad.id]);
  expect(left.outbox[0]!.refused).toMatch(/which function/);
  expect(left.notes.map((n) => n.text)).toEqual(["draft the release checklist"]);
  expect((await sql`select count(*)::int as n from todos where workspace_id = ${ws} and payload::text like '%release checklist%'`)[0]!.n).toBe(0);
  // a second run does not raise it again
  expect((await zerg(["-p", "--model", "scripted/scripted", "Say something."])).code).toBe(0);
  expect((await sql`select count(*)::int as n from todos where workspace_id = ${ws} and payload->>'question' = 'queued offline: is the freeze lifted?'`)[0]!.n).toBe(1);
}, 120_000);

test("logout forgets the connection on this device", async () => {
  const r = await zerg(["logout"]);
  expect(r.code).toBe(0);
  expect(existsSync(join(home, "config.json"))).toBe(false);
  expect(existsSync(join(home, "tracker"))).toBe(false);
  // the platform key is gone from the vault; the person's own key is still theirs
  const kept = (await zerg(["vault", "list"])).stdout;
  expect(kept).toContain("SCRIPTED_KEY");
  expect(kept).not.toContain("ZERG_KEY");
  const s = await zerg(["status"]);
  expect(s.code).toBe(1);
  expect(s.stdout).toContain("Not connected");
  const run = await zerg(["-p", "hello"]);
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("Not connected");

  // the key still works after a plain logout; with --revoke it is ended on the platform too
  expect((await zerg(["login", "--url", apiUrl(), "--key", asha.token])).code).toBe(0);
  const gone = await zerg(["logout", "--revoke"]);
  expect(gone.code).toBe(0);
  expect(gone.stdout).toContain("Revoked KEY-");
  expect(gone.stdout + gone.stderr).not.toContain(asha.token);
  expect(existsSync(join(home, "config.json"))).toBe(false);
  await expect(call({ url: apiUrl(), key: asha.token }, "whoami")).rejects.toThrow(/401/);
});

test("the compute area runs the same harness as a background agent, and its transcript is kept", async () => {
  // a harness of Engineering's with no person behind it, and one run queued for it
  const agent = await addHarness(sql, ws, { name: "Budget watcher", function_id: (await sql`select function_id from harnesses where id = ${desk}`)[0]!.function_id });
  // OPS-prompt-as-argv: a prompt is text, whatever it starts with. As an argument this one would be read as an option.
  const prompt = "--budget check: ask Finance what the cloud budget is this quarter.";
  const [queued] = await sql`insert into runs (workspace_id, harness_id, prompt) values (${ws}, ${agent}, ${prompt}) returning id`;
  // the model a background agent uses is the agent directory's default
  writeFileSync(join(home, "agent", "settings.json"), JSON.stringify({ defaultProvider: "scripted", defaultModel: "scripted" }));

  const before = modelRequests.length;
  // the real compute loop body: a key for this run only, the zerg launcher, pi, the scripted model.
  // The run gets a home of its own; which model it uses comes from the agent directory named here.
  expect(await runNext(sql, { api_url: apiUrl(), agent_home: join(home, "agent"), env: { PI_OFFLINE: "1", SCRIPTED_KEY: "sk-for-the-agent" } })).toBe(queued!.id);

  const [run] = await sql`select status, exit_code, output from runs where id = ${queued!.id}`;
  if (run!.status !== "succeeded") console.error(run!.output);
  expect(run!.status).toBe("succeeded");
  expect(modelRequests.length).toBe(before + 3);
  // the model was asked exactly what the run was queued with
  expect(textOf((modelRequests[before].messages as any[]).filter((m) => m.role === "user").at(-1).content)).toContain(prompt);
  const [todo] = await sql`select id, to_function, payload from todos where raised_by = ${agent}`;
  expect(todo!.to_function).toBe(finance);
  expect(todo!.payload.question).toBe("Budget watcher asks: what is the cloud budget this quarter?");
  expect(run!.output.trim()).toBe(`Raised ${todo!.id}.`);

  // it acted with nobody present, on the compute area's own device, with a key that ended with the run
  const [session] = await sql`select s.*, d.label, d.kind from sessions s join devices d on d.id = s.device_id where s.harness_id = ${agent}`;
  expect(session!.person_id).toBeNull();
  expect(session!.label).toStartWith("compute:");
  expect(session!.kind).toEqual({ enum: "device_kind", value: "server" });
  expect(session!.ended_at).not.toBeNull();
  const keys = await sql`select revoked_at from api_keys where harness_id = ${agent}`;
  expect(keys.length).toBe(1);
  expect(keys[0]!.revoked_at).not.toBeNull();

  // and what it did is in the object store, under the agent's own TODO list
  const parts = await listObjects(`${session!.uri}/`);
  const stored = (await Promise.all(parts.map(getObject))).join("");
  expect(stored).toContain("mcp__zerg__todo_raise");
  expect(stored).toContain(`Raised ${todo!.id}.`);
}, 120_000);
