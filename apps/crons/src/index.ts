// Crons master: turns due schedules into queued runs. It holds schedules only;
// what a run does is the prompt, which the platform never reads.
import { Cron } from "croner";
import type { Sql } from "@zerg/db";

const nextAfter = (cron: string, after: Date): Date => {
  const next = new Cron(cron, { timezone: "UTC" }).nextRun(after);
  if (!next) throw new Error(`"${cron}" never fires again`);
  return next;
};

export async function addSchedule(sql: Sql, s: { workspace_id: string; harness_id: string; cron: string; prompt: string }): Promise<string> {
  const [row] = await sql`
    insert into schedules (workspace_id, harness_id, cron, prompt, next_run_at)
    values (${s.workspace_id}, ${s.harness_id}, ${s.cron}, ${s.prompt}, ${nextAfter(s.cron, new Date())})
    returning id`;
  return row.id;
}

/**
 * Queue one run for every schedule that is due. Safe to run from several processes.
 *
 * Each schedule is handled inside its own savepoint, so one that cannot be
 * handled leaves the others as they were: every workspace's schedules pass
 * through this one loop, and a single bad row must not stop the rest.
 */
export async function tick(sql: Sql, now = new Date()): Promise<number> {
  return sql.begin(async (tx) => {
    const due = await tx`
      select s.* from schedules s join harnesses h on h.id = s.harness_id
      where s.enabled and s.next_run_at <= ${now} and h.revoked_at is null
      order by s.next_run_at for update of s skip locked limit 100`;
    let queued = 0;
    for (const s of due) {
      try {
        await tx.savepoint(async (sp: Sql) => {
          await sp`insert into runs (workspace_id, schedule_id, harness_id, prompt) values (${s.workspace_id}, ${s.id}, ${s.harness_id}, ${s.prompt})`;
          let next: Date | null = null;
          try {
            // a schedule that fell behind fires once, not once per missed slot
            next = nextAfter(s.cron, now);
          } catch {}
          if (next) return void (await sp`update schedules set next_run_at = ${next} where id = ${s.id}`);
          // It was due, so it runs this once; with no time to run at again it is switched off, on the
          // record, where schedule_list shows it. Left enabled it would be due again on every tick.
          await sp`update schedules set enabled = false where id = ${s.id}`;
          const { recordChange } = await import("@zerg/db");
          await recordChange(sp, { workspace_id: s.workspace_id, by: s.harness_id, entity: s.id, field: "enabled", from: true, to: false, cause: s.id });
        });
        queued++;
      } catch (e) {
        // rolled back to the savepoint: this schedule is as it was and is tried again next tick
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "schedule could not be queued", schedule: s.id, error: (e as Error).message }));
      }
    }
    return queued;
  });
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) {
    console.error("zerg crons master cannot start: DATABASE_URL is not set. See .env.example.");
    process.exit(1);
  }
  const { sql } = await import("@zerg/db");
  const every = Number(process.env.ZERG_CRON_TICK_MS ?? 15_000);
  const log = (level: "info" | "error", msg: string, fields: Record<string, unknown> = {}) =>
    console[level === "error" ? "error" : "log"](JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));

  // SIGTERM ends the wait between ticks at once; a tick in progress is one transaction and is left to commit
  const stopping = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      log("info", "shutting down after the current tick", { signal });
      stopping.abort();
    });
  const wait = (ms: number) =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      stopping.signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
    });

  log("info", "zerg crons master started", { tick_ms: every });
  while (!stopping.signal.aborted) {
    const n = await tick(sql).catch((e) => (log("error", "tick failed", { error: (e as Error).message }), 0));
    if (n) log("info", "queued runs", { count: n });
    if (!stopping.signal.aborted) await wait(every);
  }
  await sql.end();
  log("info", "stopped");
  process.exit(0);
}
