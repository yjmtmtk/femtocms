// Ledgers: a number field whose sum per group (the value of its `by` field) stays within min..max. Nothing is stored but
// the lines: every sum is read from the balance index (indexes.ts), whose columns are the expressions used here verbatim.

import { collectionChangedWhileSaving, getCollection, isDefinitionChanged } from "./collections";
import type { Ctx } from "./context";
import { d1ErrorText } from "./d1";
import { FemtoError, type Issue } from "./errors";
import { capsOf } from "./plan";
import { badInt, clampInt, csv, DEFAULT_LIMIT, MAX_IN_VALUES } from "./query";
import { readRoleIn } from "./role-table";
import type { Collection, FieldDef } from "./types";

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
  return d1ErrorText(e).includes(BALANCE_MARKER);
}

// --- changing a ledger's definition --------------------------------------------------------------------------

/**
 * What the lines already written break of a ledger: up to 5 groups out of range, up to 5 lines with an amount but no
 * group, and up to 5 lines whose amount is not an integer (written before `integer` or the balance was set).
 */
export interface LedgerBreaks { groups: { group: string | null; sum: number }[]; orphans: string[]; notIntegers: string[] }

const SHOWN = 5;

// A live line whose amount is there but not an integer: SUM counts a real or a numeric text, so the sums would not be
// exact. json_type is NULL for an absent amount and 'null' for a null one: neither is an amount.
const notIntegerSql = (l: Ledger) =>
  `e.collection_id = ? AND e.deleted_at IS NULL AND json_type(e.data, '$.${l.field}') NOT IN ('integer', 'null')`;

/**
 * The groups of `l` out of its bounds (in group order), the ids of live lines with an amount and no `by` value, and of
 * live lines whose amount is not an integer, up to 5 each, in one batch. `l` names the fields as stored now. Trashed
 * lines are not read: one with either fault is refused when it is restored (restoreRefusal).
 */
export async function ledgerBreaks(db: D1Database, collectionId: string, l: Ledger): Promise<LedgerBreaks> {
  const out = [...(l.min === null ? [] : ["s < ?"]), ...(l.max === null ? [] : ["s > ?"])];
  const bounds = [...(l.min === null ? [] : [l.min]), ...(l.max === null ? [] : [l.max])];
  const sums = l.by === null ? groupSumsSql(l) : allGroupsSql(l, l.by);
  const stmts = [
    db.prepare(`SELECT g, s FROM (${sums}) WHERE ${out.length === 0 ? "0" : out.join(" OR ")} ORDER BY g LIMIT ${SHOWN}`).bind(collectionId, ...bounds),
    db.prepare(`SELECT e.id FROM entries e WHERE ${notIntegerSql(l)} ORDER BY e.id LIMIT ${SHOWN}`).bind(collectionId),
    ...(l.by === null ? [] : [
      db.prepare(`SELECT e.id FROM entries e WHERE ${lines(l)} AND ${x(l.by)} IS NULL ORDER BY e.id LIMIT ${SHOWN}`).bind(collectionId),
    ]),
  ];
  const [groups, notIntegers, orphans] = await db.batch<Record<string, unknown>>(stmts);
  return {
    groups: groups!.results.map((r) => ({ group: r.g as string | null, sum: r.s as number })),
    orphans: (orphans?.results ?? []).map((r) => r.id as string),
    notIntegers: notIntegers!.results.map((r) => r.id as string),
  };
}

/**
 * Fails the batch (as a balance assertion) when a live line has an amount that is not an integer or, with `by`, an
 * amount and no `by` value.
 */
export function linesAssertion(db: D1Database, collectionId: string, l: Ledger): D1PreparedStatement {
  const bad = [
    `EXISTS (SELECT 1 FROM entries e WHERE ${notIntegerSql(l)})`,
    ...(l.by === null ? [] : [`EXISTS (SELECT 1 FROM entries e WHERE ${lines(l)} AND ${x(l.by)} IS NULL)`]),
  ];
  return db.prepare(`SELECT json_extract('{}', CASE WHEN ${bad.join(" OR ")} THEN '$${BALANCE_MARKER}' ELSE '$' END)`)
    .bind(...bad.map(() => collectionId));
}

