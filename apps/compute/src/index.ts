// Compute area: runs background agents. Each run is an ordinary harness acting
// under its own account, with a key that lives only as long as the run.
import { hostname } from "node:os";
import { join } from "node:path";
import type { Sql } from "@zerg/db";
import { issueKey, revokeKey } from "@zerg/identity";

const harnessCli = join(import.meta.dir, "../../../packages/harness/src/cli.ts");
const OUTPUT_LIMIT = 100_000;

export type Options = {
  api_url: string;
  /** Command the prompt is appended to. Default: the zerg harness in print mode. */
  command?: string[];
  timeout_ms?: number;
};

/** The machine a background agent runs on is its device. */
async function computeDevice(sql: Sql, workspace_id: string): Promise<string> {
  const label = `compute:${hostname()}`;
  const [found] = await sql`select id from devices where workspace_id = ${workspace_id} and person_id is null and label = ${label}`;
  if (found) return found.id;
  const [made] = await sql`
    insert into devices (workspace_id, kind, label) values (${workspace_id}, ${{ enum: "device_kind", value: "server" }}::jsonb, ${label}) returning id`;
  return made.id;
}

/** Take the oldest queued run and carry it out. Returns its id, or null if the queue is empty. */
export async function runNext(sql: Sql, options: Options): Promise<string | null> {
  const [run] = await sql`
    update runs set status = 'running', started_at = now()
    where id = (select id from runs where status = 'queued' order by queued_at for update skip locked limit 1)
    returning *`;
  if (!run) return null;

  const timeout = options.timeout_ms ?? 30 * 60_000;
  const device_id = await computeDevice(sql, run.workspace_id);
  const key = await issueKey(sql, { workspace_id: run.workspace_id, harness_id: run.harness_id, device_id, expires_at: new Date(Date.now() + timeout + 60_000) });
  let exit_code = -1;
  let output = "";
  try {
    const command = options.command ?? ["bun", harnessCli, "--no-session", "-p"];
    const child = Bun.spawn([...command, run.prompt], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ZERG_API_URL: options.api_url, ZERG_KEY: key.token, ZERG_RUN_ID: run.id },
    });
    const timer = setTimeout(() => child.kill(), timeout);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    exit_code = await child.exited;
    clearTimeout(timer);
    output = (out + (err ? `\n[stderr]\n${err}` : "")).slice(-OUTPUT_LIMIT);
  } catch (e) {
    output = `could not start the agent: ${(e as Error).message}`;
  } finally {
    await revokeKey(sql, key.key_id);
  }
  await sql`
    update runs set status = ${exit_code === 0 ? "succeeded" : "failed"}, finished_at = now(), exit_code = ${exit_code}, output = ${output}
    where id = ${run.id}`;
  return run.id;
}

if (import.meta.main) {
  const { sql } = await import("@zerg/db");
  const api_url = process.env.ZERG_API_URL;
  if (!api_url) throw new Error("ZERG_API_URL is not set");
  const command = process.env.ZERG_AGENT_CMD ? (JSON.parse(process.env.ZERG_AGENT_CMD) as string[]) : undefined;
  console.log("zerg compute area: waiting for runs");
  for (;;) {
    const id = await runNext(sql, { api_url, command }).catch((e) => (console.error(e), null));
    if (id) console.log(`finished ${id}`);
    else await Bun.sleep(Number(process.env.ZERG_COMPUTE_POLL_MS ?? 5_000));
  }
}
