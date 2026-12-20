// bun scripts/e2e.ts --api <url> --db <postgres url>
// End-to-end check of a running platform. The database is touched once, for
// what "bun run bootstrap" does: a workspace with its first function, person
// and key. Everything after that goes the way harnesses go: over MCP, against
// the running API plane, with the transcripts in the running object store. The
// background runs are queued by the running crons master and carried out by
// the running compute area, which must be started with the stub agent:
//   ZERG_AGENT_CMD='["bun","/app/scripts/stub-agent.ts"]'
// Exits 0 when every check holds, 1 on the first mismatch.
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const api = (flag("--api") ?? process.env.ZERG_API_URL ?? "").replace(/\/+$/, "");
const db = flag("--db") ?? process.env.DATABASE_URL;
const runWait = Number(flag("--run-wait-ms") ?? 150_000);
if (!api || !db) {
  console.error("usage: bun scripts/e2e.ts --api <api url> --db <postgres url>   (or ZERG_API_URL and DATABASE_URL)");
  process.exit(2);
}
// @zerg/db reads this as it loads, so it is set before anything imports it
process.env.DATABASE_URL = db;
const { sql } = await import("../packages/db/src/index");
const { addFunction, addPerson, createWorkspace, enrolDevice } = await import("../apps/api/src/setup");
const { exportWorkspace } = await import("../apps/api/src/export");
const { validateWorkspace } = await import("../packages/schema/src/index");
const { tools: expected } = await import("../apps/api/src/tools");

let checks = 0;
class Mismatch extends Error {}
function check(what: string, ok: boolean, got?: unknown) {
  if (!ok) throw new Mismatch(`${what}${got === undefined ? "" : `\n  got: ${JSON.stringify(got)}`}`);
  checks++;
  console.log(`  ok  ${what}`);
}
const step = (title: string) => console.log(`\n${title}`);

const tokens: Record<string, string> = {};
const mcp = (token: string, body: unknown) =>
  fetch(`${api}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** Call a tool as someone. Returns the parsed result, or throws the platform's refusal text. */
async function as(name: string, tool: string, input: Record<string, unknown> = {}): Promise<any> {
  const r = await mcp(tokens[name]!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: input } });
  if (!r.ok) throw new Mismatch(`${tool} as ${name}: HTTP ${r.status} ${await r.text()}`);
  const result = ((await r.json()) as any).result;
  const text = result.content[0].text as string;
  if (result.isError) {
    // "internal error" is the server failing, not the platform saying no
    if (text === "internal error") throw new Mismatch(`${tool} as ${name}: internal error (see the API plane's log)`);
    throw new Error(text);
  }
  return JSON.parse(text);
}

/** The call must be refused, with a message that matches. */
async function refused(what: string, call: Promise<unknown>, message: RegExp) {
  try {
    await call;
  } catch (e) {
    if (e instanceof Mismatch) throw e;
    return check(`${what}: refused ("${(e as Error).message}")`, message.test((e as Error).message), (e as Error).message);
  }
  throw new Mismatch(`${what}: was allowed, expected a refusal matching ${message}`);
}

/** Wait for a background run to finish, as its function sees it through run_list. */
async function finished(what: string, filter: Record<string, unknown>, which: (run: any) => boolean = () => true): Promise<any> {
  const deadline = Date.now() + runWait;
  for (;;) {
    const run = (await as("bo", "run_list", { ...filter, limit: 50 })).find(which);
    if (run && (run.status === "succeeded" || run.status === "failed")) return run;
    if (Date.now() > deadline)
      throw new Mismatch(`${what} did not finish in ${runWait} ms (${run ? `status ${run.status}` : "never queued: is the crons master running?"}${run?.status === "queued" ? ": is the compute area running?" : ""})`);
    await Bun.sleep(1000);
  }
}

/** What the stub agent printed. Anything else means the compute area ran some other command. */
function stubOutput(run: any): any {
  try {
    return JSON.parse(run.output_tail.trim());
  } catch {
    throw new Mismatch(`the run's output is not the stub agent's: start the compute area with ZERG_AGENT_CMD='["bun","/app/scripts/stub-agent.ts"]'\n  got: ${String(run.output_tail).slice(0, 300)}`);
  }
}

const usd = { enum: "unit", value: "usd" };

// The every-minute schedule this script creates, until it has been deleted. Whatever way the script
// ends, the stack it leaves running must not go on queueing a run a minute.
let leftover: { schedule: string; harness: string; workspace: string } | undefined;

