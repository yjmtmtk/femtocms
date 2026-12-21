import { isStaff, type Role } from "./roles";
import { FemtoError } from "./errors";
import type { Collection, FieldDef } from "./types";

export type ListStatus = "draft" | "published" | "pending" | "all";

export interface ListParams {
  limit?: number;
  offset?: number;
  sort?: string;
  filter?: Record<string, string | Record<string, string>>;
  fields?: string[];
  expand?: string[];
  status?: ListStatus;
  /** Also count every match (`total`): one more statement that reads each matching row. */
  total?: boolean;
  /** Markdown fields as HTML only (`html=1`), else as their source only. */
  html?: boolean;
}

export const DEFAULT_LIMIT = 10;
// D1 allows at most 100 bound parameters per statement.
const MAX_BINDS = 100;
export const MAX_IN_VALUES = 50;

const OPERATORS = ["eq", "ne", "lt", "lte", "gt", "gte", "contains", "in"] as const;
type Operator = (typeof OPERATORS)[number];

export const csv = (v: string): string[] => v.split(",").map(s => s.trim()).filter(Boolean);

export function badInt(name: string, v: string): FemtoError {
  return new FemtoError("bad_request", `${name} must be an integer (received "${v}")`, {
    hint: `Use a form like ${name}=10.`,
  });
}

const badFilterKey = (key: string): FemtoError =>
  new FemtoError("bad_request", `Invalid filter format: "${key}"`, {
    hint: "Use filter[field]=value or filter[field][operator]=value.",
  });

/**
 * An on/off query parameter: `1` and `true` are on, `0` and `false` off, and leaving it out is off. Anything else (an empty
 * value and a bare name included) is a `bad_request` naming the parameter.
 */
export function onOff(query: URLSearchParams, name: string): boolean {
  const value = query.get(name);
  if (value === null) return false;
  return onOffValue(name, value);
}

function onOffValue(name: string, value: string): boolean {
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new FemtoError("bad_request", `Invalid ${name} (received "${value}")`, {
    hint: `${name} is on or off: use ${name}=1 (or true) for on, ${name}=0 (or false) for off.`,
  });
}

export type ReadKind = "list" | "entry" | "media" | "activity";

const KNOWN_PARAMS: Record<ReadKind, string[]> = {
  list: ["limit", "offset", "sort", "filter[<field>]", "fields", "expand", "status", "total", "html", "balance", "stats"],
  entry: ["fields", "expand", "html", "preview"],
  media: ["limit", "offset", "total"],
  activity: ["since", "until", "user", "action", "collection", "target", "limit", "offset", "after"],
};

/**
 * The reads (a list, one entry, the media list, the activity log) refuse a query parameter they do not know, so a guessed name
 * (`order`, `per_page`) is not silently ignored. Names that start with `_` are skipped (cache busters).
 */
export function assertKnownParams(query: URLSearchParams, kind: ReadKind): void {
  const known = KNOWN_PARAMS[kind];
  for (const name of query.keys()) {
    if (name.startsWith("_") || known.includes(name)) continue;
    if (kind === "list" && name.startsWith("filter[")) continue;
    throw new FemtoError("bad_request", `Unknown query parameter "${name}"`, {
      hint: `This request takes: ${known.join(", ")} (names that start with _ are ignored).`,
    });
  }
}

/** Parses `limit/offset/sort/filter[...]/fields/expand/status/total/html` from a query string. Values are not validated against a schema here. */
export function parseListParams(query: URLSearchParams): ListParams {
  const params: ListParams = {};
  const filter = new Map<string, string | Record<string, string>>();

  for (const [key, value] of query) {
    switch (key) {
      case "limit":
      case "offset": {
        if (!/^-?\d+$/.test(value.trim())) throw badInt(key, value);
        params[key] = Number(value);
        break;
      }
      case "sort": params.sort = value; break;
      case "fields": params.fields = csv(value); break;
      case "expand": params.expand = csv(value); break;
      case "status":
        if (value !== "draft" && value !== "published" && value !== "pending" && value !== "all") {
          throw new FemtoError("bad_request", `Invalid status (received "${value}")`, {
            hint: "status must be one of draft, published, pending, all.",
          });
        }
        params.status = value;
        break;
      case "total":
      case "html":
        params[key] = onOffValue(key, value);
        break;
      default: {
        if (!key.startsWith("filter")) break; // names the read does not take are refused by assertKnownParams
        const m = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/.exec(key);
        if (!m) throw badFilterKey(key);
        const [, name, op] = m;
        const prev = filter.get(name);
        const ops: Record<string, string> = typeof prev === "string" ? { eq: prev } : { ...prev };
        if (op === undefined && Object.keys(ops).length === 0) filter.set(name, value);
        else {
          ops[op ?? "eq"] = value;
          filter.set(name, ops);
        }
      }
    }
  }
  if (filter.size > 0) params.filter = Object.fromEntries(filter);
  return params;
}

