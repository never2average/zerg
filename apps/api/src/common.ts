import type { Sql } from "@zerg/db";
import type { Actor } from "@zerg/identity";

export type { Actor, Sql };
export type EnumValue = { enum: string; value: string };
export type Amount = { quantity: number; unit: EnumValue };
export type Means = "pending" | "held" | "positive" | "negative" | "void";

/** A request the platform will not carry out. The message goes back to the harness. */
export class Refusal extends Error {}

export const refuse = (message: string): never => {
  throw new Refusal(message);
};

/** Registry keys the platform itself reads. Their values belong to the company. */
export const ENUM = {
  todoState: "todo_state",
  todoOutcome: "todo_outcome",
  artifactStatus: "artifact_status",
  period: "period",
} as const;

type EnumRow = {
  value: string;
  means: Means | null;
  initial: boolean | null;
  terminal: boolean | null;
  next: string[] | null;
  months: number | null;
  days: number | null;
  deprecated: boolean | null;
};

export async function enumRow(tx: Sql, workspace_id: string, ev: EnumValue): Promise<EnumRow> {
  const [row] = await tx`
    select value, means, initial, terminal, next, months, days, deprecated
    from enum_values where workspace_id = ${workspace_id} and key = ${ev.enum} and value = ${ev.value}`;
  if (!row) refuse(`"${ev.value}" is not a value of the "${ev.enum}" enum in this workspace`);
  if (row.deprecated) refuse(`"${ev.value}" is deprecated in the "${ev.enum}" enum`);
  return row as EnumRow;
}

/** Every EnumValue used must exist in the registry. */
export async function checkEnums(tx: Sql, workspace_id: string, values: (EnumValue | null | undefined)[]) {
  for (const v of values) if (v) await enumRow(tx, workspace_id, v);
}

export async function initialValue(tx: Sql, workspace_id: string, key: string): Promise<EnumRow> {
  const [row] = await tx`
    select value, means, initial, terminal, next, months, days, deprecated
    from enum_values where workspace_id = ${workspace_id} and key = ${key} and initial order by value limit 1`;
  if (!row) refuse(`the "${key}" enum has no initial value`);
  return row as EnumRow;
}

export const sameUnit = (a: EnumValue, b: EnumValue) => a.enum === b.enum && a.value === b.value;

export const iso = (d: Date | string | null | undefined) => (d == null ? undefined : new Date(d).toISOString());

/** Drop null and undefined so stored rows read back in the schema's shape. */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) out[k] = v;
  return out as Partial<T>;
}

/** An optional list is left out when empty, as the schema wants. */
export const some = <T>(list: T[]): T[] | undefined => (list.length ? list : undefined);
