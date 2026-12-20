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

/**
 * The database's clock, now. Every stored time, and every comparison with one,
 * uses this clock: the API plane's own can differ from it by more than the gap
 * between two calls, which would put rows out of order.
 *
 * It is the time of this statement, not of the transaction's start. Ask for it
 * after taking the row lock of the record being changed: two transactions on
 * one record then get times in the order they got the lock, which is the order
 * their changes happened.
 */
export async function dbNow(tx: Sql): Promise<Date> {
  const [row] = await tx`select clock_timestamp() as now`;
  return new Date(row.now);
}

// ───────────────────────── acting for a function ─────────────────────────────

export async function isCurrentMember(tx: Sql, function_id: string, person_id: string): Promise<boolean> {
  const [m] = await tx`
    select 1 from function_members where function_id = ${function_id} and person_id = ${person_id}
      and (member_from is null or member_from <= now()) and (member_until is null or member_until > now())`;
  return !!m;
}

/**
 * The caller acts for the function: they are using one of its harnesses and,
 * if a person is behind the key, that person is a current member. A background
 * agent of the function has no person and acts for it by being its harness.
 */
export async function actsFor(tx: Sql, actor: Actor, function_id: string): Promise<boolean> {
  if (actor.function_id !== function_id) return false;
  return actor.person_id ? isCurrentMember(tx, function_id, actor.person_id) : true;
}

/** Changing what a function owns: only for a caller who acts for it. */
export async function requireMember(tx: Sql, actor: Actor, function_id: string, what: string) {
  if (actor.function_id !== function_id)
    refuse(`${what} belongs to ${function_id}; only a current member of that function, acting as one of its harnesses, can change it. Raise a TODO to ${function_id} instead`);
  if (actor.person_id && !(await isCurrentMember(tx, function_id, actor.person_id)))
    refuse(`you are not a current member of ${function_id}, so you cannot change what it owns`);
}

/**
 * Deciding for a function is changing what it owns: the caller is using one of
 * its harnesses, so only their own membership is left to check. A harness of
 * the function in the hands of someone whose membership has ended, or has not
 * started, does not speak for it.
 */
export async function requireDecider(tx: Sql, actor: Actor, what: string) {
  if (actor.person_id && !(await isCurrentMember(tx, actor.function_id, actor.person_id)))
    refuse(`you are not a current member of ${actor.function_id}, so you cannot ${what} for it`);
}

// ───────────────────────── values checked at the door ────────────────────────

/** The schema's Id: a slug the platform minted, such as TODO-12 or ART-7. */
export const ID = /^[A-Z]{2,5}-[0-9]+$/;

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
/** The schema's date-time: a full ISO 8601 time with its offset. Anything else is refused before it can be stored. */
export const isDateTime = (s: string) => ISO.test(s) && !Number.isNaN(Date.parse(s));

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