/**
 * The same ListParams as parseListParams gets from the query string, for a caller that already has typed values (MCP).
 * Lists are trimmed like the comma-separated query values, and a filter field with no operators is dropped.
 * An empty field or operator name, or one that contains `]`, is the same `bad_request` the query-string key would give.
 */
export function listParamsFrom(input: {
  limit?: number; offset?: number; sort?: string; filter?: Record<string, string | Record<string, string>>;
  fields?: string[]; expand?: string[]; status?: ListStatus; total?: boolean; html?: boolean;
}): ListParams {
  const params: ListParams = {};
  if (input.limit !== undefined) params.limit = input.limit;
  if (input.offset !== undefined) params.offset = input.offset;
  if (input.sort !== undefined) params.sort = input.sort;
  if (input.fields) params.fields = csv(input.fields.join(","));
  if (input.expand) params.expand = csv(input.expand.join(","));
  if (input.status !== undefined) params.status = input.status;
  if (input.total !== undefined) params.total = input.total;
  if (input.html !== undefined) params.html = input.html;
  const filter = Object.entries(input.filter ?? {}).filter(([, cond]) => typeof cond === "string" || Object.keys(cond).length > 0);
  const validName = (name: string) => name !== "" && !name.includes("]");
  for (const [field, cond] of filter) {
    if (typeof cond === "string") {
      if (!validName(field)) throw badFilterKey(`filter[${field}]`);
    } else {
      for (const op of Object.keys(cond)) if (!validName(field) || !validName(op)) throw badFilterKey(`filter[${field}][${op}]`);
    }
  }
  if (filter.length > 0) params.filter = Object.fromEntries(filter.map(([field, cond]) => [field, typeof cond === "string" ? cond : { ...cond }]));
  return params;
}

// --- column resolution -------------------------------------------------------------------------

type Kind = "string" | "select" | "id" | "number" | "datetime" | "boolean" | "multi";

interface Column {
  expr: string;
  kind: Kind;
  /** JSON path inside `data` for schema fields (used by json_each). */
  path?: string;
}

const OPS_BY_KIND: Record<Kind, readonly Operator[]> = {
  string: OPERATORS,
  select: ["eq", "ne", "in", "contains"],
  id: ["eq", "ne", "in"],
  number: ["eq", "ne", "lt", "lte", "gt", "gte", "in"],
  datetime: ["eq", "ne", "lt", "lte", "gt", "gte", "in"],
  boolean: ["eq", "ne"],
  multi: ["contains"],
};

const BUILTIN: Record<string, Column> = {
  createdAt: { expr: "created_at", kind: "datetime" },
  updatedAt: { expr: "updated_at", kind: "datetime" },
  publishedAt: { expr: "published_at", kind: "datetime" },
  unpublishAt: { expr: "unpublish_at", kind: "datetime" },
  slug: { expr: "slug", kind: "string" },
};

export const BUILTIN_KEYS: readonly string[] = Object.keys(BUILTIN);

function fieldKind(f: FieldDef): Kind | null {
  switch (f.type) {
    case "text": case "textarea": case "markdown": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    case "datetime": return "datetime";
    case "select": return f.multiple ? "multi" : "select";
    // A multiple field holds an array of ids, filtered like a multi-select: contains matches an element.
    case "image": case "file": case "reference": return f.multiple ? "multi" : "id";
    default: return null; // list, json
  }
}

/** Whether a field can carry an `index`: it filters by equality (so not list, json or a multiple field). */
export function indexableField(f: FieldDef): boolean {
  const kind = fieldKind(f);
  return kind !== null && OPS_BY_KIND[kind].includes("eq");
}

