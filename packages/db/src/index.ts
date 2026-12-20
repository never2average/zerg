import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

/** The one Postgres pool. Only the API plane, identity, crons and compute import this. */
export const sql = new SQL(url);
export type Sql = typeof sql;

/** Append one row to the version history. */
export async function recordChange(
  tx: Sql,
  c: { workspace_id: string; by: string; entity: string; field: string; from?: unknown; to?: unknown; cause?: string | null },
) {
  await tx`
    insert into changes (workspace_id, by, entity, field, from_value, to_value, cause)
    values (${c.workspace_id}, ${c.by}, ${c.entity}, ${c.field}, ${c.from ?? null}::jsonb, ${c.to ?? null}::jsonb, ${c.cause ?? null})`;
}
