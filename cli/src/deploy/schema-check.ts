import { SCHEMA_VERSION, schemaState, type SchemaState } from "../../../worker/src/core/schema";
import { cfFailure } from "./cloudflare";
import { outputTail, type RunOptions, type Runner } from "./tools";

export { SCHEMA_VERSION, schemaState, type SchemaState };

// Spec §4.9. D1 remembers applied migrations by file name, so a database from an older femtocms would never get the new
// schema and the new Worker would run on the old tables. `dev`, `deploy` and `upgrade` read the schema version first.

/** Where the database lives: a local one (the `--local --persist-to <state>` flags) or a remote one on the chosen account. */
export type SchemaWhere = { local: string[] } | "remote";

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
  if (isRecord(result) && result.success === false) return "failed";
  if (isRecord(result) && Array.isArray(result.result)) result = result.result; // the API's own envelope
  if (Array.isArray(result)) result = result[0]; // the first statement
  if (isRecord(result) && result.success === false) return "failed";
  if (!isRecord(result)) return undefined;
  const results = result.results;
  if (Array.isArray(results)) return results; // rows as objects
  if (isRecord(results) && Array.isArray(results.rows)) return results.rows;
  return undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The first value of a row, whether cf gave the row as an array or as an object. */
const firstValue = (row: unknown): unknown => (Array.isArray(row) ? row[0] : isRecord(row) ? Object.values(row)[0] : undefined);

/**
 * Runs one read-only statement with `cf d1 raw` and returns its rows; `what` names it in errors ("the database schema (tables)"). Throws with cf's output when cf fails or prints
 * something that is not a query result, so an unreadable answer is never taken for "no rows".
 */
export async function queryRows(run: Runner, d1Id: string, scope: string[], sql: string, what: string, opts?: RunOptions): Promise<unknown[]> {
  const r = await run(["d1", "raw", d1Id, ...scope, "--sql", sql], opts);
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
 * Reads the table names of the database, then `settings.schema_version` if the `settings` table exists, with read-only
 * `cf d1 raw` queries. When cf fails or prints something that is not a query result, it throws with cf's output: an
 * unreadable database is never taken for a new one.
 */
export async function readSchemaState(run: Runner, d1Id: string, where: SchemaWhere, opts?: RunOptions): Promise<SchemaState> {
  const scope = where === "remote" ? [] : where.local;
  const query = (sql: string, what: string) => queryRows(run, d1Id, scope, sql, `the database schema (${what})`, opts);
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

/** A database made by a newer femtocms: the fix is to update this one. It is never rebuilt with an older femtocms. */
export function newerError(version: string | null): Error {
  const made = version === null ? "a newer schema version" : `schema version ${version}`;
  return new Error(
    `This database was made by a newer femtocms (${made}; this one knows ${SCHEMA_VERSION}). Update femtocms (for example npx femtocms@latest). Nothing was changed.`,
  );
}

/**
 * Throws on a "mismatch" with what happened and how to keep the content (export with the old femtocms, rebuild, import),
 * and on "newer" with the advice to update. "new" and "current" pass: every caller applies the migration next.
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
