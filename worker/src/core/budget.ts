import type { Collection } from "./types";

// The page budget: a list page holds the longest run of rows whose cost adds up to PAGE_BUDGET or less (the first row always
// comes back). Costs are in units of about one byte of the answer; D1 computes them from each row and sends a row's data with
// it only when the row is within its share of the budget, so the Worker never receives much more data than it returns. The
// budget is internal: the API promises only that a page may hold fewer than `limit`.
//
// Provisional until the 0.19.0 acceptance run on real Cloudflare (Workers Free, 10 ms CPU) measures pages at these weights
// and sets them so a warm page at the budget stays at about 8 ms p90 of CPU.

/** What one page may cost. */
export const PAGE_BUDGET = 1_000_000;
/** A fixed weight per entry: ids, dates and shaping. */
export const ENTRY_COST = 300;
/** With html=1, each byte of a shown Markdown field costs this much more (rendering costs more than copying). */
export const HTML_WEIGHT = 30;
/** With expand, each referenced id in an expanded field (a lookup and a nested entry). */
export const EXPAND_COST = 3_000;

const bytes = (expr: string) => `COALESCE(length(CAST(${expr} AS BLOB)), 0)`;

/**
 * The SQL expression of one row's cost (columns of `entries`): ENTRY_COST, the bytes of the data the page returns (the
 * named fields with `fields`, else the whole data), each shown Markdown field's bytes times HTML_WEIGHT with `html`, and
 * EXPAND_COST per referenced id in a shown expanded field. Field names come from the collection, which keeps them to
 * FIELD_NAME_RE, so they are safe inside a JSON path literal; names that are not fields cost nothing.
 */
export function costSql(c: Collection, opts: { fields?: string[]; html: boolean; expand?: string[] }): string {
  const shown = c.fields.filter((f) => !opts.fields || opts.fields.includes(f.name));
  const parts = [String(ENTRY_COST)];
  parts.push(opts.fields ? shown.map((f) => bytes(`data -> '$.${f.name}'`)).join(" + ") || "0" : bytes("data"));
  if (opts.html) {
    for (const f of shown) if (f.type === "markdown") parts.push(`${HTML_WEIGHT} * ${bytes(`json_extract(data, '$.${f.name}')`)}`);
  }
  for (const f of shown) {
    if (f.type !== "reference" || !f.collection || !opts.expand?.includes(f.name)) continue;
    parts.push(f.multiple === true
      ? `${EXPAND_COST} * COALESCE(json_array_length(data, '$.${f.name}'), 0)`
      : `${EXPAND_COST} * COALESCE(json_type(data, '$.${f.name}') = 'text', 0)`);
  }
  return parts.join(" + ");
}

/** How many of the first rows the page keeps: the longest run whose costs add up to `budget` or less, and at least one. */
export function keptWithin(costs: number[], budget: number): number {
  let run = 0;
  let n = 0;
  for (const c of costs) {
    run += c;
    if (n > 0 && run > budget) break;
    n++;
  }
  return n;
}