async function removeLeftoverSchedule() {
  if (!leftover) return;
  const { schedule, harness, workspace } = leftover;
  try {
    await as("bo", "schedule_delete", { schedule });
  } catch {
    // the API plane may be what failed: switch it off where the crons master reads it, on the record
    const { recordChange } = await import("../packages/db/src/index");
    await sql.begin(async (tx) => {
      const off = await tx`update schedules set enabled = false, deleted_at = now() where id = ${schedule} and deleted_at is null returning id`;
      if (off.length) await recordChange(tx, { workspace_id: workspace, by: harness, entity: schedule, field: "deleted", from: false, to: true });
    });
  }
  console.log(`  the every-minute schedule ${schedule} was removed`);
}

async function main() {
  step(`Server at ${api}`);
  const health = await fetch(`${api}/health`);
  check("/health answers 200", health.status === 200, health.status);
  const ready = await fetch(`${api}/ready`);
  check("/ready answers 200 with Postgres reachable", ready.status === 200 && ((await ready.json()) as any).ready === true, ready.status);
  const bad = await mcp("zk_KEY-1_nope", {});
  check("a bad key is turned away with 401", bad.status === 401, bad.status);

  step("Bootstrap: a workspace, its first function, its first person and their key");
  const ws = await createWorkspace(sql, `E2E Co ${new Date().toISOString()}`);
  const engineering = await addFunction(sql, ws, "Engineering");
  const asha = await addPerson(sql, ws, { name: "asha", function_id: engineering });
  tokens.asha = (await enrolDevice(sql, ws, { person_id: asha.person_id, kind: "laptop", label: "asha's laptop" })).token;
  const tools = ((await (await mcp(tokens.asha, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any).result.tools as { name: string }[];
  // the running image must be built from this source: same tools, each once
  const served = tools.map((t) => t.name).sort();
  check(`the API plane serves the ${expected.length} tools of this source tree, none twice`, JSON.stringify(served) === JSON.stringify(expected.map((t) => t.name).sort()), served.length);
  const big = await mcp(tokens.asha, "x".repeat(5 * 1024 * 1024));
  check("a 5 MiB request body is refused with 413", big.status === 413, big.status);

  step("The first person is the admin and sets up the company over MCP");
  check("asha is the workspace admin", JSON.stringify(await as("asha", "admin_list")) === JSON.stringify([{ id: asha.person_id, name: "asha" }]));
  const finance = (await as("asha", "function_create", { name: "Finance" })).id as string;
  const bo = await as("asha", "person_add", { name: "bo", function: finance });
  tokens.bo = (await as("asha", "device_enrol", { person: bo.person_id, kind: "laptop", label: "bo's laptop" })).token;
  const me = await as("bo", "whoami");
  check("bo connects with the key he was handed, as his own harness in Finance", me.harness_id === bo.harness_id && me.function_name === "Finance", me);
  await refused("bo, who is not an admin, creating a function", as("bo", "function_create", { name: "Shadow IT" }), /only a workspace admin/);
  const cloud = (await as("bo", "resource_create", { name: "Cloud spend", class: { enum: "resource_class", value: "money" } })).id as string;
  await refused("the admin changing a resource Finance owns", as("asha", "resource_update", { resource: cloud, name: "Mine" }), /belongs to/);
  const agent = (await as("asha", "harness_create", { name: "Nightly budget check", function: finance })).id as string;
  // every minute, so the crons master queues a run while the rest of this script goes on
  const prompt = `Check budgets near their limit (${ws})`;
  const schedule = (await as("bo", "schedule_create", { harness: agent, cron: "* * * * *", prompt })).id as string;
  leftover = { schedule, harness: agent, workspace: ws };
  console.log(`  workspace ${ws}: Engineering ${engineering}, Finance ${finance}, resource ${cloud}, background harness ${agent}, schedule ${schedule}`);
  const company = await as("bo", "company");
  check("the company graph lists both functions", JSON.stringify(company.functions.map((f: any) => f.name)) === '["Engineering","Finance"]', company.functions.map((f: any) => f.name));

  step("Consumption approval: Engineering asks, Finance decides");
  const spend = await as("asha", "todo_raise", { type: "resource_consumption_approval", payload: { resource: cloud, amount: { quantity: 5000, unit: usd }, purpose: "training run" } });
  check("the request is routed to the function that owns the resource", spend.to === finance, spend.to);
  check("it is in Finance's inbox", (await as("bo", "inbox")).some((t: any) => t.id === spend.id));
  await refused("the requester deciding its own request", as("asha", "todo_resolve", { id: spend.id, outcome: "approved" }), /another function/);
  const decided = await as("bo", "todo_resolve", { id: spend.id, outcome: "approved" });
  check("Finance approves it, in bo's name", decided.state.value === "resolved" && decided.resolution.person === bo.person_id, decided.state);
  check("the approval carries a signed grant", typeof decided.resolution.grant?.token === "string" && decided.resolution.grant.token.length > 20);

  step("Draw under the approval");
  const first = await as("asha", "draw", { resource: cloud, amount: { quantity: 3000, unit: usd }, todo: spend.id });
  check("3000 of 5000 drawn leaves 2000", first.remaining === 2000, first);
  await refused("drawing past the approved amount", as("asha", "draw", { resource: cloud, amount: { quantity: 2500, unit: usd }, todo: spend.id }), /exceeds/);
  await refused("someone else drawing under asha's approval", as("bo", "draw", { resource: cloud, amount: { quantity: 1, unit: usd }, todo: spend.id }), /not approved for this harness/);

  step("Budget: created by an approved TODO, then drawn on without asking");
  const ask = await as("asha", "todo_raise", {
    type: "resource_budget_crud",
    payload: { op: "create", budget: { resource: cloud, members: [asha.person_id], limit: { quantity: 1000, unit: usd }, period: { enum: "period", value: "month" } }, reason: "small experiments" },
  });
  await as("bo", "todo_resolve", { id: ask.id, outcome: "approved" });
  const budget = (await as("asha", "company", { function: finance })).functions[0].owns.allocations?.[0];
  check("the approved budget exists with its limit and member", budget?.limit.quantity === 1000 && budget.members.includes(asha.person_id), budget);
  const second = await as("asha", "draw", { resource: cloud, amount: { quantity: 600, unit: usd }, budget: budget.id });
  check("600 of 1000 drawn leaves 400", second.remaining === 400, second);
  await refused("drawing past the budget", as("asha", "draw", { resource: cloud, amount: { quantity: 600, unit: usd }, budget: budget.id }), /over its limit/);
  await refused("a non-member drawing on the budget", as("bo", "draw", { resource: cloud, amount: { quantity: 1, unit: usd }, budget: budget.id }), /not a member/);
  check("no budget period went over its limit", (await as("bo", "over_limit", { budget: budget.id })).length === 0);

  step("Artifact: each section written only by the function that owns it; approvals pinned to a version");
  const artifact = await as("asha", "artifact_create", {
    title: "Large training run",
    is_initiative: true,
    sections: [{ key: "plan", owner: engineering, content: "Train on the new cluster" }, { key: "budget", owner: finance }],
  });
  await refused("Engineering writing Finance's section", as("asha", "artifact_write_section", { artifact: artifact.id, key: "budget", content: "free money" }), /owned by/);
  const written = await as("bo", "artifact_write_section", { artifact: artifact.id, key: "budget", content: "5000 usd approved", sources: [spend.id] });
  check("Finance writes its section and the artifact moves to version 2", written.version === 2 && written.sections.find((s: any) => s.key === "budget").content === "5000 usd approved", written.version);
  const approach = await as("asha", "todo_raise", { type: "approach_approval", to: finance, payload: { summary: "Train on the new cluster" }, about: [{ artifact: artifact.id, section: "plan", version: 1 }], initiatives: [artifact.id] });
  await as("bo", "todo_resolve", { id: approach.id, outcome: "approved" });
  check("the approval holds while the plan is unchanged", (await as("asha", "stale_approvals", { artifact: artifact.id })).length === 0);
  await as("asha", "artifact_write_section", { artifact: artifact.id, key: "plan", content: "Train on two clusters" });
  const stale = await as("bo", "stale_approvals", { artifact: artifact.id });
  check("once the plan changes, the approval is reported stale", stale.length === 1 && stale[0].todo === approach.id && stale[0].approved_version === 1 && stale[0].current_version === 2, stale);
  const rollup = await as("bo", "initiative", { id: artifact.id });
  check("the initiative rolls up the TODO raised under it", JSON.stringify(rollup).includes(approach.id), rollup);

  step("Session: a transcript in the object store, a question asked at one of its lines, answered in place");
  const session = await as("asha", "session_start");
  const appended = await as("asha", "session_append", { id: session.id, lines: ['{"role":"user","text":"plan the run"}', '{"role":"assistant","text":"what is the cap?"}'] });
  check("two lines are stored as lines 1 and 2", appended.first === 1 && appended.last === 2, appended);
  await refused("Finance reading a session nobody shared with it", as("bo", "session_read", { id: session.id }), /not been shared/);
  const question = await as("asha", "todo_raise", { type: "context_clarification", to: finance, payload: { question: "What is the cap for this run?" }, about: [{ session: session.id, entry: 2 }] });
  check("the function asked can read the session the question points into", (await as("bo", "session_read", { id: session.id })).lines.length === 2);
  const answered = await as("bo", "todo_resolve", { id: question.id, outcome: "answered", answer: "5000 usd" });
  const reply = (await as("asha", "session_read", { id: session.id, from: 3 })).lines;
  check("the answer is line 3 of the session, written by Finance's harness", answered.resolution.entry === 3 && reply.length === 1 && reply[0].by === bo.harness_id && JSON.parse(reply[0].content).answer === "5000 usd", reply);
  await as("asha", "session_end", { id: session.id });

  step("TODO graph: who waits on what");
  const blocker = await as("asha", "todo_raise", { type: "context_clarification", to: finance, payload: { question: "Which budgets are near their limit?" } });
  const dependant = await as("asha", "todo_raise", { type: "context_clarification", to: finance, payload: { question: "Can we start next week?" } });
  await as("asha", "todo_link", { todo: dependant.id, rel: "depends_on", target: blocker.id });
  const waits = (await as("asha", "waiting", { id: dependant.id })).waits_on;
  check("a TODO linked depends_on waits on its target", waits.length === 1 && waits[0].todo === blocker.id && waits[0].why === "open", waits);
  check("nothing waits in a loop", (await as("asha", "cycles")).length === 0);

  step("Background run, asked for now: the compute area runs it as the harness");
  const oneOff = await as("bo", "run_now", { harness: agent, prompt: "Look at the inbox" });
  const ran = await finished(`run ${oneOff.id}`, { harness: agent }, (r) => r.id === oneOff.id);
  check(`run ${ran.id} succeeded`, ran.id === oneOff.id && ran.status === "succeeded" && ran.exit_code === 0, ran);
  const said = stubOutput(ran);
  check("the agent acted as the background harness, with no person behind it", said.harness === agent && said.person === null && said.function === "Finance", said);
  check("on a server device", /^DEV-/.test(said.device ?? ""), said.device);
  check("with the prompt it was given", said.prompt === "Look at the inbox", said.prompt);
  check("and saw Engineering's open question in Finance's inbox", said.inbox.includes(blocker.id), said.inbox);

  step("Its transcript: kept under the background harness's TODO list, read by switching to that harness");
  await refused("bo reading the agent's session as his own harness", as("bo", "session_read", { id: said.session }), /not been shared/);
  await as("bo", "harness_switch", { harness: agent });
  const own = (await as("bo", "session_list")).own;
  const kept = await as("bo", "session_read", { id: said.session });
  check("the session is on the agent's list, closed, with the two lines the agent wrote", own.some((s: any) => s.id === said.session && s.ended_at) && kept.lines.length === 2 && kept.lines[0].by === agent && JSON.parse(kept.lines[0].content).text === "Look at the inbox", kept);
  await as("bo", "harness_switch", { harness: bo.harness_id });
  check("bo is back on his own harness", (await as("bo", "whoami")).harness_id === bo.harness_id);

  step("Background run, on a schedule: the crons master queues it");
  const fired = await finished("the scheduled run", { schedule });
  check(`run ${fired.id} was queued by the schedule and succeeded`, fired.schedule === schedule && fired.status === "succeeded", fired);
  check("with the schedule's prompt", stubOutput(fired).prompt === prompt, fired.output_tail);
  await as("bo", "schedule_delete", { schedule });
  leftover = undefined;
  check("the schedule is deleted and fires no more", !(await as("bo", "schedule_list", { harness: agent })).some((s: any) => s.id === schedule));
  const devices = await as("asha", "device_list", { include_revoked: true });
  const keys = [...devices.devices.flatMap((d: any) => d.keys), ...devices.other_keys].filter((k: any) => k.harness === agent);
  check("every key a run was given was revoked when the run ended", keys.length >= 2 && keys.every((k: any) => k.revoked_at), keys);

  step("Ledger, history and export");
  const ledger = await sql`select quantity from consumptions where workspace_id = ${ws} order by id`;
  check("the ledger holds exactly the two draws that were allowed", ledger.length === 2 && ledger.reduce((n: number, r: any) => n + Number(r.quantity), 0) === 3600, ledger);
  const history = await as("asha", "audit", { limit: 200 });
  check("the admin reads the change history, down to the function she created", history.changes.some((c: any) => c.entity === finance && c.field === "created"), history.changes.length);
  await refused("bo reading the whole workspace's history", as("bo", "audit"), /only a workspace admin/);
  const problems = validateWorkspace(await exportWorkspace(sql, ws));
  check("the workspace exports in the shape of the schema", problems.length === 0, problems.slice(0, 5));
}

let failed = false;
try {
  await main();
  console.log(`\nPASS: ${checks} checks`);
} catch (e) {
  failed = true;
  console.error(`\nFAIL after ${checks} checks: ${e instanceof Mismatch ? e.message : ((e as Error).stack ?? e)}`);
} finally {
  await removeLeftoverSchedule().catch((e) => console.error(`\nThe schedule ${leftover?.schedule} could not be removed and still fires every minute: ${(e as Error).message}`));
  await sql.end();
}
process.exit(failed ? 1 : 0);

// makes this file a module, which top-level await needs
export {};
