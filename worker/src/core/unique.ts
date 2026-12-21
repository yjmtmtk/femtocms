import { FemtoError, type Issue } from "./errors";
import type { Collection, FieldDef, FieldType, Status } from "./types";

/** Field types that may carry `unique: true` (top-level fields only). */
export const UNIQUE_TYPES: readonly FieldType[] = ["text", "number"];

export const UNIQUE_MESSAGE = "already used by another entry";
export const UNIQUE_EXPECTED = "a value no other entry has";

interface UniqueValue { name: string; value: string | number }

/** The values `data` holds for the collection's unique fields. Empty strings, null and missing values are not checked. */
export function uniqueValues(fields: FieldDef[], data: Record<string, unknown>): UniqueValue[] {
  const out: UniqueValue[] = [];
  for (const f of fields) {
    if (f.unique !== true || !Object.hasOwn(data, f.name)) continue;
    const v = data[f.name];
    if ((typeof v === "string" && v !== "") || (typeof v === "number" && Number.isFinite(v))) out.push({ name: f.name, value: v });
  }
  return out;
}

// f.name matches FIELD_NAME_RE (letters, digits, underscore), so it is safe inside a JSON path literal.
const extract = (alias: string, name: string) => `json_extract(${alias}.data, '$.${name}')`;

/**
 * A condition for the writing statement: no other entry of the collection (trash included) holds one of these values.
 * Put it in the INSERT / UPDATE (and the revision INSERT) so two concurrent writes cannot both pass the earlier check.
 * Null when there is nothing to guard.
 */
export function uniqueGuard(c: Collection, data: Record<string, unknown>, selfId: string): { sql: string; binds: unknown[] } | null {
  const values = uniqueValues(c.fields, data);
  if (values.length === 0) return null;
  // collection_id sits inside every OR branch: only then can SQLite answer each branch from its field's index (MULTI-INDEX OR).
  return {
    sql: `NOT EXISTS (SELECT 1 FROM entries o WHERE o.id != ? AND (${values.map((u) => `(o.collection_id = ? AND ${extract("o", u.name)} = ?)`).join(" OR ")}))`,
    binds: [selfId, ...values.flatMap((u) => [c.id, u.value])],
  };
}

/** The per-field check query. Its `json_extract` must read exactly like the index expression, or SQLite will not use the index. */
export const uniqueLookupSql = (field: string): string =>
  `SELECT e.id AS id, e.slug AS slug, e.deleted_at AS deleted_at, e.status AS status, e.created_by AS created_by FROM entries e WHERE e.collection_id = ? AND e.id != ? AND ${extract("e", field)} = ? LIMIT 1`;

/** One check query per unique field `data` holds a value for (none when there is nothing to check), for the caller's batch. */
export function uniqueStatements(db: D1Database, c: Collection, data: Record<string, unknown>, selfId: string | null): D1PreparedStatement[] {
  return uniqueValues(c.fields, data).map((u) => db.prepare(uniqueLookupSql(u.name)).bind(c.id, selfId ?? "", u.value));
}

/** What a holder of a unique value is checked by: the readability of `holderReadable`. */
export type HolderReadable = (holder: { status: Status; createdBy: string | null }) => boolean;

/**
 * The `validation_failed` error for unique values another entry of the collection (trash included, as with slugs) already
 * holds, or null when none is held. `results` are those of `uniqueStatements(…, c, data, …)`, in order. Only a holder
 * `readable` says the caller may read is named (its id, slug and trash state); the others are not: with no holder named
 * (a submitter reads none) the hint says only that the value is taken.
 */
export function uniqueIssues(c: Collection, data: Record<string, unknown>, results: D1Result[], readable: HolderReadable): FemtoError | null {
  const issues: Issue[] = [];
  const holders: string[] = [];
  uniqueValues(c.fields, data).forEach((u, i) => {
    const holder = results[i]!.results[0] as
      { id: string; slug: string | null; deleted_at: string | null; status: Status; created_by: string | null } | undefined;
    if (!holder) return;
    issues.push({ path: `data.${u.name}`, message: UNIQUE_MESSAGE, expected: UNIQUE_EXPECTED, received: u.value });
    if (!readable({ status: holder.status, createdBy: holder.created_by })) return;
    const name = holder.slug ? `${holder.id} (slug "${holder.slug}")` : holder.id;
    holders.push(`${u.name} is used by ${name}${holder.deleted_at ? ", which is in the trash" : ""}`);
  });
  if (issues.length === 0) return null;
  if (holders.length === 0) return new FemtoError("validation_failed", "Invalid input", { issues, hint: "Use another value." });
  const inTrash = holders.some((h) => h.endsWith("in the trash"));
  return new FemtoError("validation_failed", "Invalid input", {
    issues,
    hint: `${holders.join("; ")}. Use another value${inTrash ? ", or restore that entry (trash restore <id>, or restore_from_trash over MCP) and change it. Emptying the trash also frees it, but only a manager or admin can, and it deletes everything in the trash" : ""}.`,
  });
}

/** A unique value another entry took between the check and the guarded INSERT. */
export const uniqueTakenWhileSaving = (): FemtoError =>
  new FemtoError("conflict", "Another entry took a unique value while this one was being saved", {
    hint: "Read the entries again and retry with a value no other entry has.",
  });
