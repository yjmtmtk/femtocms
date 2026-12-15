// Pure: no D1, Env or Ctx imports. The Worker (unique.ts) and the CLI both use it.

const PREFIX = "entries_unique_";

/**
 * The index for one unique field. SQLite compares index names case-insensitively, so every uppercase letter is written
 * `_x` and every `_` is written `__`: names that differ in case or underscores never collide.
 */
export function uniqueIndexName(field: string): string {
  return PREFIX + field.replace(/_/g, "__").replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Rows `{ k: "f", v: <fields JSON> }` for every collection (live or trashed: a trashed one still holds entries and comes
 * back on restore) and `{ k: "i", v: <name> }` for every existing unique index.
 */
export const UNIQUE_INDEX_STATE_SQL =
  "SELECT 'f' AS k, fields AS v FROM collections UNION ALL " +
  "SELECT 'i', name FROM sqlite_master WHERE type = 'index' AND substr(name, 1, 15) = 'entries_unique_'";

/** The statements that make the indexes match the unique fields: creates sorted by name, then drops sorted by name. */
export function uniqueIndexDdl(rows: { k: string; v: string }[]): string[] {
  const wanted = new Map<string, string>(); // index name -> field
  const existing = new Set<string>();
  for (const r of rows) {
    if (r.k === "i") existing.add(r.v);
    else if (r.k === "f") {
      for (const f of JSON.parse(r.v) as { name: string; unique?: boolean }[]) {
        if (f.unique === true) wanted.set(uniqueIndexName(f.name), f.name); // names match FIELD_NAME_RE: safe in DDL
      }
    }
  }
  const creates = [...wanted.keys()].filter((n) => !existing.has(n)).sort()
    .map((n) => `CREATE INDEX IF NOT EXISTS ${n} ON entries(collection_id, json_extract(data, '$.${wanted.get(n)}'))`);
  const drops = [...existing].filter((n) => !wanted.has(n)).sort().map((n) => `DROP INDEX IF EXISTS ${n}`);
  return [...creates, ...drops];
}

/** Reads the state, applies what is missing or surplus. Returns the DDL it applied; `apply` is not called when there is none. */
export async function syncUniqueIndexesVia(
  read: (sql: string) => Promise<{ k: string; v: string }[]>,
  apply: (ddl: string[]) => Promise<void>,
): Promise<string[]> {
  const ddl = uniqueIndexDdl(await read(UNIQUE_INDEX_STATE_SQL));
  if (ddl.length > 0) await apply(ddl);
  return ddl;
}
