// The migrator against a real Postgres: each file once, in order, safe to run twice at once.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { listMigrations, migrate } from "./migrate";

// versions and table names no real migration uses, so this can share a database with other tests
const tag = `t${Date.now()}`;
const v = (n: number) => `9${Date.now()}${n}`;
const [v1, v2, v3] = [v(1), v(2), v(3)];
const dir = mkdtempSync(join(tmpdir(), "zerg-migrate-"));
const sql = new SQL(process.env.DATABASE_URL!);

afterAll(async () => {
  await sql.unsafe(`drop table if exists ${tag}_a, ${tag}_b`);
  await sql`delete from supabase_migrations.schema_migrations where version in (${v1}, ${v2}, ${v3})`;
  await sql.end();
  rmSync(dir, { recursive: true });
});

test("two migrators at once apply each file exactly once, in order", async () => {
  // the second file only works if the first has run; inserting twice would break the count below
  writeFileSync(join(dir, `${v1}_first.sql`), `create table ${tag}_a (n int);\ninsert into ${tag}_a values (1);`);
  writeFileSync(join(dir, `${v2}_second.sql`), `create table ${tag}_b as select n + 1 as n from ${tag}_a;`);
  expect(listMigrations(dir).map((m) => m.name)).toEqual(["first", "second"]);
  const other = new SQL(process.env.DATABASE_URL!);
  const [a, b] = await Promise.all([migrate(sql, dir), migrate(other, dir)]);
  await other.end();
  expect([...a, ...b].sort()).toEqual([v1, v2]);
  expect((await sql.unsafe(`select n from ${tag}_b`)).map((r: any) => r.n)).toEqual([2]);
  expect(await migrate(sql, dir)).toEqual([]);
});

test("a file that fails leaves nothing behind and is not recorded", async () => {
  writeFileSync(join(dir, `${v3}_broken.sql`), `insert into ${tag}_a values (99);\nselect * from no_such_table_${tag};`);
  await expect(migrate(sql, dir)).rejects.toThrow(/no_such_table/);
  expect((await sql.unsafe(`select n from ${tag}_a`)).map((r: any) => r.n)).toEqual([1]);
  expect(await sql`select 1 from supabase_migrations.schema_migrations where version = ${v3}`).toHaveLength(0);
});

test("a migration file must be named <digits>_<name>.sql", () => {
  writeFileSync(join(dir, "notes.sql"), "select 1;");
  expect(() => listMigrations(dir)).toThrow(/must be named/);
  rmSync(join(dir, "notes.sql"));
});
