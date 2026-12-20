// Loaded before every test file (see bunfig.toml). This is the one place the
// test suite's settings live: a test file sets none of its own.
//
// The suite needs two things running:
//   Postgres      DATABASE_URL, an empty database, or one this suite has used before.
//                 Migrations are applied here.
//   Object store  the MinIO in docker-compose.yml: bun run services
// Anything already set in the environment wins, so CI or another store can
// point the suite elsewhere with the same variable names the servers read.
import { S3Client, SQL } from "bun";
import { join } from "node:path";
import { migrate } from "../scripts/migrate";

const defaults: Record<string, string> = {
  ZERG_GRANT_SECRET: "test-secret",
  // a bucket of its own, so test transcripts never sit beside a running stack's
  ZERG_OBJECT_STORE_URL: "s3://zerg-test",
  S3_ENDPOINT: "http://127.0.0.1:59000",
  S3_REGION: "us-east-1",
  S3_ACCESS_KEY_ID: "zerg-local",
  S3_SECRET_ACCESS_KEY: "zerg-local-secret",
};
for (const [name, value] of Object.entries(defaults)) process.env[name] ||= value;

const stop = (message: string): never => {
  console.error(`\nThe tests cannot start: ${message}\n`);
  process.exit(1);
};

const url = process.env.DATABASE_URL;
if (!url)
  stop(
    "DATABASE_URL is not set. Give the suite a Postgres database of its own, for example\n" +
      "  createdb zerg_test && DATABASE_URL=postgres://localhost:5432/zerg_test bun run test",
  );

// Every test file shares this database, so it is checked and brought up to date once, here.
// The suite closes queued runs and switches schedules off (below), which would be
// damage anywhere else, so it runs only in a database it has marked as its own. It
// marks one only when it finds it empty. This matters because bun also reads .env:
// a DATABASE_URL meant for the servers must never be mistaken for the suite's.
const MARK = "zerg test suite";
const db = new SQL(url!, { max: 1 });
try {
  const [{ mark, used }] = await db`
    select shobj_description(d.oid, 'pg_database') as mark, to_regclass('public.workspaces') is not null as used
    from pg_database d where d.datname = current_database()`;
  if (mark !== MARK) {
    if (used && (await db`select 1 from workspaces limit 1`).length)
      stop(
        "DATABASE_URL points at a database that already holds workspaces and was not set up by this suite.\n" +
          "Give it an empty one, for example\n  createdb zerg_test && DATABASE_URL=postgres://localhost:5432/zerg_test bun run test",
      );
    const [{ name }] = await db`select current_database() as name`;
    await db.unsafe(`comment on database "${name.replaceAll('"', '""')}" is '${MARK}'`);
  }
  await migrate(db, join(import.meta.dir, "../supabase/migrations"));
  // The run queue and the schedules are worked through for the whole database, so
  // what an earlier, interrupted test run left waiting would be picked up by this one.
  await db`update runs set status = 'failed', finished_at = now(), exit_code = -1, output = 'left over from an earlier test run' where status in ('queued', 'running')`;
  await db`update schedules set enabled = false where enabled`;
} catch (e) {
  stop(`could not prepare the database at DATABASE_URL: ${(e as Error).message}`);
} finally {
  await db.end();
}

// One listing proves the endpoint answers, the key is accepted and the bucket exists.
const bucket = /^s3:\/\/([^/]+)/.exec(process.env.ZERG_OBJECT_STORE_URL!)?.[1];
try {
  await new S3Client({
    bucket,
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION,
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    virtualHostedStyle: false,
  }).list({ maxKeys: 1 });
} catch (e) {
  stop(
    `the object store at ${process.env.S3_ENDPOINT} did not list ${process.env.ZERG_OBJECT_STORE_URL} (${(e as Error).message}).\n` +
      "Start the local one with: bun run services",
  );
}
