// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The `settings.schema_version` that the last migration sets (0001_init.sql sets 3, 0002_v4.sql sets 4, 0003_v5.sql sets 5, 0004_v6.sql sets 6, 0005_v7.sql sets 7, 0006_v8.sql sets 8, 0007_v9.sql sets 9, 0008_v10.sql sets 10, 0009_v11.sql sets 11, 0010_v12.sql sets 12, 0011_v13.sql sets 13, 0012_v14.sql sets 14, 0013_v15.sql sets 15, 0014_v16.sql sets 16, 0015_v17.sql sets 17, 0016_v18.sql sets 18, 0017_v19.sql sets 19, 0018_v20.sql sets 20). Keep them equal. */
export const SCHEMA_VERSION = 20;

/** The oldest schema the migrations bring up to date in place (0.6.x and 0.7.x made schema 3). */
const UPGRADABLE_FROM = 3;

export type SchemaState = "new" | "current" | "upgradable" | "newer" | "mismatch";

/**
 * What a database is, from its table names and its `settings.schema_version` (null when absent):
 * "new" without an `entries` table, "current" at SCHEMA_VERSION, "upgradable" from UPGRADABLE_FROM up to below SCHEMA_VERSION
 * (the pending migrations bring it up to date), "newer" at an integer above SCHEMA_VERSION (made by a newer femtocms:
 * update this one, never rebuild), and "mismatch" otherwise (made by an older femtocms, or a value that is not a version number).
 */
export function schemaState(probe: { tables: string[]; version: string | null }): SchemaState {
  if (!probe.tables.includes("entries")) return "new";
  const version = probe.version;
  if (version === String(SCHEMA_VERSION)) return "current";
  if (version !== null && /^[1-9][0-9]*$/.test(version) && Number(version) >= UPGRADABLE_FROM && Number(version) < SCHEMA_VERSION) {
    return "upgradable";
  }
  if (version !== null && /^[1-9][0-9]*$/.test(version) && Number(version) > SCHEMA_VERSION) return "newer";
  return "mismatch";
}
