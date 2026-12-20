// Compute area: runs background agents. Each run is an ordinary harness acting
// under its own account, with a key that lasts as long as the run.
//
// An agent runs a prompt someone else wrote, so it is given only what a run
// needs: a short list of environment variables, a home directory of its own and
// a working directory of its own, all removed when the run ends. It is not a
// sandbox: the agent runs as the same operating-system user as this process.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Sql } from "@zerg/db";
import { issueKey, revokeKey } from "@zerg/identity";

const harnessCli = join(import.meta.dir, "../../../packages/harness/src/cli.ts");
const OUTPUT_LIMIT = 100_000;
const RUN_TIMEOUT_MS = 30 * 60_000;
/** After SIGTERM an agent has this long to finish what it is writing before SIGKILL. */
const KILL_GRACE_MS = 5_000;
/** After the agent itself has exited, how long its output pipes may stay open (a child it left behind can hold them). */
const DRAIN_MS = 2_000;

/** What every agent gets from this process's environment. Nothing else is passed on. */
const BASE_ENV = ["PATH", "LANG", "LC_ALL", "TZ"];
/** Model provider keys an agent may be given, unless ZERG_AGENT_ENV names its own list. */
export const DEFAULT_AGENT_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];

export type Options = {
  api_url: string;
  /** Command the prompt is appended to as its last argument. Default: the zerg harness in print mode, with the prompt on its standard input. */
  command?: string[];
  timeout_ms?: number;
  /** Aborted when the compute area is shutting down: the agent is stopped and the run is recorded as failed. */
  signal?: AbortSignal;
  /** Names of variables of this process the agent also gets (model provider keys). Default: DEFAULT_AGENT_ENV. */
  pass_env?: string[];
  /** Variables set for the agent as given. */
  env?: Record<string, string>;
  /** An agent directory whose models.json and settings.json each run starts with: which model a background agent uses. Nothing else is copied from it. */
  agent_home?: string;
  /** This machine's name among the workspace's devices. Default: ZERG_COMPUTE_NAME, else the host name. */
  name?: string;
  kill_grace_ms?: number;
};

const machineName = (options: Pick<Options, "name">) => options.name || process.env.ZERG_COMPUTE_NAME || hostname();

/**
 * The machine a background agent runs on is its device: one per machine and
 * workspace. A device an admin revoked gets no more keys, and is not replaced
 * by a new one under the same name: that would undo the revocation.
 */
async function computeDevice(sql: Sql, workspace_id: string, name: string): Promise<string> {
  const find = async () => (await sql`select id from devices where workspace_id = ${workspace_id} and compute_name = ${name} and revoked_at is null`)[0]?.id as string | undefined;
  const found = await find();
  if (found) return found;
  const [revoked] = await sql`select id from devices where workspace_id = ${workspace_id} and compute_name = ${name} and revoked_at is not null order by revoked_at desc limit 1`;
  if (revoked)
    throw new Error(`this compute machine ("${name}") is the revoked device ${revoked.id}, so no agent runs on it. To use the machine again, start its compute area under another ZERG_COMPUTE_NAME`);
  // two workers on one machine can get here together: the unique index lets one insert through, and both read its row
  await sql`
    insert into devices (workspace_id, kind, label, compute_name)
    values (${workspace_id}, ${{ enum: "device_kind", value: "server" }}::jsonb, ${`compute:${name}`}, ${name})
    on conflict (workspace_id, compute_name) where compute_name is not null and revoked_at is null do nothing`;
  return (await find())!;
}

/** The environment of one run's agent: the short list, the run's own directories, and the connection for this run only. */
function agentEnv(options: Options, run_id: string, key: string, dir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...BASE_ENV, ...(options.pass_env ?? DEFAULT_AGENT_ENV)]) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  return { ...env, ...options.env, HOME: dir, TMPDIR: dir, ZERG_HOME: join(dir, "zerg"), ZERG_API_URL: options.api_url, ZERG_KEY: key, ZERG_RUN_ID: run_id };
}

/**
 * Start the agent in a process group of its own and wait for it to end.
 * Stopping it asks the agent to finish (SIGTERM; the zerg launcher passes it on
 * to pi, which sends the rest of its transcript), and when it has exited, or
 * the grace period is up, everything left in the group is killed: what the
 * agent started (a shell, a build, a server) ends with the run. The wait is
 * for the agent, not for its output pipes, which such a child can hold open.
 */
