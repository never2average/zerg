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

/** Queue one run for every schedule that is due. Safe to run from several processes. */
export async function tick(sql: Sql, now = new Date()): Promise<number> {
  return sql.begin(async (tx) => {
    const due = await tx`
      select s.* from schedules s join harnesses h on h.id = s.harness_id
      where s.enabled and s.next_run_at <= ${now} and h.revoked_at is null
      order by s.next_run_at for update of s skip locked limit 100`;
    for (const s of due) {
      await tx`insert into runs (workspace_id, schedule_id, harness_id, prompt) values (${s.workspace_id}, ${s.id}, ${s.harness_id}, ${s.prompt})`;
      // a schedule that fell behind fires once, not once per missed slot
      await tx`update schedules set next_run_at = ${nextAfter(s.cron, now)} where id = ${s.id}`;
    }
    return due.length;
  });
}

if (import.meta.main) {
  const { sql } = await import("@zerg/db");
  const every = Number(process.env.ZERG_CRON_TICK_MS ?? 15_000);
  console.log(`zerg crons master: checking every ${every} ms`);
  for (;;) {
    const n = await tick(sql).catch((e) => (console.error(e), 0));
    if (n) console.log(`queued ${n} run(s)`);
    await Bun.sleep(every);
  }
}