function resolveColumns(collection: { fields: FieldDef[] }): Map<string, Column> {
  const cols = new Map<string, Column>();
  for (const f of collection.fields) {
    const kind = fieldKind(f);
    // f.name matches FIELD_NAME_RE (letters, digits, underscore), so it is safe inside a JSON path literal.
    if (kind) cols.set(f.name, { expr: `json_extract(data, '$.${f.name}')`, kind, path: `$.${f.name}` });
  }
  for (const [name, col] of Object.entries(BUILTIN)) cols.set(name, col); // built-ins win on a name clash
  return cols;
}

const usable = (cols: Map<string, Column>) => `Available fields: ${[...cols.keys()].join(", ")}.`;

function unknownField(name: string, cols: Map<string, Column>, what: "filter" | "sort"): FemtoError {
  return new FemtoError("bad_request", `Field cannot be used in ${what}: "${name}"`, {
    hint: `${usable(cols)} Fields of type list or json cannot be used.`,
  });
}

function column(cols: Map<string, Column>, name: string, what: "filter" | "sort"): Column {
  const col = cols.get(name);
  if (!col) throw unknownField(name, cols, what);
  return col;
}

// --- filters -----------------------------------------------------------------------------------

/** `now`: the request's time (ISO), which `now` as a date value stands for (upcoming events: filter[date][gte]=now). */
function convert(kind: Kind, raw: string, name: string, now: string): unknown {
  switch (kind) {
    case "number": {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n)) {
        throw new FemtoError("bad_request", `"${name}" must be a number (received "${raw}")`, { hint: `filter[${name}]=1000` });
      }
      return n;
    }
    case "boolean":
      if (raw === "true") return 1;
      if (raw === "false") return 0;
      throw new FemtoError("bad_request", `"${name}" must be true or false (received "${raw}")`, { hint: `filter[${name}]=true` });
    case "datetime": {
      if (raw === "now") return now;
      const t = Date.parse(raw);
      if (Number.isNaN(t)) {
        throw new FemtoError("bad_request", `"${name}" must be a date-time in ISO 8601 format, or now (received "${raw}")`, {
          hint: `filter[${name}][gte]=2026-01-01T00:00:00Z, or filter[${name}][gte]=now for the time of the request`,
        });
      }
      return new Date(t).toISOString();
    }
    default: return raw;
  }
}

const SQL_OP: Record<"eq" | "lt" | "lte" | "gt" | "gte", string> = { eq: "=", lt: "<", lte: "<=", gt: ">", gte: ">=" };
const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);

function condition(col: Column, op: Operator, raw: string, name: string, binds: unknown[], now: string): string {
  if (!OPS_BY_KIND[col.kind].includes(op)) {
    throw new FemtoError("bad_request", `Operator "${op}" cannot be used with "${name}"`, {
      hint: `Operators available for "${name}": ${OPS_BY_KIND[col.kind].join(", ")}.`,
    });
  }
  const { expr } = col;
  switch (op) {
    case "ne":
      binds.push(convert(col.kind, raw, name, now));
      return `(${expr} IS NULL OR ${expr} != ?)`;
    case "in": {
      const values = csv(raw);
      if (values.length === 0 || values.length > MAX_IN_VALUES) {
        throw new FemtoError("bad_request", `in for "${name}" needs 1 to ${MAX_IN_VALUES} comma-separated values`, {
          hint: `filter[${name}][in]=a,b,c`,
        });
      }
      for (const v of values) binds.push(convert(col.kind, v, name, now));
      return `${expr} IN (${values.map(() => "?").join(", ")})`;
    }
    case "contains":
      if (col.kind === "multi") {
        binds.push(raw);
        return `EXISTS (SELECT 1 FROM json_each(entries.data, '${col.path}') WHERE value = ?)`;
      }
      binds.push(`%${likeEscape(raw)}%`);
      return `${expr} LIKE ? ESCAPE '\\'`;
    default:
      binds.push(convert(col.kind, raw, name, now));
      return `${expr} ${SQL_OP[op]} ?`;
  }
}