function runAgent(
  command: string[],
  o: { env: Record<string, string>; cwd: string; stdin?: string; timeout_ms: number; kill_grace_ms: number; signal?: AbortSignal },
): Promise<{ exit_code: number; output: string; timed_out: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: [o.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // keep only the end of each stream: an agent that prints without end must not fill this process's memory
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      into.push(chunk);
      let size = into.reduce((n, c) => n + c.length, 0);
      while (into.length > 1 && size - into[0]!.length >= OUTPUT_LIMIT * 4) size -= into.shift()!.length;
    };
    child.stdout!.on("data", keep(out));
    child.stderr!.on("data", keep(err));
    // a child that exits without reading its input is not an error of the run
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.stdin);

    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {} // the group is already gone
    };
    let stopped = false;
    let timed_out = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
      hard = setTimeout(() => signalGroup("SIGKILL"), o.kill_grace_ms);
    };
    const timer = setTimeout(() => ((timed_out = true), stop()), o.timeout_ms);
    if (o.signal?.aborted) stop();
    else o.signal?.addEventListener("abort", stop, { once: true });

    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(hard);
      clearTimeout(drain);
      o.signal?.removeEventListener("abort", stop);
      // the run is over: nothing it started is left running under the run's name
      signalGroup("SIGKILL");
      child.stdout!.destroy();
      child.stderr!.destroy();
      const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
      const stderr = text(err);
      resolve({ exit_code: code ?? -1, output: text(out) + (stderr ? `\n[stderr]\n${stderr}` : ""), timed_out });
    };
    child.on("error", (e) => (done ? undefined : ((done = true), clearTimeout(timer), reject(e))));
    child.on("exit", (code) => {
      if (stopped) finish(code);
      else drain = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.on("close", (code) => finish(code));
  });
}

