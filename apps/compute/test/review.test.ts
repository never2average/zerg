// What a background agent is given, how it is stopped, and which machine it runs on.
import { beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { sql } from "@zerg/db";
import { addFunction, addHarness, createWorkspace } from "../../api/src/setup";
import { runNext } from "../src/index";

let ws: string;
let agent: string;
// each test names its own machine, so the device it gets is its own
const machine = (label: string) => `review-${label}-${process.pid}`;
// queued at the epoch, so these go before anything another test file left behind
const queue = async (prompt: string, workspace = ws, harness = agent) =>
  (await sql`insert into runs (workspace_id, harness_id, prompt, queued_at) values (${workspace}, ${harness}, ${prompt}, 'epoch') returning id`)[0]!.id as string;
const runOf = async (id: string) => (await sql`select status, exit_code, output from runs where id = ${id}`)[0]!;
const print = (js: string) => ["bun", "-e", js];

beforeAll(async () => {
  ws = await createWorkspace(sql, "Compute Review Co");
  agent = await addHarness(sql, ws, { name: "Agent", function_id: await addFunction(sql, ws, "Ops") });
});

test("authz-compute-env, OPS-agent-env: an agent gets a short environment and directories of its own, not the compute area's", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "provider-key-for-this-test";
  process.env.ZERG_NOT_FOR_AGENTS = "something the servers hold";
  const show = print("console.log(JSON.stringify({ env: process.env, cwd: process.cwd() }))");
  try {
    const id = await queue("show");
    expect(await runNext(sql, { api_url: "http://api.example", command: show, name: machine("env"), env: { EXTRA: "given" } })).toBe(id);
    const { env, cwd } = JSON.parse((await runOf(id)).output);
    // the servers' own settings stay with the servers
    for (const name of ["DATABASE_URL", "ZERG_GRANT_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "ZERG_OBJECT_STORE_URL", "ZERG_NOT_FOR_AGENTS"]) expect(env[name]).toBeUndefined();
    expect(process.env.DATABASE_URL).toBeDefined();
    expect(env).toMatchObject({ ZERG_API_URL: "http://api.example", ZERG_RUN_ID: id, ANTHROPIC_API_KEY: "provider-key-for-this-test", EXTRA: "given" });
    expect(env.ZERG_KEY).toMatch(/^zk_/);
    expect(env.PATH).toBe(process.env.PATH);
    // its own home and working directory, not this checkout, and gone with the run
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(env.ZERG_HOME.startsWith(env.HOME)).toBe(true);
    expect(cwd.includes(env.HOME.replace(/^\/private/, ""))).toBe(true);
    expect(cwd).not.toBe(process.cwd());
    expect(existsSync(env.HOME)).toBe(false);

    // the provider keys are a list the operator can shorten
    const none = await queue("show less");
    await runNext(sql, { api_url: "", command: show, name: machine("env"), pass_env: [] });
    expect(JSON.parse((await runOf(none)).output).env.ANTHROPIC_API_KEY).toBeUndefined();
  } finally {
    delete process.env.ZERG_NOT_FOR_AGENTS;
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("INTEG-04, OPS-run-kill: the time limit ends the run even when the agent left a child holding its output", async () => {
  // the shape of the launcher: a process that starts another with its own stdio and waits for it
  const launcher = print("const c = Bun.spawn(['sleep', '8'], { stdio: ['inherit', 'inherit', 'inherit'] }); console.log('child ' + c.pid); await c.exited");
  const id = await queue("hang");
  const started = Date.now();
  expect(await runNext(sql, { api_url: "", command: launcher, name: machine("kill"), timeout_ms: 500, kill_grace_ms: 300 })).toBe(id);
  expect(Date.now() - started).toBeLessThan(4_000);
  const run = await runOf(id);
  expect(run.status).toBe("failed");
  expect(run.output).toContain("the longest a run may last");
  // what the agent started is gone with it
  const child = Number(/child (\d+)/.exec(run.output)![1]);
  await Bun.sleep(100);
  expect(() => process.kill(child, 0)).toThrow();
  expect((await sql`select 1 from api_keys where harness_id = ${agent} and revoked_at is null`).length).toBe(0);

  // shutdown is the same stop
  const again = await queue("hang until told");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const t0 = Date.now();
  await runNext(sql, { api_url: "", command: launcher, name: machine("kill"), signal: stop.signal, kill_grace_ms: 300 });
  expect(Date.now() - t0).toBeLessThan(4_000);
  expect((await runOf(again)).output).toContain("the compute area was shutting down");
}, 20_000);

test("INTEG-04: an agent that ignores the request to stop is killed after the grace period", async () => {
  const stubborn = print("process.on('SIGTERM', () => console.log('not yet')); console.log('up'); await Bun.sleep(30000)");
  const id = await queue("stubborn");
  const started = Date.now();
  await runNext(sql, { api_url: "", command: stubborn, name: machine("kill"), timeout_ms: 400, kill_grace_ms: 300 });
  expect(Date.now() - started).toBeLessThan(4_000);
  expect((await runOf(id)).status).toBe("failed");
});

test("OPS-nul-output: output with a NUL byte is stored without it, and the run is not left running", async () => {
  const id = await queue("nul");
  expect(await runNext(sql, { api_url: "", command: print("process.stdout.write('before\\u0000after\\n')"), name: machine("nul") })).toBe(id);
  expect(await runOf(id)).toEqual({ status: "succeeded", exit_code: 0, output: "beforeafter\n" });
});

test("INTEG-10: several workers on one machine share one device", async () => {
  const fresh = await createWorkspace(sql, "One Device Co");
  const worker = await addHarness(sql, fresh, { name: "Agent", function_id: await addFunction(sql, fresh, "Ops") });
  for (let i = 0; i < 5; i++) await queue(`run ${i}`, fresh, worker);
  const done = await Promise.all(Array.from({ length: 6 }, () => runNext(sql, { api_url: "", command: print("0"), name: machine("many") })));
  expect(done.filter(Boolean).length).toBe(5);
  expect((await sql`select 1 from devices where workspace_id = ${fresh} and person_id is null`).length).toBe(1);
});

test("authz-compute-device-revoked, INTEG-10: a compute machine whose device was revoked runs no more agents for that workspace", async () => {
  const name = machine("revoked");
  const first = await queue("before");
  await runNext(sql, { api_url: "", command: print("0"), name });
  expect((await runOf(first)).status).toBe("succeeded");
  // the device this machine ran it on
  const [device] = await sql`select d.id from devices d join api_keys k on k.device_id = d.id where k.harness_id = ${agent} order by k.created_at desc limit 1`;
  await sql`update devices set revoked_at = now() where id = ${device!.id}`;
  const revoked_at = (await sql`select revoked_at from devices where id = ${device!.id}`)[0]!.revoked_at;

  const second = await queue("after");
  // this machine leaves the run for another one: it takes nothing of this workspace's
  expect(await runNext(sql, { api_url: "", command: print("0"), name })).not.toBe(second);
  expect((await runOf(second)).status).toBe("queued");
  expect((await sql`select 1 from api_keys where device_id = ${device!.id} and created_at > ${revoked_at}`).length).toBe(0);
  // and no new device was made to stand in for the revoked one
  expect((await sql`select 1 from devices where workspace_id = ${ws} and compute_name = ${name} and revoked_at is null`).length).toBe(0);
  // a machine in good standing takes it
  expect(await runNext(sql, { api_url: "", command: print("0"), name: machine("standing") })).toBe(second);
  expect((await runOf(second)).status).toBe("succeeded");
});
