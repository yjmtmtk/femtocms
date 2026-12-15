import { isObject } from "../../../worker/src/core/ids";
import { SCHEMA_VERSION, schemaState, type SchemaState } from "../../../worker/src/core/schema";
import { syncUniqueIndexesVia } from "../../../worker/src/core/unique-index";
import { cfFailure, runSql } from "./cloudflare";
import { outputTail, type Runner } from "./tools";

export { SCHEMA_VERSION, schemaState, type SchemaState };

// D1 remembers applied migrations by file name, so a database from a femtocms before 0.6 (its own 0001_init.sql)
// would never get the new schema and the new Worker would run on the old tables. Schema 3 (0.6.x, 0.7.x) is upgraded
// in place by the later migration files. `dev`, `deploy` and `upgrade` read the schema version first: the
// local database through the local runner, production through cf (here).

const TABLES_SQL = "SELECT name FROM sqlite_master WHERE type = 'table'";
const VERSION_SQL = "SELECT value FROM settings WHERE key = 'schema_version'";

/**
 * The rows of one `cf d1 raw` answer: a JSON array with one result per statement, each `{ results: { columns, rows } }`.
 * cf may print warnings or banners around it, so every line that starts a JSON value is tried, and trailing lines are
 * dropped until the text parses. Anything that is not a query result gives undefined. Once a candidate says the query
 * failed, scanning stops: a pretty-printed failed envelope must never fall through to a successful statement inside it.
 */
function rowsOf(output: string): unknown[] | undefined {
  const lines = output.split("\n");
  for (let start = 0; start < lines.length; start++) {
    const first = lines[start]!.trimStart()[0];
    if (first !== "[" && first !== "{") continue;
    for (let end = lines.length; end > start; end--) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines.slice(start, end).join("\n"));
      } catch {
        continue;
      }
      const rows = rowsFrom(parsed);
      if (rows === "failed") return undefined;
      if (rows) return rows;
      break; // valid JSON, but not a query result: look at the next candidate
    }
  }
  return undefined;
}

function rowsFrom(parsed: unknown): unknown[] | "failed" | undefined {
  let result: unknown = parsed;
  // A failed query must never read as "no rows", which would mean "new database".
  if (isObject(result) && result.success === false) return "failed";
  if (isObject(result) && Array.isArray(result.result)) result = result.result; // the API's own envelope
  if (Array.isArray(result)) result = result[0]; // the first statement
  if (isObject(result) && result.success === false) return "failed";
  if (!isObject(result)) return undefined;
  const results = result.results;
  if (Array.isArray(results)) return results; // rows as objects
  if (isObject(results) && Array.isArray(results.rows)) return results.rows;
  return undefined;
}

/** The first value of a row, whether cf gave the row as an array or as an object. */
const firstValue = (row: unknown): unknown => (Array.isArray(row) ? row[0] : isObject(row) ? Object.values(row)[0] : undefined);

/**
 * Runs one read-only statement with `cf d1 raw` and returns its rows; `what` names it in errors ("the database schema (tables)").
 * Throws with cf's output when cf fails or prints something that is not a query result, so an unreadable answer is never
 * taken for "no rows".
 */
async function queryRows(run: Runner, d1Id: string, sql: string, what: string): Promise<unknown[]> {
  const r = await run(["d1", "raw", d1Id, "--sql", sql]);
  if (r.code !== 0) throw cfFailure(`read ${what}`, r);
  const rows = rowsOf(r.stdout);
  if (!rows) {
    throw new Error(
      `Could not read ${what}: cf printed output that is not a query result, so nothing was assumed. End of cf's output:\n${outputTail(r)}`,
    );
  }
  return rows;
}

/**
 * Reads the table names of the production database, then `settings.schema_version` if the `settings` table exists, with
 * read-only `cf d1 raw` queries. When cf fails or prints something that is not a query result, it throws with cf's output:
 * an unreadable database is never taken for a new one.
 */
