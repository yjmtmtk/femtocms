// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The `settings.schema_version` after the last migration in migrations/. Each migration that changes the schema sets it; bump both together. */
export const SCHEMA_VERSION = 2;

export type SchemaState = "new" | "current" | "migratable" | "newer" | "mismatch";

/**
 * What a database is, from its table names and its `settings.schema_version` (null when absent):
 * "new" without an `entries` table, "current" at SCHEMA_VERSION, "migratable" at an older version this femtocms knows
 * (1 to SCHEMA_VERSION - 1; the migrations bring it up to date in place), "newer" at an integer above SCHEMA_VERSION (made by a newer
 * femtocms: update this one, never rebuild), and "mismatch" otherwise (a 0.3.x site or a value that is not a version number).
 */
export function schemaState(probe: { tables: string[]; version: string | null }): SchemaState {
  if (!probe.tables.includes("entries")) return "new";
  const version = probe.version;
  if (version === String(SCHEMA_VERSION)) return "current";
  if (version !== null && /^[1-9][0-9]*$/.test(version) && Number(version) < SCHEMA_VERSION) return "migratable";
  if (version !== null && /^[1-9][0-9]*$/.test(version) && Number(version) > SCHEMA_VERSION) return "newer";
  return "mismatch";
}