/** Take the oldest queued run and carry it out. Returns its id, or null if the queue is empty. */
export async function runNext(sql: Sql, options: Options): Promise<string | null> {
  const name = machineName(options);
  // runs of a workspace that revoked this machine's device are left for another machine
  const [run] = await sql`
    update runs set status = 'running', started_at = now()
    where id = (
      select r.id from runs r
      where r.status = 'queued'
        and (not exists (select 1 from devices d where d.workspace_id = r.workspace_id and d.compute_name = ${name} and d.revoked_at is not null)
             or exists (select 1 from devices d where d.workspace_id = r.workspace_id and d.compute_name = ${name} and d.revoked_at is null))
      order by r.queued_at for update skip locked limit 1)
    returning *`;
  if (!run) return null;

  const timeout = options.timeout_ms ?? RUN_TIMEOUT_MS;
  const kill_grace_ms = options.kill_grace_ms ?? KILL_GRACE_MS;
  let exit_code = -1;
  let output = "";
  let key_id: string | undefined;
  // Everything the agent writes outside the platform lives here and goes when the run does: its home
  // directory, its working directory, and the staging copy of the transcript it sends to the API plane.
  let dir: string | undefined;
  try {
    const device_id = await computeDevice(sql, run.workspace_id, name);
    const key = await issueKey(sql, { workspace_id: run.workspace_id, harness_id: run.harness_id, device_id, expires_at: new Date(Date.now() + timeout + kill_grace_ms + 60_000) });
    key_id = key.key_id;
    dir = mkdtempSync(join(tmpdir(), "zerg-run-"));
    const cwd = join(dir, "work");
    const agentDir = join(dir, "zerg", "agent");
    mkdirSync(cwd);
    mkdirSync(agentDir, { recursive: true });
    if (options.agent_home) for (const f of ["models.json", "settings.json"]) if (existsSync(join(options.agent_home, f))) copyFileSync(join(options.agent_home, f), join(agentDir, f));

    // The harness reads the prompt from its standard input, where it is not on show in the process list
    // and has no length limit. A custom command gets it as its last argument, as ZERG_AGENT_CMD says.
    const command = options.command ? [...options.command, run.prompt] : ["bun", harnessCli, "--session-dir", join(dir, "sessions"), "-p"];
    const ended = await runAgent(command, { env: agentEnv(options, run.id, key.token, dir), cwd, stdin: options.command ? undefined : run.prompt, timeout_ms: timeout, kill_grace_ms, signal: options.signal });
    exit_code = ended.exit_code;
    output = ended.output.slice(-OUTPUT_LIMIT);
    // say why, so a run cut short does not read as the agent's own failure
    if (ended.timed_out) {
      output += `\n[compute] stopped: the run was still going after ${Math.round(timeout / 1000)} s, the longest a run may last`;
      if (exit_code === 0) exit_code = -1;
    } else if (exit_code !== 0 && options.signal?.aborted) output += "\n[compute] stopped before the agent finished: the compute area was shutting down";
  } catch (e) {
    output = `could not run the agent: ${(e as Error).message}`;
  } finally {
    if (key_id) await revokeKey(sql, key_id).catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  // Postgres text cannot hold a NUL byte, and an agent can print one
  output = output.replaceAll("\u0000", "");
  const status = exit_code === 0 ? "succeeded" : "failed";
  try {
    await sql`update runs set status = ${status}, finished_at = now(), exit_code = ${exit_code}, output = ${output} where id = ${run.id}`;
  } catch (e) {
    // whatever was wrong with the output, the run has ended and must not stay 'running'
    await sql`
      update runs set status = ${status}, finished_at = now(), exit_code = ${exit_code}, output = ${`[compute] the run ended, but its output could not be stored: ${(e as Error).message.replaceAll("\u0000", "")}`}
      where id = ${run.id}`;
  }
  return run.id;
}

/**
 * A run whose compute process was killed outright is still marked running.
 * Past the longest a run can last, nothing is working on it: close it.
 */
export async function closeLostRuns(sql: Sql): Promise<string[]> {
  const lost = await sql`
    update runs set status = 'failed', finished_at = now(), exit_code = -1, output = 'the compute area stopped before this run finished'
    where status = 'running' and started_at < now() - ${RUN_TIMEOUT_MS + 5 * 60_000} * interval '1 millisecond'
    returning id`;
  return lost.map((r: { id: string }) => r.id as string);
}

if (import.meta.main) {
  const missing = ["DATABASE_URL", "ZERG_API_URL"].filter((name) => !process.env[name]);
  if (missing.length) {
    console.error(`zerg compute area cannot start: ${missing.join(", ")} not set. See .env.example.`);
    process.exit(1);
  }
  let command: string[] | undefined;
  if (process.env.ZERG_AGENT_CMD) {
    try {
      command = JSON.parse(process.env.ZERG_AGENT_CMD);
    } catch {}
    if (!Array.isArray(command) || !command.length || command.some((part) => typeof part !== "string")) {
      console.error('zerg compute area cannot start: ZERG_AGENT_CMD must be a JSON array of strings, for example ["bun","agent.ts"]');
      process.exit(1);
    }
  }
  const { sql } = await import("@zerg/db");
  const api_url = process.env.ZERG_API_URL!;
  const poll = Number(process.env.ZERG_COMPUTE_POLL_MS ?? 5_000);
  // how long a run in hand may keep going after SIGTERM before its agent is stopped
  const grace = Number(process.env.ZERG_COMPUTE_GRACE_MS ?? 20_000);
  const log = (level: "info" | "error", msg: string, fields: Record<string, unknown> = {}) =>
    console[level === "error" ? "error" : "log"](JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));

  // Two stages. First: take no more runs, and let the one in hand finish. Then,
  // when the grace period is up: stop its agent. Either way runNext records the
  // result and revokes the run's key before this process exits.
  const stopping = new AbortController();
  const killing = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      if (stopping.signal.aborted) return;
      log("info", "shutting down: no new runs, the run in hand has a grace period", { signal, grace_ms: grace });
      stopping.abort();
      setTimeout(() => killing.abort(), grace).unref();
    });
  const wait = (ms: number) =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      stopping.signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
    });

  // which model background agents use: the operator's agent directory, unless ZERG_AGENT_HOME names another
  const agent_home = process.env.ZERG_AGENT_HOME || join(process.env.ZERG_HOME || join(homedir(), ".zerg"), "agent");
  const pass_env = process.env.ZERG_AGENT_ENV ? process.env.ZERG_AGENT_ENV.split(",").map((n) => n.trim()).filter(Boolean) : undefined;

  // On its own timer, not between runs: one run can last half an hour, and a lost run should not wait for it.
  const reap = () =>
    closeLostRuns(sql).then(
      (lost) => lost.forEach((run) => log("error", "closed a lost run", { run })),
      (e) => log("error", "could not close lost runs", { error: (e as Error).message }),
    );
  await reap();
  const reaper = setInterval(reap, Number(process.env.ZERG_COMPUTE_REAP_MS ?? 60_000));

  log("info", "zerg compute area started", { api_url, agent: command ? "custom command" : "zerg harness", name: process.env.ZERG_COMPUTE_NAME || hostname() });
  while (!stopping.signal.aborted) {
    const id = await runNext(sql, { api_url, command, signal: killing.signal, agent_home, pass_env }).catch((e) => (log("error", "run failed to record", { error: (e as Error).message }), null));
    if (id) log("info", "finished run", { run: id });
    else await wait(poll);
  }
  clearInterval(reaper);
  await sql.end();
  log("info", "stopped");
  process.exit(0);
}
