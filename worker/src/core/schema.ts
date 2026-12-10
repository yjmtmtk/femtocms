// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The `settings.schema_version` that migrations/0001_init.sql writes. Bump both together. */
export const SCHEMA_VERSION = 1;

export type SchemaState = "new" | "current" | "mismatch";

/**
 * What a database is, from its table names and its `settings.schema_version` (null when absent):
 * "new" without an `entries` table, "current" at SCHEMA_VERSION, and "mismatch" otherwise (a 0.3.x site or another version).
 */
export function schemaState(probe: { tables: string[]; version: string | null }): SchemaState {
  if (!probe.tables.includes("entries")) return "new";
  return probe.version === String(SCHEMA_VERSION) ? "current" : "mismatch";
}