function filterClauses(cols: Map<string, Column>, filter: NonNullable<ListParams["filter"]>, binds: unknown[], now: string): string[] {
  const out: string[] = [];
  for (const [name, spec] of Object.entries(filter)) {
    const col = column(cols, name, "filter");
    const ops = typeof spec === "string" ? { eq: spec } : spec;
    for (const [op, raw] of Object.entries(ops)) {
      if (!(OPERATORS as readonly string[]).includes(op)) {
        throw new FemtoError("bad_request", `Unknown operator: "${op}"`, { hint: `Available operators: ${OPERATORS.join(", ")}.` });
      }
      out.push(condition(col, op as Operator, String(raw), name, binds, now));
    }
  }
  return out;
}

// --- sorting -----------------------------------------------------------------------------------

// Nulls sort last in every direction, as before. SQLite sorts NULL first, so DESC already puts them last; only an ASC key
// that can hold NULL needs `x IS NULL, ` in front. Keys that never hold NULL (created_at, updated_at, id, and published_at
// for the public, who only sees entries with a publish time) go without it, so the order indexes can serve the ORDER BY.
// Schema fields come out of json_extract and are always wrapped: an entry may lack the field, and the planner has no
// index on them anyway. The trailing `id` makes the order total, so pages are stable even when every other key ties.
export interface OrderKey { expr: string; desc: boolean; nullable: boolean; json?: boolean }
const DEFAULT_KEYS = (staff: boolean): OrderKey[] => [
  { expr: "published_at", desc: true, nullable: staff }, { expr: "created_at", desc: true, nullable: false },
];
const ID_KEY: OrderKey = { expr: "id", desc: false, nullable: false };

const NEVER_NULL = new Set(["created_at", "updated_at", "id"]);

/** The order keys of `sort`, `id` last. `byDefault`: `sort` named no key, so the default order is used. */
function orderKeys(cols: Map<string, Column>, sort: string | undefined, staff: boolean): { keys: OrderKey[]; byDefault: boolean } {
  const keys = sort ? csv(sort) : [];
  const byDefault = keys.length === 0;
  const parts = byDefault ? DEFAULT_KEYS(staff) : keys.map((key): OrderKey => {
    const desc = key.startsWith("-");
    const name = desc ? key.slice(1) : key;
    const col = column(cols, name, "sort");
    if (col.kind === "multi") {
      const sortable = [...cols].filter(([, c]) => c.kind !== "multi").map(([n]) => n).join(", ");
      throw new FemtoError("bad_request", `"${name}" holds several values (a multiple field) and cannot be used in sort`, {
        hint: `A list cannot be ordered by a field with several values; remove "${name}" from sort. Fields you can sort by: ${sortable}.`,
      });
    }
    const nullable = col.expr === "published_at" ? staff : !NEVER_NULL.has(col.expr);
    return { expr: col.expr, desc, nullable, json: col.path !== undefined };
  });
  return { keys: [...parts, ID_KEY], byDefault };
}

function orderSql(keys: OrderKey[]): string {
  return keys.map(k => `${k.json || (k.nullable && !k.desc) ? `${k.expr} IS NULL, ` : ""}${k.expr} ${k.desc ? "DESC" : "ASC"}`).join(", ");
}

/** The ORDER BY of a public list without `sort`: newest first. */
export const DEFAULT_ORDER_SQL = orderSql([...DEFAULT_KEYS(false), ID_KEY]);

/**
 * The columns of a field index for `sort` (`true`: the default order), taken from the list query's own order keys so an
 * index equals the ORDER BY exactly. `sql` is the public ORDER BY, trailing `id` included; `keys` are the sort keys without it.
 * Throws what the list query throws for an unknown or multiple-field key.
 */
export function indexOrder(fields: FieldDef[], sort: string | true): { keys: { name: string; desc: boolean }[]; sql: string } {
  const text = sort === true ? "-publishedAt,-createdAt" : sort;
  const { keys: ordered } = orderKeys(resolveColumns({ fields }), text, false);
  const keys = csv(text).map(k => (k.startsWith("-") ? { name: k.slice(1), desc: true } : { name: k, desc: false }));
  return { keys, sql: orderSql(ordered) };
}

// --- builder -----------------------------------------------------------------------------------

export interface ListQuery {
  /**
   * Page query. `LIMIT`/`OFFSET` are already-clamped integers inlined into the SQL; only `binds` are bound. It asks for
   * `limit + 1` rows: a row past the page means there is a next one (`hasMore`), without counting every match. The data
   * comes as `fdata` (never `data`, so WHERE and ORDER BY keep reading the stored column): with `projected`, only the
   * named fields (`json_object`; a key the entry does not have is null), else the stored data.
   */
  sql: string;
  projected: boolean;
  countSql: string;
  binds: unknown[];
  limit: number;
  offset: number;
}