export async function readSchemaState(run: Runner, d1Id: string): Promise<SchemaState> {
  const query = (sql: string, what: string) => queryRows(run, d1Id, sql, `the database schema (${what})`);
  const tables = (await query(TABLES_SQL, "tables")).map((row) => String(firstValue(row)));
  let version: string | null = null;
  if (tables.includes("settings")) {
    const value = firstValue((await query(VERSION_SQL, "schema_version"))[0]);
    version = value === undefined || value === null ? null : String(value);
  }
  const state = schemaState({ tables, version });
  if (state === "newer") throw newerError(version);
  return state;
}

/**
 * Makes the production database's unique indexes match its collections' unique fields, with `cf d1 raw`: one read, and one
 * write of the DDL joined by `;\n` when there is any. Call it after the migrations. It is idempotent, so a run that stopped
 * half-way is finished by the next one. Returns the DDL it applied (none: no write at all).
 */
export function syncUniqueIndexesRemote(run: Runner, d1Id: string): Promise<string[]> {
  return syncUniqueIndexesVia(
    async (sql) => (await queryRows(run, d1Id, sql, "the unique indexes")).map(indexStateRow),
    (ddl) => runSql(run, d1Id, ddl.join(";\n"), "index the unique fields"),
  );
}

/** A row of UNIQUE_INDEX_STATE_SQL (`k`, `v`), whether cf gave it as an array or as an object. */
function indexStateRow(row: unknown): { k: string; v: string } {
  const [k, v] = Array.isArray(row) ? row : isObject(row) ? [row.k, row.v] : [];
  if (typeof k !== "string" || typeof v !== "string") throw new Error(`Could not read the unique indexes: cf printed an unexpected row: ${JSON.stringify(row)}`);
  return { k, v };
}

/**
 * About how many rows applying schema 8 (0006_v8.sql) writes, once: one per row of each index it creates (entries_status,
 * entries_recent and entries_updated hold every entry; entries_unpublish and entries_trashed the entries with unpublish_at
 * or deleted_at; media_recent every media file and media_trashed the trashed ones).
 */
export const INDEX_WRITES_SQL =
  "SELECT (SELECT COUNT(*) * 3 + COUNT(unpublish_at) + COUNT(deleted_at) FROM entries) + (SELECT COUNT(*) + COUNT(deleted_at) FROM media) AS n";
/** INDEX_WRITES_SQL for schema 3, which has no `entries.unpublish_at` yet (0002_v4.sql adds it, null on every row). */
const INDEX_WRITES_SQL_V3 = INDEX_WRITES_SQL.replace(" + COUNT(unpublish_at)", "");
/** Above this many rows the upgrade says so first: half of the 100,000 row writes a day that Workers Free allows. */
export const INDEX_WRITE_WARNING = 50_000;
/** The row writes a day Workers Free allows: above this the index build may not fit in one day, however long one waits. */
const FREE_DAILY_WRITES = 100_000;

/**
 * The INDEX_WRITES_SQL estimate for the production database, read with `cf d1 raw`; null when it has no `entries` table
 * (nothing to index) or is at schema 8 or later already (nothing to apply). An unreadable answer throws, as above.
 */
export async function schema8IndexWrites(run: Runner, d1Id: string): Promise<number | null> {
  const query = (sql: string, what: string) => queryRows(run, d1Id, sql, what);
  const tables = (await query(TABLES_SQL, "the database schema (tables)")).map((row) => String(firstValue(row)));
  if (!tables.includes("entries")) return null;
  let version = NaN;
  if (tables.includes("settings")) {
    version = Number(firstValue((await query(VERSION_SQL, "the database schema (schema_version)"))[0]));
    if (version >= 8) return null;
  }
  const sql = version < 4 ? INDEX_WRITES_SQL_V3 : INDEX_WRITES_SQL;
  const n = Number(firstValue((await query(sql, "the number of rows to index"))[0]));
  if (!Number.isFinite(n)) throw new Error("Could not read the number of rows to index: cf printed an unexpected row.");
  return n;
}

