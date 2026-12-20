// Stopping the compute area: the run it holds is finished or failed, never left
// running, and the run's key is revoked either way.
import { beforeAll, expect, test } from "bun:test";
import { sql } from "@zerg/db";
import { addFunction, addHarness, createWorkspace } from "../../api/src/setup";
import { runNext } from "../src/index";

const computeFile = new URL("../src/index.ts", import.meta.url).pathname;
let ws: string;
let agent: string;
// an agent that never finishes on its own
const slow = ["bun", "-e", "console.log('started'); await Bun.sleep(60000)"];

// The queue is one for the whole database and the oldest run goes first. Queued at
// the epoch, these are taken before anything another test file may have left behind.
const queue = async (prompt: string) =>
  (await sql`insert into runs (workspace_id, harness_id, prompt, queued_at) values (${ws}, ${agent}, ${prompt}, 'epoch') returning id`)[0].id as string;
const liveKeys = async () => (await sql`select 1 from api_keys where harness_id = ${agent} and revoked_at is null`).length;

beforeAll(async () => {
  ws = await createWorkspace(sql, "Shutdown Co");
  agent = await addHarness(sql, ws, { name: "Slow agent", function_id: await addFunction(sql, ws, "Ops") });
});

test("aborting stops the agent, fails the run and revokes its key", async () => {
  const id = await queue("slow");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const started = Date.now();
  expect(await runNext(sql, { api_url: "", command: slow, signal: stop.signal })).toBe(id);
  expect(Date.now() - started).toBeLessThan(10_000);
  const [run] = await sql`select status, exit_code, output from runs where id = ${id}`;
  expect(run.status).toBe("failed");
  expect(run.exit_code).not.toBe(0);
  expect(run.output).toContain("the compute area was shutting down");
  expect(await liveKeys()).toBe(0);
});

test("the process on SIGTERM: fails the run in hand after its grace period, revokes the key, exits 0", async () => {
  const id = await queue("slow, as a process");
  const child = Bun.spawn(["bun", computeFile], {
    env: { ...process.env, ZERG_API_URL: "http://localhost:1", ZERG_AGENT_CMD: JSON.stringify(slow), ZERG_COMPUTE_POLL_MS: "100", ZERG_COMPUTE_GRACE_MS: "300" },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let i = 0; i < 200; i++) {
    const [run] = await sql`select status from runs where id = ${id}`;
    if (run.status === "running" && (await liveKeys()) === 1) break;
    await Bun.sleep(50);
  }
  expect(await liveKeys()).toBe(1);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  const [run] = await sql`select status, output from runs where id = ${id}`;
  expect(run.status).toBe("failed");
  expect(run.output).toContain("the compute area was shutting down");
  expect(await liveKeys()).toBe(0);
  expect(await new Response(child.stdout).text()).toContain('"msg":"stopped"');
});

test("it will not start without its settings", async () => {
  const child = Bun.spawn(["bun", computeFile], { env: { ...process.env, ZERG_API_URL: "" }, stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stderr).text()).toContain("ZERG_API_URL not set");
  const bad = Bun.spawn(["bun", computeFile], { env: { ...process.env, ZERG_API_URL: "http://localhost:1", ZERG_AGENT_CMD: "bun agent.ts" }, stdout: "pipe", stderr: "pipe" });
  expect(await bad.exited).toBe(1);
  expect(await new Response(bad.stderr).text()).toContain("must be a JSON array");
});
