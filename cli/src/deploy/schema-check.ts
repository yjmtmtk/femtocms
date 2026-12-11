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
function newerError(version: string | null): Error {
  const made = version === null ? "a newer schema version" : `schema version ${version}`;
  return new Error(
    `This database was made by a newer femtocms (${made}; this one knows ${SCHEMA_VERSION}). Update femtocms (for example npx femtocms@latest). Nothing was changed.`,
  );
}

// --- the rebuild procedure -------------------------------------------------------------------------

export interface SchemaNames {
  /**
   * The production profile, which is also the `--name` of its deploy. For the local procedure: the production this
   * local site deploys to, or "" when there is none.
   */
  profile: string;
  /** The project folder with `.femtocms/`; undefined for a site that has no local folder. */
  folder?: string;
}

// A 0.3.x export has no users or keys, and 0.3 keys do not have the current format.
const kept = (printedBy: string) =>
  `  Content (collections, entries and media) is kept. Users and keys are not carried over from a 0.3 site: the owner gets a new key ` +
  `(${printedBy} prints it; set up MCP again with it), and teammates need new keys (femtocms users add, then femtocms keys create --invite).`;

/**
 * The local-first rebuild steps of spec §4.9, with the real names filled in. Exports go under `.femtocms/`, which
 * git-ignores itself and survives `dev --reset`: an export holds drafts, user names and key hashes.
 */
export function rebuildProcedure(where: "local" | "production", names: SchemaNames): string {
  const { profile, folder } = names;
  const localBackup = `${folder ?? "."}/.femtocms/local-export`;
  const localExport = `       femtocms --local export --out ${localBackup}`;
  if (where === "local") {
    return [
      "To rebuild the local site with the new schema:",
      ...(folder ? [`  Run these in ${folder}.`] : []),
      ...(profile
        ? [
          `  If production "${profile}" was also made by the older femtocms, skip these steps and follow only the production procedure, ` +
            `which rebuilds both: femtocms --profile ${profile} upgrade prints it (and changes nothing while production is outdated).`,
        ]
        : []),
      kept("femtocms dev"),
      "  1. To keep the local content, with the OLD femtocms installed and its femtocms dev running (in another terminal):",
      localExport,
      "  2. Stop femtocms dev, then recreate the local database with the new schema (the port is kept):",
      "       femtocms dev --reset",
      "  3. With the new femtocms dev from step 2 running (in another terminal), bring the content back:",
      `       femtocms --local import ${localBackup}`,
    ].join("\n");
  }
  // Without a local folder the steps run in a new empty folder, outside any project and any git repository.
  const backup = folder ? `${folder}/.femtocms/${profile}-export` : `./${profile}-export`;
  return [
    "To rebuild the site with the new schema, run these steps in order:",
    kept("femtocms deploy in step 5"),
    ...(folder
      ? [
        "  Step 3 deletes the local database, so content that exists only in the local site is lost. To keep it, export it first,",
        "  with the OLD femtocms installed and its femtocms dev running (it cannot be merged automatically; it is a copy to work from):",
        localExport,
      ]
      : ["  Run steps 1-5 in a new empty folder outside any femtocms project, so every path below is relative to it."]),
    "  1. While the old site is still running:",
    `       femtocms --profile ${profile} export --out ${backup}`,
    "  2. Remove the production site:",
    `       femtocms --profile ${profile} destroy`,
    folder
      ? `  3. In ${folder}, recreate the local database with the new schema (it keeps the port and clears the transfer mark):`
      : "  3. Create the local site with the new schema (the folder is new, so there is nothing to reset):",
    folder ? "       femtocms dev --reset" : "       femtocms dev",
    "  4. With femtocms dev from step 3 running (in another terminal), load the exported site into the local site:",
    `       femtocms --local import ${backup}`,
    "  5. Create production again and move the local content there:",
    `       femtocms deploy --name ${profile}`,
  ].join("\n");
}

/**
 * Throws on a "mismatch" with what happened and the rebuild steps, and on "newer" with the advice to update (no rebuild steps).
 * "new", "current" and "migratable" pass: every caller applies the migrations next.
 */
export function assertSchemaCurrent(state: SchemaState, where: "local" | "production", names: SchemaNames): void {
  if (state === "newer") throw newerError(null);
  if (state !== "mismatch") return;
  const of = where === "local" ? "The local database" : `The production database of "${names.profile}"`;
  const what = `${of} was made by an older femtocms and cannot be used with this version (it is not at schema version ${SCHEMA_VERSION} and cannot be migrated).`;
  throw new Error(`${what} Nothing was changed.\n${rebuildProcedure(where, names)}`);
}
