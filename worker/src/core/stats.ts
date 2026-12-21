// Stats: count, sum, average, min and max of number fields over the entries a list with the same filter and status would
// match (GET /api/<collection>?stats=<field>[,<field>…]), in one statement.

import { assertCanAskStatus } from "./access";
import { getCollection } from "./collections";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { csv, listWhere, parseListParams, type ListParams, type ListStatus } from "./query";
import { viewerIn } from "./role-table";
import type { Collection } from "./types";

export const MAX_STATS_FIELDS = 10;

/** What a stats read asks for: the number fields, in the order asked, and the list's filter and status. */
export interface StatsParams { fields: string[]; filter?: ListParams["filter"]; status?: ListStatus }

/** One field's numbers. `count`: the entries with a JSON number there; with none, `sum` is 0 and the rest null. */
export interface FieldStats { count: number; sum: number; avg: number | null; min: number | null; max: number | null }

export interface StatsResult { entries: number; stats: Record<string, FieldStats> }

/**
 * The stats statement: `entries` (every match), then per field (by position i) `c<i>` (values that are JSON numbers),
 * `s<i>` (their TOTAL: 0.0 when none, and never an integer-overflow failure), `lo<i>` and `hi<i>`. A value stored as text,
 * a boolean or nothing is NULL to every aggregate. Field names match FIELD_NAME_RE, so they are safe in a JSON path
 * literal; callers pass only names that are fields of the collection.
 */
export function statsSql(fields: string[], whereSql: string): string {
  const cols = fields.flatMap((f, i) => {
    const v = `CASE WHEN json_type(data, '$.${f}') IN ('integer', 'real') THEN json_extract(data, '$.${f}') END`;
    return [`COUNT(${v}) AS c${i}`, `TOTAL(${v}) AS s${i}`, `MIN(${v}) AS lo${i}`, `MAX(${v}) AS hi${i}`];
  });
  return `SELECT COUNT(*) AS entries, ${cols.join(", ")} FROM entries WHERE ${whereSql}`;
}

const onlyHint = "stats takes only filter[<field>]=<value> (with any list operator) and status; names that start with _ are ignored.";

/**
 * The parts of a list query that a stats read takes: one `stats` (a comma list, trimmed), `status` and `filter[...]` (read
 * as the list reads them, with its errors). Names that start with `_` are skipped; anything else is `bad_request` naming
 * it, never ignored. The fields are checked against the collection by readStats.
 */
export function parseStatsQuery(query: URLSearchParams): StatsParams {
  let fields: string[] | undefined;
  const rest = new URLSearchParams();
  for (const [key, value] of query) {
    if (key.startsWith("_")) continue;
    if (key === "stats") {
      if (fields !== undefined) {
        throw new FemtoError("bad_request", "stats is given twice", { hint: "Name every field in one stats, for example stats=amount,qty." });
      }
      fields = csv(value);
    } else if (key === "status" || key.startsWith("filter")) {
      rest.append(key, value);
    } else {
      throw new FemtoError("bad_request", `"${key}" cannot be used with stats`, { hint: onlyHint });
    }
  }
  const { filter, status } = parseListParams(rest);
  return { fields: fields ?? [], ...(filter && { filter }), ...(status && { status }) };
}

/** The fields of `def` a stats read takes, checked in order: a list collection, 1 to 10 names, each once, each a number field. */
function checkFields(def: Collection, fields: string[]): void {
  if (def.kind === "single") {
    throw new FemtoError("bad_request", `"${def.name}" is a single collection: stats are for lists`, {
      hint: `Read its one entry with GET /api/${def.name}.`,
    });
  }
  const numbers = def.fields.filter((f) => f.type === "number").map((f) => f.name);
  const hint = numbers.length === 0 ? "This collection has no number field." : `This collection's number fields: ${numbers.join(", ")}.`;
  if (fields.length === 0) throw new FemtoError("bad_request", "stats needs at least one number field", { hint });
  if (fields.length > MAX_STATS_FIELDS) {
    throw new FemtoError("bad_request", `stats takes at most ${MAX_STATS_FIELDS} fields (received ${fields.length})`, {
      hint: "Ask for the rest in a second read.",
    });
  }
  const seen = new Set<string>();
  for (const name of fields) {
    if (seen.has(name)) {
      throw new FemtoError("bad_request", `"${name}" is named twice in stats`, { hint: "Name each field once, for example stats=amount,qty." });
    }
    seen.add(name);
    const f = def.fields.find((x) => x.name === name);
    if (!f) throw new FemtoError("bad_request", `There is no field "${name}" in ${def.name}`, { hint });
    if (f.type !== "number") {
      throw new FemtoError("bad_request", `"${name}" is a ${f.type} field: stats add up number fields only`, { hint });
    }
  }
}

/**
 * Count, sum, avg, min and max of `params.fields` over the entries the caller's list of `collection` would match with the
 * same filter and status: whoever can list the collection reads them (getCollection), and sees what the list shows.
 */
export async function readStats(ctx: Ctx, collection: string, params: StatsParams, pre?: Collection | null): Promise<StatsResult> {
  const def = await getCollection(ctx, collection, pre);
  assertCanAskStatus(ctx, def, params.status);
  checkFields(def, params.fields);
  const w = listWhere(def, params, viewerIn(ctx, def.name), ctx.now().toISOString());
  const row = (await ctx.db.prepare(statsSql(params.fields, w.whereSql)).bind(...w.binds).first<Record<string, number | null>>())!;
  const stats: Record<string, FieldStats> = {};
  params.fields.forEach((name, i) => {
    const count = row[`c${i}`] as number;
    const sum = row[`s${i}`] as number;
    stats[name] = { count, sum, avg: count === 0 ? null : sum / count, min: row[`lo${i}`] ?? null, max: row[`hi${i}`] ?? null };
  });
  return { entries: row.entries as number, stats };
}
