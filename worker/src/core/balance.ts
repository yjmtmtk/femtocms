// Ledgers: a number field whose sum per group (the value of its `by` field) stays within min..max. Nothing is stored but
// the lines: every sum is read from the balance index (indexes.ts), whose columns are the expressions used here verbatim.

import type { FieldDef } from "./types";

/** The balance of a collection. `by: null`: the whole collection is one group. A null bound is no bound. */
export interface Ledger { field: string; by: string | null; min: number | null; max: number | null }

/** One entry's part of a ledger. `group` is null when the ledger has no `by`. */
export interface Line { group: string | null; amount: number }

/** How a write changes one line (`null`: no line before / after). `index`: the batch item. */
export interface LineMove { index?: number; before: Line | null; after: Line | null }

/** The top-level field with `balance`, or null. */
export function ledgerOf(fields: FieldDef[]): Ledger | null {
  const f = fields.find((x) => x.balance);
  if (!f?.balance) return null;
  return { field: f.name, by: f.balance.by ?? null, min: f.balance.min ?? null, max: f.balance.max ?? null };
}

/** The line `data` holds: null when there is no data or no number under the ledger's field. */
export function lineOf(l: Ledger, data: Record<string, unknown> | null): Line | null {
  const amount = data?.[l.field];
  if (typeof amount !== "number") return null;
  const g = l.by === null ? null : data![l.by];
  return { group: typeof g === "string" ? g : null, amount };
}

/** The groups whose sum the moves change, in first-touch order, each once. An unchanged line touches nothing. */
export function touchedGroups(moves: LineMove[]): (string | null)[] {
  const out: (string | null)[] = [];
  const add = (line: Line | null) => { if (line && !out.includes(line.group)) out.push(line.group); };
  for (const { before, after } of moves) {
    if (before && after && before.group === after.group && before.amount === after.amount) continue;
    add(before);
    add(after);
  }
  return out;
}

// The expressions of the balance index, verbatim: the planner then answers from the index alone. Field names match
// FIELD_NAME_RE (validated on write), so they are inlined.
const x = (name: string) => `json_extract(e.data, '$.${name}')`;
const lines = (l: Ledger) => `e.collection_id = ? AND e.deleted_at IS NULL AND ${x(l.field)} IS NOT NULL`;
const sum = (l: Ledger) => `COALESCE(SUM(${x(l.field)}), 0)`;

/**
 * Rows `{ g, s }`: with `by`, one per value of the JSON array bound second (first bind: the collection id), `s` 0 for a
 * group without lines; without `by`, one row `{ g: null, s }` and only the collection id is bound.
 */
export function groupSumsSql(l: Ledger): string {
  if (l.by === null) return `SELECT NULL AS g, ${sum(l)} AS s FROM entries e WHERE ${lines(l)}`;
  return `SELECT j.value AS g, (SELECT ${sum(l)} FROM entries e WHERE ${lines(l)} AND ${x(l.by)} = j.value) AS s FROM json_each(?) j`;
}

/**
 * Rows `{ g, s }` of every group with lines, ordered by group. A GROUP BY on the group expression would read every row
 * (SQLite takes no indexed expression from the index there), so the lines come ordered from the index alone in a
 * subquery that LIMIT -1 keeps apart, and are summed outside it without a sort.
 */
const allGroupsSql = (l: Ledger, by: string): string =>
  `SELECT g, SUM(q) AS s FROM (SELECT ${x(by)} AS g, ${x(l.field)} AS q FROM entries e WHERE ${lines(l)} AND ${x(by)} IS NOT NULL ` +
  `ORDER BY ${x(by)} LIMIT -1) GROUP BY g ORDER BY g`;

/**
 * Rows `{ g, s }` of every group with lines, ordered by group, `limit + 1` of them from `offset` (the extra row tells
 * there is more). Without `by`, the one group (0 when it has no lines). Binds: the collection id.
 */
export function ledgerPageSql(l: Ledger, limit: number, offset: number): string {
  const page = ` LIMIT ${Math.trunc(limit) + 1} OFFSET ${Math.trunc(offset)}`;
  return (l.by === null ? groupSumsSql(l) : allGroupsSql(l, l.by)) + page;
}

/** The sums of `groups` (see groupSumsSql); without `by`, of the whole collection. */
export function groupSumsStatement(db: D1Database, collectionId: string, l: Ledger, groups: (string | null)[]): D1PreparedStatement {
  const stmt = db.prepare(groupSumsSql(l));
  return l.by === null ? stmt.bind(collectionId) : stmt.bind(collectionId, JSON.stringify(groups));
}

/** In the error text of a failed assertion (a bad JSON path), and in no other failure of a write batch. */
export const BALANCE_MARKER = "ledger_out_of_range";

/**
 * A SELECT over `sums` (rows `{ s }`) that fails when any sum is outside the bounds, so the D1 batch it ends is rolled
 * back. The failure is a bad JSON path carrying the marker: never the `malformed JSON` of a write guard, nor a UNIQUE
 * constraint.
 */
function assertion(db: D1Database, l: Ledger, sums: string, binds: unknown[]): D1PreparedStatement {
  const out = [...(l.min === null ? [] : ["s < ?"]), ...(l.max === null ? [] : ["s > ?"])];
  const bounds = [...(l.min === null ? [] : [l.min]), ...(l.max === null ? [] : [l.max])];
  const bad = out.length === 0 ? "0" : `EXISTS (SELECT 1 FROM (${sums}) WHERE ${out.join(" OR ")})`;
  return db.prepare(`SELECT json_extract('{}', CASE WHEN ${bad} THEN '$${BALANCE_MARKER}' ELSE '$' END)`)
    .bind(...(out.length === 0 ? [] : binds), ...bounds);
}

/** Fails the batch when any of `groups` sums outside the ledger's bounds (a group without lines is 0). */
export function balanceAssertion(db: D1Database, collectionId: string, l: Ledger, groups: (string | null)[]): D1PreparedStatement {
  return assertion(db, l, groupSumsSql(l), l.by === null ? [collectionId] : [collectionId, JSON.stringify(groups)]);
}

/**
 * Fails the batch when any group with lines (the groups ledgerPageSql lists) sums outside the ledger's bounds; without
 * `by`, the whole collection.
 */
export function wholeLedgerAssertion(db: D1Database, collectionId: string, l: Ledger): D1PreparedStatement {
  if (l.by === null) return balanceAssertion(db, collectionId, l, [null]);
  return assertion(db, l, allGroupsSql(l, l.by), [collectionId]);
}

/** Whether `e` is the failure of a balance assertion (the marker in its message or its cause). */
export function isBalanceFailure(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}`.includes(BALANCE_MARKER);
}