/** Whether ledgerBreaks found anything. */
export const breaksAny = (b: LedgerBreaks): boolean => b.groups.length > 0 || b.orphans.length > 0 || b.notIntegers.length > 0;

/**
 * The refusal of a definition change the lines already break (`l` with the names after the change): a balance added,
 * or one whose `by`, `min` or `max` changes. Lines the ledger cannot count come first (amounts that are not integers,
 * then lines without a group): until they are fixed, the group sums are not final.
 */
export function ledgerBreaksError(l: Ledger, b: LedgerBreaks): FemtoError {
  if (b.notIntegers.length > 0) {
    return new FemtoError("conflict", `Lines have a ${l.field} that is not an integer: ${b.notIntegers.join(", ")}`, {
      hint: `Set their ${l.field} to a whole number (or clear it), then send this change again.`,
    });
  }
  if (b.orphans.length > 0) {
    return new FemtoError("conflict", `Lines have ${l.field} but no ${l.by}: ${b.orphans.join(", ")}`, {
      hint: `Set their ${l.by} (or clear their ${l.field}), then send this change again.`,
    });
  }
  const at = (s: number) => (l.min !== null && s < l.min ? `below ${l.min}` : `above ${l.max}`);
  const named = b.groups.map(({ group, sum: s }) => `${l.by === null ? l.field : `${l.by} "${group}"`} is at ${s} (${at(s)})`);
  return new FemtoError("conflict", `The lines already break this balance: ${named.join(", ")}`, {
    hint: "Add lines that bring them back into the range, or change min / max.",
  });
}

// --- refusing a write (single writes, batches, trash and restore) --------------------------------------------

/**
 * A line of a ledger with `by` must name its group: a number under the field and no value under `by` is refused on
 * `data.<by>` (else the line would count in no group the check reads).
 */
export function ledgerIssues(fields: FieldDef[], data: Record<string, unknown>): Issue[] {
  const l = ledgerOf(fields);
  if (!l || l.by === null || typeof data[l.field] !== "number" || (data[l.by] !== undefined && data[l.by] !== null)) return [];
  return [{ path: `data.${l.by}`, message: `required on a line of this ledger (it has ${l.field})`, expected: `the ${l.by} this line belongs to` }];
}

/**
 * Why a trashed entry cannot come back as a line of the ledger in `fields`: an amount that is not an integer, or an amount
 * and no group (both written before the balance was added; a trashed line counts in no check). Null when it can. A
 * trashed entry cannot be edited, so the hint gives the way round.
 */
export function restoreRefusal(fields: FieldDef[], data: Record<string, unknown>): FemtoError | null {
  const l = ledgerOf(fields);
  if (!l) return null;
  const amount = data[l.field];
  const notInteger = amount !== undefined && amount !== null && !Number.isInteger(amount);
  const orphan = ledgerIssues(fields, data);
  if (!notInteger && orphan.length === 0) return null;
  const fixes = [
    ...(notInteger ? [`set its ${l.field} to a whole number (or clear it)`] : []),
    ...(orphan.length ? [`set its ${l.by} (or clear its ${l.field})`] : []),
  ];
  return new FemtoError("validation_failed", "Invalid input", {
    issues: [
      ...(notInteger ? [{ path: `data.${l.field}`, message: "must be an integer (this ledger sums it)", expected: "integer", received: amount }] : []),
      ...orphan,
    ],
    hint: `A trashed entry cannot be edited. To bring it back: remove the balance from ${l.field}, restore the entry, ` +
      `${fixes.join(" and ")}, then add the balance again.`,
  });
}

/** Whether the caller reads `c`, so a refusal may name the group and its balance (a submitter reads as a visitor). */
export function ledgerReadable(ctx: Ctx, c: Pick<Collection, "name" | "public">): boolean {
  return !(readRoleIn(ctx, c.name) === "public" && !c.public);
}

