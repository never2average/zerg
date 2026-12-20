import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

/**
 * Connections in the pool. Whoever uses the pool must keep fewer than this in
 * use at once (the API plane does, see its gate in server.ts): on Bun 1.3, when
 * more queries are waiting than there are connections, a query can be handed
 * another query's rows or never be answered.
 */
export const POOL_MAX = Math.max(4, Number(process.env.ZERG_DB_POOL) || 10);

/** The one Postgres pool. Only the API plane, identity, crons and compute import this. */
export const sql = new SQL(url, { max: POOL_MAX });
export type Sql = typeof sql;

// Bun sends a bare number or boolean as a Postgres number or boolean, which
// cannot be cast to jsonb. Wrapped like this it goes as JSON and is stored as
// the same number or boolean. Strings, objects, arrays and null need no help.
const json = (v: unknown) => (typeof v === "number" || typeof v === "boolean" ? { toJSON: () => v } : (v ?? null));

/** Append one row to the version history. Returns its id, which a later change or event can name as its cause. */
export async function recordChange(
  tx: Sql,
  c: { workspace_id: string; by: string; entity: string; field: string; from?: unknown; to?: unknown; cause?: string | null },
): Promise<string> {
  const [row] = await tx`
    insert into changes (workspace_id, by, entity, field, from_value, to_value, cause)
    values (${c.workspace_id}, ${c.by}, ${c.entity}, ${c.field}, ${json(c.from)}::jsonb, ${json(c.to)}::jsonb, ${c.cause ?? null})
    returning id`;
  return row.id as string;
}
