// bun scripts/migrate.ts [--dir supabase/migrations] [--baseline <version>]
// Applies every .sql file in the migrations folder, in name order, once each.
//
// Applied versions are kept in supabase_migrations.schema_migrations, the same
// table the Supabase CLI keeps, so "supabase db push" and this command agree on
// what has run and either can be used against the same database.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SQL } from "bun";

type Db = InstanceType<typeof SQL>;

// One fixed advisory lock for all zerg migrators (the bytes of "zerg").
const LOCK = 0x7a657267;

export type Migration = { version: string; name: string; file: string };

/** <version>_<name>.sql, where version is the leading run of digits. */
export function listMigrations(dir: string): Migration[] {
  const found: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".sql")) continue;
    const m = /^(\d+)_(.+)\.sql$/.exec(file);
    if (!m) throw new Error(`${file}: a migration must be named <digits>_<name>.sql`);
    if (found.some((f) => f.version === m[1])) throw new Error(`${file}: version ${m[1]} is used by two files`);
    found.push({ version: m[1]!, name: m[2]!, file: join(dir, file) });
  }
  return found;
}

/**
 * Apply what has not been applied. Each file runs in its own transaction with
 * its tracking row, so a file is either fully applied and recorded or neither.
 * The advisory lock is taken inside every transaction: a second migrator waits
 * for the first to commit, then sees the row and skips the file.
 *
 * `baseline` records versions up to and including it as applied without running
 * them, for a database that was set up by hand before tracking existed.
 */
export async function migrate(sql: Db, dir: string, opts: { baseline?: string; log?: (line: string) => void } = {}): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const files = listMigrations(dir);
  if (opts.baseline && !files.some((f) => f.version === opts.baseline)) throw new Error(`--baseline ${opts.baseline}: no migration has that version`);

  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK})`;
    await tx.unsafe("create schema if not exists supabase_migrations");
    await tx.unsafe("create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text)");
  });

  const applied: string[] = [];
  for (const m of files) {
    const text = readFileSync(m.file, "utf8");
    const ran = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK})`;
      const [done] = await tx`select 1 from supabase_migrations.schema_migrations where version = ${m.version}`;
      if (done) return false;
      const skip = opts.baseline !== undefined && m.version <= opts.baseline;
      // no parameters, so the whole file goes as one simple query and may hold many statements
      if (!skip) await tx.unsafe(text);
      await tx`insert into supabase_migrations.schema_migrations (version, name, statements) values (${m.version}, ${m.name}, ${tx.array([text], "TEXT")})`;
      log(`${skip ? "baselined" : "applied"} ${m.version}_${m.name}`);
      return !skip;
    });
    if (ran) applied.push(m.version);
  }
  return applied;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set: give the Postgres database to migrate");
    process.exit(2);
  }
  const dir = resolve(flag("--dir") ?? join(import.meta.dir, "../supabase/migrations"));
  // one connection: nothing here runs in parallel
  const sql = new SQL(url, { max: 1 });
  try {
    const applied = await migrate(sql, dir, { baseline: flag("--baseline"), log: (line) => console.log(line) });
    console.log(applied.length ? `${applied.length} migration(s) applied` : "nothing to apply: the database is up to date");
  } catch (e) {
    console.error(`migration failed, nothing from the failing file was kept: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