const unchanged = (m: LineMove) =>
  m.before !== null && m.after !== null && m.before.group === m.after.group && m.before.amount === m.after.amount;
const touches = (m: LineMove, g: string | null) => !unchanged(m) && (m.before?.group === g || m.after?.group === g);
const of = (l: Ledger, g: string | null) => (l.by === null ? "" : ` for ${l.by} "${g}"`);
const forGroup = (l: Ledger, g: string | null) => (l.by === null ? "" : ` for ${g}`);

/**
 * The answer to a write batch that a definition guard or the balance assertion stopped: the collection changed while saving,
 * or no room for the line (balanceRefusal, with groups named when the caller may read the ledger). null for any other
 * failure, which the caller maps its own way. `l` is the collection's ledger, null for none.
 */
export async function guardRefusal(
  ctx: Ctx, e: unknown, c: Pick<Collection, "id" | "name" | "public">, l: Ledger | null, moves: LineMove[],
): Promise<FemtoError | null> {
  if (isDefinitionChanged(e)) return collectionChangedWhileSaving(c.name);
  if (l && isBalanceFailure(e)) return balanceRefusal(ctx, c, l, moves, ledgerReadable(ctx, c));
  return null;
}

/**
 * The error of a write whose balance assertion failed. The failed batch was rolled back, so the sums read here (one
 * statement) are the balances before the write; each group ends at `now − Σ before + Σ after`. The refusal names the
 * group out of range that the lowest move touches (by `index`, else in order). `nameGroups` false (a caller who cannot
 * read the collection): only that there is no room, nothing read. None out of range: another write moved it meanwhile.
 */
export async function balanceRefusal(
  ctx: Ctx, c: { id: string; name: string }, l: Ledger, moves: LineMove[], nameGroups: boolean,
): Promise<FemtoError> {
  if (!nameGroups) return new FemtoError("conflict", "No room left for this line", { hint: "Nothing was saved." });
  const groups = touchedGroups(moves);
  const { results } = await groupSumsStatement(ctx.db, c.id, l, groups).all<{ g: string | null; s: number }>();
  const now = new Map(results.map((r) => [r.g, r.s]));
  const first = (g: string | null) => Math.min(...moves.flatMap((m, i) => (touches(m, g) ? [m.index ?? i] : [])));
  const out = groups.flatMap((g) => {
    const n = now.get(g) ?? 0;
    let end = n;
    for (const m of moves) {
      if (m.before?.group === g) end -= m.before.amount;
      if (m.after?.group === g) end += m.after.amount;
    }
    if (l.min !== null && end < l.min) return [{ g, n, below: true, at: first(g) }];
    if (l.max !== null && end > l.max) return [{ g, n, below: false, at: first(g) }];
    return [];
  }).sort((p, q) => p.at - q.at);
  const hit = out[0];
  if (!hit) {
    return new FemtoError("conflict", "The balance changed while this was being saved", { hint: "Read the balance again (?balance=1) and retry." });
  }
  const { g, n } = hit;
  // Removing or lowering a positive line of the group (trashing the opening line): what is left is in use, not missing.
  const inUse = moves.some((m) =>
    touches(m, g) && m.before?.group === g && m.before.amount > 0 && !(m.after?.group === g && m.after.amount >= m.before.amount));
  const message = hit.below
    ? `This would take the balance of ${l.field}${of(l, g)} below ${l.min} (it is ${n})`
    : `This would take the balance of ${l.field}${of(l, g)} above ${l.max} (it is ${n})`;
  const hint = !hit.below
    ? `There is no room above ${l.max}${forGroup(l, g)}.`
    : inUse ? "Lines still use it."
      : n <= l.min! ? `Nothing is left${forGroup(l, g)}.` : `Only ${n - l.min!} left${forGroup(l, g)}.`;
  const indexed = moves.some((m) => m.index !== undefined);
  return new FemtoError("conflict", message, { hint, ...(indexed && { items: [{ index: hit.at, code: "conflict" as const, message, hint }] }) });
}

