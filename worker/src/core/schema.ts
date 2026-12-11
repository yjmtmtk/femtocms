// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The `settings.schema_version` that migrations/0001_init.sql sets. Keep the two equal. */
export const SCHEMA_VERSION = 3;

export type SchemaState = "new" | "current" | "newer" | "mismatch";

/**
 * What a database is, from its table names and its `settings.schema_version` (null when absent):
 * "new" without an `entries` table, "current" at SCHEMA_VERSION, "newer" at an integer above SCHEMA_VERSION (made by a newer
 * femtocms: update this one, never rebuild), and "mismatch" otherwise (made by an older femtocms, or a value that is not a version number).
 */
export function schemaState(probe: { tables: string[]; version: string | null }): SchemaState {
  if (!probe.tables.includes("entries")) return "new";
  const version = probe.version;
  if (version === String(SCHEMA_VERSION)) return "current";
  if (version !== null && /^[1-9][0-9]*$/.test(version) && Number(version) > SCHEMA_VERSION) return "newer";
  return "mismatch";
}
