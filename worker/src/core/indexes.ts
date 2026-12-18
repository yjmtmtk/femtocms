// Pure: no D1, Env or Ctx imports. The Worker (sync-indexes.ts) and the CLI both use it.

import { FemtoError } from "./errors";
import { FIELD_NAME_RE } from "./ids";
import { indexableField, indexOrder } from "./query";
import type { FieldDef } from "./types";

const UNIQUE_PREFIX = "entries_unique_";
const INDEX_PREFIX = "entries_index_";
const BALANCE_PREFIX = "entries_balance_";

/**
 * SQLite compares index names case-insensitively, so every uppercase letter is written `_x` and every `_` is written
 * `__`: names that differ in case or underscores never collide.
 */
const enc = (name: string): string => name.replace(/_/g, "__").replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** The index for one unique field. */
export function uniqueIndexName(field: string): string {
  return UNIQUE_PREFIX + enc(field);
}

/**
 * The index for one field and an order: the field, then each order key with its direction (`_1` descending, `_0`
 * ascending). After a single `_` a digit only ever starts a key, so names are unambiguous.
 */
export function fieldIndexName(field: string, keys: { name: string; desc: boolean }[]): string {
  return INDEX_PREFIX + enc(field) + keys.map((k) => `${k.desc ? "_1" : "_0"}${enc(k.name)}`).join("");
}

/** The covering index of a balance: its field, then `_0` and the group field when there is one. */
export function balanceIndexName(field: string, by: string | null): string {
  return BALANCE_PREFIX + enc(field) + (by ? `_0${enc(by)}` : "");
}

/**
 * Rows `{ k: "f", v: <fields JSON> }` for every collection (live or trashed: a trashed one still holds entries and comes
 * back on restore) and `{ k: "i", v: <name> }` for every existing unique, field or balance index.
 */
export const INDEX_STATE_SQL =
  "SELECT 'f' AS k, fields AS v FROM collections UNION ALL " +
  "SELECT 'i', name FROM sqlite_master WHERE type = 'index' AND (substr(name, 1, 15) = 'entries_unique_' OR substr(name, 1, 14) = 'entries_index_' OR substr(name, 1, 16) = 'entries_balance_')";

/**
 * The statements that make the indexes match the definitions: creates sorted by name, then drops sorted by name. A field
 * index serves the unique check of the same field name (it starts with `collection_id, field`), so it replaces the unique one.
 * A balance index holds every column its sums read (group, trash state, amount), so the check and the read never touch rows.
 */
export function indexDdl(rows: { k: string; v: string }[]): string[] {
  const unique = new Map<string, string>(); // index name -> field
  const fieldIndexes = new Map<string, string>(); // index name -> DDL
  const balanceIndexes = new Map<string, string>(); // index name -> DDL
  const covered = new Set<string>(); // field names with a field index
  const existing = new Set<string>();
  for (const r of rows) {
    if (r.k === "i") existing.add(r.v);
    else if (r.k === "f") {
      // Stored definitions were validated on write, but they reach DDL (and, via deploy, production): a name that is not a
      // field name is never used, nor can a sort key name it.
      const fields = (JSON.parse(r.v) as FieldDef[]).filter((f) => typeof f.name === "string" && FIELD_NAME_RE.test(f.name));
      for (const f of fields) {
        if (f.unique === true) unique.set(uniqueIndexName(f.name), f.name);
        if (f.balance && typeof f.balance === "object") {
          const by = f.balance.by ?? null;
          if (by === null || (typeof by === "string" && FIELD_NAME_RE.test(by))) {
            const g = by === null ? "" : `json_extract(data, '$.${by}'), `;
            const x = `json_extract(data, '$.${f.name}')`;
            balanceIndexes.set(balanceIndexName(f.name, by), `ON entries(collection_id, ${g}deleted_at, ${x}) WHERE ${x} IS NOT NULL`);
          }
        }
        // An index on a field no list filters with = (a multiple reference, allowed before 0.24.0) is dropped.
        if (!f.index || !indexableField(f)) continue;
        try {
          const { keys, sql } = indexOrder(fields, f.index === true ? true : f.index.sort);
          if (keys.length === 0) continue;
          const x = `json_extract(data, '$.${f.name}')`;
          fieldIndexes.set(fieldIndexName(f.name, keys), `ON entries(collection_id, ${x}, ${sql}) WHERE ${x} IS NOT NULL`);
          covered.add(f.name);
        } catch (err) {
          // A definition is validated on write; a sort that cannot be shaped any more (its key is gone) gets no index. Anything else is a bug.
          if (!(err instanceof FemtoError)) throw err;
        }
      }
    }
  }
  const wanted = new Map<string, string>(); // index name -> DDL
  for (const [n, f] of unique) if (!covered.has(f)) wanted.set(n, `ON entries(collection_id, json_extract(data, '$.${f}'))`);
  for (const [n, d] of fieldIndexes) wanted.set(n, d);
  for (const [n, d] of balanceIndexes) wanted.set(n, d);
  const creates = [...wanted.keys()].filter((n) => !existing.has(n)).sort().map((n) => `CREATE INDEX IF NOT EXISTS ${n} ${wanted.get(n)}`);
  const drops = [...existing].filter((n) => !wanted.has(n)).sort().map((n) => `DROP INDEX IF EXISTS ${n}`);
  return [...creates, ...drops];
}

/** Reads the state, applies what is missing or surplus. Returns the DDL it applied; `apply` is not called when there is none. */
export async function syncIndexesVia(
  read: (sql: string) => Promise<{ k: string; v: string }[]>,
  apply: (ddl: string[]) => Promise<void>,
): Promise<string[]> {
  const ddl = indexDdl(await read(INDEX_STATE_SQL));
  if (ddl.length > 0) await apply(ddl);
  return ddl;
}