// --- reading the balance (GET /api/<collection>?balance=1) --------------------------------------------------

/** What a balance read asks for. `field`: the filter's name as sent (it must be the ledger's `by`); `groups`: the values asked for. */
export interface BalanceParams { field?: string; groups?: string[]; limit?: number; offset?: number }

export interface BalanceResult {
  items: Record<string, string | number>[];
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
}

const onlyHint = "balance=1 takes only filter[<by field>]=<value>, filter[<by field>][in]=a,b, limit and offset.";
const refuse = (what: string): FemtoError => new FemtoError("bad_request", `${what} cannot be used with balance=1`, { hint: onlyHint });

/**
 * The parts of a list query that a balance read takes: `balance`, `limit`, `offset` and one `filter[<by>]`, `filter[<by>][eq]`
 * or `filter[<by>][in]` (1 to 50 values). Names that start with `_` are skipped; anything else is `bad_request`, not ignored.
 */
export function parseBalanceQuery(query: URLSearchParams): BalanceParams {
  const params: BalanceParams = {};
  for (const [key, value] of query) {
    if (key.startsWith("_") || key === "balance") continue;
    if (key === "limit" || key === "offset") {
      if (!/^-?\d+$/.test(value.trim())) throw badInt(key, value);
      params[key] = Number(value);
      continue;
    }
    const m = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/.exec(key);
    if (!m || (m[2] !== undefined && m[2] !== "eq" && m[2] !== "in") || params.field !== undefined) throw refuse(`"${key}"`);
    const groups = m[2] === "in" ? csv(value) : value === "" ? [] : [value];
    if (groups.length === 0 || groups.length > MAX_IN_VALUES) {
      throw new FemtoError("bad_request", `"${key}" takes 1 to ${MAX_IN_VALUES} values`, { hint: onlyHint });
    }
    params.field = m[1];
    params.groups = groups;
  }
  return params;
}

/**
 * The balance of the collection's ledger: one `{ <by>: <group>, <field>: <sum> }` per group, ordered by group (without `by`,
 * the one `{ <field>: <sum> }`). Whoever can list the collection reads it (getCollection). `params.groups` asks for those
 * groups, each answered, 0 when it has no lines; else every group with lines is listed.
 */
export async function readBalance(ctx: Ctx, collection: string, params: BalanceParams, pre?: Collection | null): Promise<BalanceResult> {
  const def = await getCollection(ctx, collection, pre);
  const l = ledgerOf(def.fields);
  if (!l) {
    throw new FemtoError("bad_request", `Collection "${collection}" has no balance field`, {
      hint: "A balance is a number field with balance set (see the collections guide).",
    });
  }
  if (params.groups !== undefined && (l.by === null || (params.field !== undefined && params.field !== l.by))) {
    throw new FemtoError("bad_request", l.by === null
      ? `"${collection}" has no balance by field to filter`
      : `"${params.field}" is not the balance's by field`, { hint: onlyHint });
  }
  const limit = clampInt(params.limit, DEFAULT_LIMIT, 1, capsOf(ctx.env).list);
  const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  let rows: { g: string | null; s: number }[];
  if (params.groups !== undefined) {
    const asked = [...new Set(params.groups)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).slice(offset, offset + limit + 1);
    rows = asked.length === 0 ? [] : (await groupSumsStatement(ctx.db, def.id, l, asked).all<{ g: string | null; s: number }>()).results;
  } else {
    rows = (await ctx.db.prepare(ledgerPageSql(l, limit, offset)).bind(def.id).all<{ g: string | null; s: number }>()).results;
  }
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => (l.by === null ? { [l.field]: r.s } : { [l.by]: r.g as string, [l.field]: r.s }));
  return { items, limit, offset, hasMore, ...(hasMore && { nextOffset: offset + limit }) };
}