/**
 * Before the migrations of `deploy` and `upgrade`: says when applying schema 8 writes more than INDEX_WRITE_WARNING rows, so
 * a refusal by D1's daily write limit on Workers Free is expected and has a next step: running again the next day, or above
 * a whole Free day's writes, Workers Paid. Changes nothing.
 */
export async function warnIndexWrites(run: Runner, d1Id: string, log: (s: string) => void): Promise<void> {
  const n = await schema8IndexWrites(run, d1Id);
  if (n === null || n <= INDEX_WRITE_WARNING) return;
  const rows = `Schema 8 adds indexes: applying it writes about ${n.toLocaleString("en-US")} rows once`;
  log(
    n > FREE_DAILY_WRITES
      ? `${rows}, more than the 100,000 row writes a day Workers Free allows, so on Workers Free it may not fit in one day at all. ` +
          "Workers Paid has no daily limit (rows beyond the included amount are billed)."
      : `${rows} (Workers Free allows 100,000 row writes a day). If D1 refuses it today, run this command again after 00:00 UTC.`,
  );
}

const WEBHOOK_SQL = "SELECT value FROM settings WHERE key = 'webhook_url'";

/**
 * Whether the production site has a rebuild webhook set, read with `cf d1 raw` like the schema version. Call it after the
 * migrations, when the settings table exists. An unreadable answer throws, as above: it is never taken for "not set".
 */
export async function readWebhookSet(run: Runner, d1Id: string): Promise<boolean> {
  const value = firstValue((await queryRows(run, d1Id, WEBHOOK_SQL, "the webhook setting"))[0]);
  return typeof value === "string" && value !== "";
}

const SITE_SQL = "SELECT value FROM settings WHERE key = 'site_attached'";
/** Records that a static site is attached (deploy and upgrade write it before a Worker deploy with assets). */
export const SITE_ATTACHED_SQL = "INSERT INTO settings (key, value) VALUES ('site_attached', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value";
/** Forgets the record (after a Worker deploy without a site succeeded). */
export const SITE_DETACHED_SQL = "DELETE FROM settings WHERE key = 'site_attached'";

/**
 * Whether production's database records an attached static site, read with `cf d1 raw` like the schema version, so it does
 * not depend on the Worker answering or on a saved profile. Call it only for a database that has the settings table (any
 * state but "new"). An unreadable answer throws: it is never taken for "no site".
 */
export async function readSiteAttached(run: Runner, d1Id: string): Promise<boolean> {
  const value = firstValue((await queryRows(run, d1Id, SITE_SQL, "the site record"))[0]);
  return value !== undefined && value !== null && String(value) !== "";
}

/** A database made by a newer femtocms: the fix is to update this one. It is never rebuilt with an older femtocms. */
export function newerError(version: string | null): Error {
  const made = version === null ? "a newer schema version" : `schema version ${version}`;
  return new Error(
    `This database was made by a newer femtocms (${made}; this one knows ${SCHEMA_VERSION}). Update femtocms (for example npx femtocms@latest). Nothing was changed.`,
  );
}

/**
 * Throws on a "mismatch" with what happened and how to keep the content (export with the old femtocms, rebuild, import),
 * and on "newer" with the advice to update. "new", "current" and "upgradable" pass: every caller applies the migrations next.
 * `profile` names the production in the steps; it is only used for "production".
 */
export function assertSchemaCurrent(state: SchemaState, where: "local" | "production", profile = ""): void {
  if (state === "newer") throw newerError(null);
  if (state !== "mismatch") return;
  const of = where === "local" ? "The local database" : `The production database of "${profile}"`;
  const rebuild =
    where === "local"
      ? "rebuild (femtocms dev --reset deletes the local database)"
      : `rebuild (femtocms --profile ${profile} destroy, then femtocms deploy --name ${profile})`;
  throw new Error(
    `${of} was made by an older femtocms (its schema is not version ${SCHEMA_VERSION}), so this version cannot use it. Nothing was changed.\n` +
      `To keep its content: export it with the femtocms version that made it, ${rebuild}, then import the export with this version. See "Schema version" in docs/reference.md.`,
  );
}