/**
 * Runs a page statement that asks for `limit + 1` rows and answers `{ rows, hasMore, total? }`: `rows` holds at most `limit`,
 * `hasMore` says a row came back past them. `count` builds the statement counting every match; only when it is given (the
 * caller asked for a total) is it prepared, and it joins the page in one batch.
 */
export async function runPage<R>(
  db: D1Database, page: D1PreparedStatement, limit: number, count?: () => D1PreparedStatement,
): Promise<{ rows: R[]; hasMore: boolean; total?: number }> {
  let rows: R[];
  let total: number | undefined;
  if (count) {
    const [p, n] = await db.batch([page, count()]);
    rows = p.results as R[];
    total = (n.results[0] as { n: number }).n;
  } else {
    rows = (await page.all<R>()).results;
  }
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit, ...(total !== undefined && { total }) };
}

/** `v` floored into [min, max]; `fallback` when it is not given. */
export function clampInt(v: number | undefined, fallback: number, min: number, max: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** Who reads a collection: the role it reads with (readRoleIn) and its user (null without one), whose own drafts a contributor sees. */
export interface Viewer { role: Role; userId: string | null }

/**
 * The WHERE clauses (and their binds, the collection id first) for the entries of `collection` that `viewer` sees when it
 * asks for `requested`, and the status they apply. `now`: an ISO timestamp; outsiders do not see entries published after
 * it, or unpublished before it. A contributor sees published entries and the drafts its user created (none without a
 * user). `pin`: write the deleted_at and status terms with a unary +, which takes them off the order indexes (see
 * buildListQuery); the rows are the same.
 */
export function visibleWhere(
  collection: Collection, viewer: Viewer, requested: ListStatus, now: string, pin = false,
): { where: string[]; binds: unknown[]; status: ListStatus } {
  // Read keys and the public only ever see published entries, whatever they ask for.
  const staff = isStaff(viewer.role);
  const status = staff ? requested : "published";
  const binds: unknown[] = [collection.id];
  const p = pin ? "+" : "";
  const where = ["collection_id = ?", `${p}deleted_at IS NULL`];
  if (status === "pending") where.push(`${p}status = 'draft'`, "review_requested_at IS NOT NULL"); // pending = drafts with the review flag
  else if (status !== "all") {
    where.push(`${p}status = ?`);
    binds.push(status);
  }
  if (viewer.role === "contributor" && status !== "published") {
    // Its own drafts only: a draft list is the drafts its user created; `all` adds them to the published entries.
    if (viewer.userId === null) where.push(`${p}status = 'published'`);
    else {
      where.push(status === "all" ? "(status = 'published' OR created_by = ?)" : "created_by = ?");
      binds.push(viewer.userId);
    }
  }
  if (!staff) {
    where.push("published_at <= ?"); // scheduled entries stay hidden until their time
    where.push("(unpublish_at IS NULL OR unpublish_at > ?)"); // expired entries are hidden from then on
    binds.push(now, now);
  }
  return { where, binds, status };
}

/** json_object takes at most 127 arguments: more named fields than this read full rows. */
const MAX_PROJECTED = 63;

/**
 * The SQL of a list row's data with `fields`: an object of only the named names that are fields of `c` (names that are not
 * fields never reach the SQL; field names match FIELD_NAME_RE, so they are safe in a literal). Null without `fields` or
 * with more than MAX_PROJECTED of them.
 */
export function projectionSql(c: Collection, fields: string[] | undefined): string | null {
  if (!fields) return null;
  const named = c.fields.filter((f) => fields.includes(f.name));
  if (named.length > MAX_PROJECTED) return null;
  return `json_object(${named.map((f) => `'${f.name}', data -> '$.${f.name}'`).join(", ")})`;
}

/** The entry columns a page reads (EntryRow), but data. */
const ROW_COLUMNS = ["id", "collection_id", "slug", "status", "created_at", "updated_at", "published_at", "unpublish_at", "deleted_at",
  "created_by", "updated_by", "review_requested_at"];

/**
 * Whether the list should pin (unary +) its visibility terms so the index of a field it filters on with `=` wins. Without
 * statistics the planner prefers the order indexes, which match collection_id, deleted_at and status, and walks every entry
 * of the collection; pinned, the field's index, which starts with collection_id and the field, wins. Only where that reads
 * no more: a unique value (rare), or a field index that serves the list's order, or a list sorted first by a field value
 * (which reads every match anyway; sorted first by a built-in key, the order index stops after the page). Elsewhere the order indexes keep delivering the order and the status, and stop after the page.
 * A name a built-in key shadows filters on the entry's own column, which has no such index. Without `keys` (a read with no
 * order, such as stats, which reads every match anyway) a field index pins like a unique field, drafts and pending aside.
 */
function pinsFieldIndex(collection: Collection, filter: ListParams["filter"], status: ListStatus, keys?: OrderKey[]): boolean {
  return Object.entries(filter ?? {}).some(([name, spec]) => {
    const value = typeof spec === "string" ? spec : Object.hasOwn(spec, "eq") ? spec.eq : undefined;
    const f = value === undefined || BUILTIN_KEYS.includes(name) ? undefined : collection.fields.find((x) => x.name === name);
    if (!f) return false;
    if (f.unique === true && value !== "") return true;
    // Drafts are few: entries_status finds them faster than a field index.
    if (!f.index || status === "draft" || status === "pending") return false;
    if (keys === undefined) return true;
    try {
      const served = indexOrder(collection.fields, f.index === true ? true : f.index.sort).sql === orderSql(keys);
      return served || keys[0]?.json === true;
    } catch {
      return false; // a stale sort: the index was not built
    }
  });
}

/**
 * The WHERE of a list (joined with AND, without the keyword) and its binds: what `viewer` sees of `collection` with the
 * params' status (staff; everyone else reads published) and filters, the visibility terms pinned when a field index
 * should win (pinsFieldIndex; `order`: the list's order keys, none for a read without an order). `now` as for visibleWhere.
 */
export function listWhere(
  collection: Collection, params: Pick<ListParams, "filter" | "status">, viewer: Viewer, now: string, order?: OrderKey[],
): { whereSql: string; binds: unknown[]; status: ListStatus } {
  const cols = resolveColumns(collection);
  // A caller that reads no drafts was refused before (assertCanAskStatus); this only keeps a mistaken caller from reading them.
  const requested = isStaff(viewer.role) ? params.status ?? "published" : "published";
  const pin = pinsFieldIndex(collection, params.filter, requested, order);
  const { where, binds, status } = visibleWhere(collection, viewer, requested, now, pin);
  const fixed = binds.length;
  where.push(...filterClauses(cols, params.filter ?? {}, binds, now));
  if (binds.length > MAX_BINDS) {
    throw new FemtoError("bad_request", "Too many filter conditions", { hint: `The total number of values is limited to ${MAX_BINDS - fixed}.` });
  }
  return { whereSql: where.join(" AND "), binds, status };
}

/** `now`: an ISO timestamp, as for visibleWhere. `maxLimit`: the site's list max (plan.ts), required so no caller forgets it. */
export function buildListQuery(collection: Collection, params: ListParams, viewer: Viewer, now: string, maxLimit: number): ListQuery {
  const limit = clampInt(params.limit, DEFAULT_LIMIT, 1, maxLimit);
  const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const { keys, byDefault } = orderKeys(resolveColumns(collection), params.sort, isStaff(viewer.role));
  const { whereSql, binds, status } = listWhere(collection, params, viewer, now, keys);

  // A draft or pending list in the default order: by itself the planner walks entries_recent through every live entry to
  // find the few drafts. The unary + takes the first key off that index, so the status equality wins. It cannot change the
  // order (published_at has no COLLATE). Public lists and status=all keep the plain column, which entries_recent serves.
  const orderBy = byDefault && (status === "draft" || status === "pending") ? `+${orderSql(keys)}` : orderSql(keys);
  const page = `FROM entries WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ${limit + 1} OFFSET ${offset}`;
  const fdata = projectionSql(collection, params.fields);
  return {
    sql: `SELECT ${ROW_COLUMNS.join(", ")}, ${fdata ?? "data"} AS fdata ${page}`,
    projected: fdata !== null,
    countSql: `SELECT COUNT(*) AS n FROM entries WHERE ${whereSql}`,
    binds, limit, offset,
  };
}
