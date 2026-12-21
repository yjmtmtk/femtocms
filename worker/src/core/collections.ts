import { logRows } from "./activity";
import {
  breaksAny, isBalanceFailure, ledgerBreaks, ledgerBreaksError, ledgerOf, linesAssertion, wholeLedgerAssertion, type Ledger,
} from "./balance";
import { hrefNameIssues, parseCollectionInput, withoutRenamedFrom } from "./collection-def";
import { requireAdmin } from "./access";
import type { CollectionMemo, Ctx } from "./context";
import { d1ErrorText } from "./d1";
import { collectionNotFound, FemtoError, type Issue } from "./errors";
import { hrefProblem } from "./href";
import { FIELD_NAME_RE, newId } from "./ids";
import { capsOf } from "./plan";
import { sameJson } from "./revisions";
import { changedRuleFields, newlyUniqueFields, ruleWarnings, uniqueWarnings } from "./rule-check";
import { collectionsSql, foundBy, readRoleIn } from "./role-table";
import type { Collection, FieldDef } from "./types";
import { indexFailureWarnings, indexingWarnings, syncIndexes } from "./sync-indexes";

export interface CollectionRow {
  id: string; name: string; label: string | null; description: string | null;
  kind: "list" | "single"; public: number; restricted: number; href: string | null; fields: string;
  created_at: string; updated_at: string; deleted_at: string | null;
}

export function toCollection(r: CollectionRow): Collection {
  const c: Collection = {
    id: r.id, name: r.name, label: r.label, description: r.description, kind: r.kind,
    public: r.public === 1, restricted: r.restricted === 1, href: r.href, fields: JSON.parse(r.fields) as FieldDef[],
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
  readFields.set(c, r.fields);
  return c;
}

// --- the definition guard of entry writes ---------------------------------------------------------------------
// An entry write builds its checks (validation, unique values, the ledger's groups and bounds) from the collection it
// read at the start of the request. A collection update that lands before the write's batch would go unseen, so every
// entry write batch carries one statement that fails unless the collection still has the kind and fields text the write
// read. Only updateCollection writes those columns, so entry writes, trash and public_seq never trip each other's guard
// (collections.updated_at would not do: an update that changes nothing moves it too).

/** The stored fields text each collection was read with (toCollection), compared as stored. */
const readFields = new WeakMap<Collection, string>();

/** In the error text of a failed definition guard (a bad JSON path), and in no other failure of a write batch. */
const DEFINITION_MARKER = "definition_changed";

/** The guard of a write batch on collection `id`: fails it unless its kind and fields text are still `kind` and `fields`. */
export function definitionGuard(db: D1Database, id: string, kind: string, fields: string): D1PreparedStatement {
  return db.prepare("SELECT json_extract('{}', CASE WHEN EXISTS (SELECT 1 FROM collections WHERE id = ? AND kind = ? AND fields = ?) " +
    `THEN '$' ELSE '$${DEFINITION_MARKER}' END)`).bind(id, kind, fields);
}

/** The guard on `c` as it was read (see definitionGuard). */
export const definitionGuardOf = (db: D1Database, c: Collection): D1PreparedStatement =>
  definitionGuard(db, c.id, c.kind, readFields.get(c) ?? JSON.stringify(c.fields));

/** Whether `e` is the failure of a definition guard: the write was checked against a definition no longer stored. */
export function isDefinitionChanged(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return d1ErrorText(e).includes(DEFINITION_MARKER);
}

/** In the error text of a failed private-files guard (a bad JSON path). */
const PRIVATE_FILES_MARKER = "owns_private_files";

/** The guard of a switch to public: fails the batch while any media row (live or in the trash) belongs to collection `name`. */
export function privateFilesGuard(db: D1Database, name: string): D1PreparedStatement {
  return db.prepare("SELECT json_extract('{}', CASE WHEN EXISTS (SELECT 1 FROM media WHERE collection = ?) " +
    `THEN '$${PRIVATE_FILES_MARKER}' ELSE '$' END)`).bind(name);
}

/** Whether `e` is the failure of a private-files guard: a private file landed after the count. */
export function isPrivateFilesGuard(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return d1ErrorText(e).includes(PRIVATE_FILES_MARKER);
}

/** The `409` of a switch to public while the collection owns private files (counted now). */
async function privateFilesRefusal(db: D1Database, name: string): Promise<FemtoError> {
  const { n } = (await db.prepare("SELECT COUNT(*) AS n FROM media WHERE collection = ?").bind(name).first<{ n: number }>())!;
  return new FemtoError("conflict", `Collection "${name}" owns ${n} private file${n === 1 ? "" : "s"}, so it cannot be made public`, {
    hint: "Make each public (femtocms media update <id> --public), or copy it into another collection (femtocms media copy <id> --private <collection>) " +
      "and delete it; files in the trash count too. femtocms media list shows each file's collection.",
  });
}

export const collectionChangedWhileSaving = (name: string): FemtoError =>
  new FemtoError("conflict", "The collection changed while this was being saved", {
    hint: `Read collection "${name}" again (its fields changed meanwhile) and retry.`,
  });

/** The live collection named `name` (no row when it is missing or trashed), for a caller's batch. Read it with collectionFrom. */
export function collectionStatement(db: D1Database, name: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM collections WHERE name = ? AND deleted_at IS NULL").bind(name);
}

/** The collection a `collectionStatement` found, or null. */
export function collectionFrom(result: D1Result): Collection | null {
  const row = result.results[0] as CollectionRow | undefined;
  return row ? toCollection(row) : null;
}

/** Internal: no role check (callers do their own). Trashed collections are hidden unless includeTrashed. Always reads D1 (never the memo). */
export async function getCollectionRow(
  ctx: Ctx, name: string, opts?: { includeTrashed?: boolean },
): Promise<Collection> {
  const stmt = opts?.includeTrashed
    ? ctx.db.prepare("SELECT * FROM collections WHERE name = ?").bind(name)
    : collectionStatement(ctx.db, name);
  const row = await stmt.first<CollectionRow>();
  const c = foundBy(ctx, name, row ? toCollection(row) : null);
  if (!c) throw collectionNotFound(name);
  return c;
}

// --- the per-request memo (Ctx.memo) ------------------------------------------------------------------
// Only getCollection and listCollections read it. Only reads of D1 store into it (listCollections, getCollection's own
// read, and an entry operation's Target read), each with the mark it took before going to D1; a collection passed in
// as `pre` is used, never stored. Every collection write calls forgetCollections once its statements ran (succeeded or
// not), so a read after a write in the same request reads D1 again. A read that was already on its way when the memo
// was cleared (calls of one MCP batch run at the same time) may hold the old definition: it uses it but does not store it.

const memoOf = (ctx: Ctx): CollectionMemo => (ctx.memo ??= { all: null, byName: new Map() });

/**
 * What a read of D1 found for `name` (null: no live collection), for later reads of this request. `since`: the memo's
 * `byName` when that read started (see memoMark); when a write cleared the memo meanwhile, nothing is stored.
 */
export function rememberCollection(ctx: Ctx, name: string, c: Collection | null, since: CollectionMemo["byName"]): void {
  if (since === memoOf(ctx).byName) since.set(name, c);
}

/** Taken before a read whose result goes to rememberCollection. */
export const memoMark = (ctx: Ctx): CollectionMemo["byName"] => memoOf(ctx).byName;

/** Clears the memo: called by every write that changes collections, before it returns or throws. */
export function forgetCollections(ctx: Ctx): void {
  const memo = memoOf(ctx);
  memo.all = null;
  memo.byName = new Map();
}

// Reads: any role may read public collections; every key may read all. Non-public ones look absent to `public`, and to
// a user where the table gives no role (readRoleIn). A user's list is the collections where its table gives reader or above
// (collectionsSql); a submitter's is the public one.
export async function listCollections(ctx: Ctx): Promise<Collection[]> {
  const memo = memoOf(ctx);
  if (memo.all) return memo.all;
  const since = memo.byName;
  const visitor = ctx.role === "public" || ctx.role === "submitter";
  const where = visitor ? { sql: "public = 1", binds: [] } : collectionsSql(ctx, "reader", "name");
  const sql = "SELECT * FROM collections WHERE deleted_at IS NULL" + (where.sql === "1" ? "" : ` AND ${where.sql}`) + " ORDER BY name";
  const { results } = await ctx.db.prepare(sql).bind(...where.binds).all<CollectionRow>();
  const all = results.map(toCollection);
  if (since === memo.byName) {
    memo.all = all;
    for (const c of all) memo.byName.set(c.name, c);
  }
  return all;
}

/**
 * `pre`: the collection the caller already read (null when it found none), so nothing is read again; it is not stored
 * (its read did that). Without it, the memo, else one read.
 */
export async function getCollection(ctx: Ctx, name: string, pre?: Collection | null): Promise<Collection> {
  const c = pre !== undefined ? pre : await memoizedCollection(ctx, name);
  if (!c || (readRoleIn(ctx, name) === "public" && !c.public)) throw collectionNotFound(name);
  return c;
}

/** The live collection `name` (null: none), from the memo, else one read that the memo keeps. No visibility check. */
async function memoizedCollection(ctx: Ctx, name: string): Promise<Collection | null> {
  const since = memoMark(ctx);
  if (since.has(name)) return since.get(name)!;
  const row = await collectionStatement(ctx.db, name).first<CollectionRow>();
  const c = row ? toCollection(row) : null;
  rememberCollection(ctx, name, c, since);
  return c;
}

/**
 * Before a write's role check, where the collection is not read yet: a name hidden from the caller (CallerUser.hidden) is
 * read into the memo, so the check knows whether it reads as unknown (readsAsUnknown) or is public. One read at most, for
 * hidden names only.
 */
export async function settleHidden(ctx: Ctx, name: string): Promise<void> {
  if (ctx.user?.hidden.includes(name)) await memoizedCollection(ctx, name);
}

/**
 * What the page title, og:title and the built-in markup read is the top-level field named "title": say so when there is
 * none. A private collection is on no page, so it is not told.
 */
export function titleWarnings(c: { name: string; public: boolean; fields: FieldDef[] }): string[] {
  const { name, fields } = c;
  if (!c.public || fields.some((f) => f.name === "title")) return [];
  return [
    `Collection "${name}" has no field named "title": the page title (data-document-title), og:title, the built-in markup's heading, feed item titles and the names in the trash, revisions and activity log use "title" (without it, the slug or the id). ` +
    `To use them, rename the headline field in collections update: { "name": "title", "renamedFrom": "<its name>", … }.`,
  ];
}

export async function createCollection(ctx: Ctx, input: unknown): Promise<Collection & { warnings?: string[] }> {
  requireAdmin(ctx);
  const def = parseCollectionInput(input, "create");
  const existing = await ctx.db
    .prepare("SELECT deleted_at FROM collections WHERE name = ?").bind(def.name).first<{ deleted_at: string | null }>();
  if (existing) {
    throw new FemtoError("conflict", `Collection "${def.name}" already exists`, {
      hint: existing.deleted_at
        ? "It is in the trash. Bring it back with trash restore <id> (restore_from_trash over MCP), or use a different name. Emptying the trash also frees the name, but it deletes everything in the trash (a manager or admin)."
        : "Use a different name, or change the existing collection with collections update <name> (update_collection over MCP).",
    });
  }
  const now = ctx.now().toISOString();
  const id = newId("c");
  try {
    await ctx.db.batch([
      ctx.db
        .prepare(
          "INSERT INTO collections (id, name, label, description, kind, public, restricted, href, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id, def.name, def.label ?? null, def.description ?? null, def.kind ?? "list",
          def.public === false ? 0 : 1, def.restricted === true ? 1 : 0, def.href ?? null, JSON.stringify(def.fields), now, now),
      ...logRows(ctx, [{ action: "collection.create", targetType: "collection", targetId: id, collection: def.name, label: def.name }]),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  const { rowsWritten, failed } = await syncIndexes(ctx.db);
  const created = await getCollectionRow(ctx, def.name);
  const warnings = [...titleWarnings(created), ...indexingWarnings(rowsWritten), ...indexFailureWarnings(failed)];
  return warnings.length > 0 ? { ...created, warnings } : created;
}

export function referencedCollections(fields: FieldDef[]): Array<{ path: string; collection: string }> {
  const out: Array<{ path: string; collection: string }> = [];
  const walk = (fs: FieldDef[], base: string) =>
    fs.forEach((f, i) => {
      if (f.type === "reference" && f.collection) out.push({ path: `${base}[${i}].collection`, collection: f.collection });
      if (f.fields) walk(f.fields, `${base}[${i}].fields`);
    });
  walk(fields, "fields");
  return out;
}

interface Rename { from: string; to: string }

/**
 * The renames `fields` (an update's new field list) asks for. One applies when `current` has the old name and not the new
 * one; it is skipped when the old name is gone and the new one exists (done by an earlier run of the same definition).
 * Anything else is `validation_failed`. The renames that apply touch distinct keys, so their order does not matter.
 */
function plannedRenames(current: FieldDef[], fields: FieldDef[]): Rename[] {
  const have = new Set(current.map((f) => f.name));
  const kept = new Set(fields.map((f) => f.name));
  const firstFrom = new Map<string, number>(); // old name -> the first field renamed from it
  const issues: Issue[] = [];
  const out: Rename[] = [];
  fields.forEach((f, i) => {
    const from = f.renamedFrom;
    if (from === undefined) return;
    const path = `fields[${i}].renamedFrom`;
    const first = firstFrom.get(from);
    if (first !== undefined) {
      issues.push({ path, message: `fields[${first}] is already renamed from "${from}"`, received: from });
      return;
    }
    firstFrom.set(from, i);
    if (!have.has(from)) {
      if (!have.has(f.name)) {
        issues.push({ path, message: `There is no field "${from}" to rename`, received: from, expected: `the current name of a field: ${[...have].join(", ")}` });
      }
    } else if (have.has(f.name)) {
      issues.push({ path, message: `"${f.name}" is already a field, so "${from}" cannot be renamed to it`, received: from });
    } else if (kept.has(from)) {
      issues.push({ path, message: `"${from}" is still in the new field list, so it cannot also be renamed to "${f.name}"`, received: from });
    } else {
      out.push({ from, to: f.name });
    }
  });
  if (issues.length) {
    throw new FemtoError("validation_failed", "Invalid collection definition", {
      issues,
      hint: "renamedFrom names a field's current name; the rename applies when that field exists and the new name does not. " +
        "To swap or chain names, rename in separate updates through a name nobody uses.",
    });
  }
  return out;
}

/** A field name that is safe inside a JSON path literal in SQL: it matches FIELD_NAME_RE (letters, digits, underscore). */
export function safeName(name: string): string {
  if (!FIELD_NAME_RE.test(name)) throw new Error(`Unsafe field name in a database path: ${JSON.stringify(name)}`);
  return name;
}

// Each name is checked once by safeName and only the checked value is put into the SQL.
const holds = (key: string) => {
  const k = safeName(key);
  return `json_type(data, '$.${k}') IS NOT NULL`;
};
// A removal counts a value, not a stored JSON null.
const holdsValue = (key: string) => {
  const k = safeName(key);
  return `(json_type(data, '$.${k}') IS NOT NULL AND json_type(data, '$.${k}') != 'null')`;
};
// The sub-field of a list's object items (a list item that is not an object holds no sub-field). With `value`, stored null
// does not count; without it, the key alone does.
const holdsIn = (list: string, sub: string, value: boolean) => {
  const l = safeName(list);
  const k = safeName(sub);
  const type = `json_type(CASE WHEN j.type = 'object' THEN j.value END, '$.${k}')`;
  return `(json_type(data, '$.${l}') = 'array' AND EXISTS (SELECT 1 FROM json_each(data, '$.${l}') j WHERE ${type} IS NOT NULL` +
    `${value ? ` AND ${type} != 'null'` : ""}))`;
};
const holdsValueIn = (list: string, sub: string) => holdsIn(list, sub, true);

/** Per condition (an SQL expression on an `entries` row), how many entries of the collection (trash included) meet it: one query. */
async function countEntries(db: D1Database, collectionId: string, conditions: string[]): Promise<number[]> {
  if (conditions.length === 0) return [];
  const row = await db
    .prepare(`SELECT ${conditions.map((c, i) => `COUNT(*) FILTER (WHERE ${c}) AS n${i}`).join(", ")} FROM entries WHERE collection_id = ?`)
    .bind(collectionId).first<Record<string, number>>();
  return conditions.map((_, i) => row![`n${i}`]!);
}

export interface Removal {
  /** `field` or `list.sub`: what allowRemove names. */
  label: string;
  /** The top-level field, or the list's (current) name. */
  field: string;
  sub?: string;
}

/**
 * The fields this update removes: top-level fields of `current` that `fields` neither keeps nor renames, and the sub-fields
 * of a list that `fields` keeps (or renames) without them.
 */
function plannedRemovals(current: FieldDef[], fields: FieldDef[], renames: Rename[]): Removal[] {
  const renamedTo = new Map(renames.map((r) => [r.from, r.to]));
  const next = new Map(fields.map((f) => [f.name, f]));
  const out: Removal[] = [];
  for (const f of current) {
    const kept = next.get(renamedTo.get(f.name) ?? f.name);
    if (!kept) {
      if (!renamedTo.has(f.name)) out.push({ label: f.name, field: f.name });
    } else if (f.type === "list" && kept.type === "list") {
      const names = new Set((kept.fields ?? []).map((s) => s.name));
      for (const s of f.fields ?? []) if (!names.has(s.name)) out.push({ label: `${f.name}.${s.name}`, field: f.name, sub: s.name });
    }
  }
  return out;
}

/** `allowRemove` of an update (field names, or `list.sub`), taken out of the patch before the definition is parsed. */
function takeAllowRemove(patch: unknown): { patch: unknown; allowed: Set<string> } {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch) || !("allowRemove" in patch)) {
    return { patch, allowed: new Set() };
  }
  const { allowRemove, ...rest } = patch as Record<string, unknown>;
  if (!Array.isArray(allowRemove) || !allowRemove.every((x) => typeof x === "string")) {
    throw new FemtoError("validation_failed", "Invalid collection definition", {
      issues: [{
        path: "allowRemove", message: "allowRemove must be an array of field names", received: allowRemove,
        expected: 'string[], e.g. ["body", "items.sku"] (a field inside a list is written list.field)',
      }],
    });
  }
  return { patch: rest, allowed: new Set(allowRemove as string[]) };
}

const plural = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "entry" : "entries"}`;

/**
 * Moves the values of field `from` to `to` in the collection's entries (trash included), then in their revisions: after it,
 * `to` holds exactly what `from` held (no `to` key when there was no `from` key) and `from` is gone. Values move as JSON,
 * so their types stay. Run them in the batch that saves the new definition.
 */
export function renameStatements(db: D1Database, collectionId: string, from: string, to: string): D1PreparedStatement[] {
  const f = safeName(from);
  const t = safeName(to);
  const moved = `CASE WHEN ${holds(f)} THEN json_set(json_remove(data, '$.${f}'), '$.${t}', json(data -> '$.${f}')) ` +
    `ELSE json_remove(data, '$.${t}') END`;
  const touched = `(${holds(f)} OR ${holds(t)})`;
  return [
    db.prepare(`UPDATE entries SET data = ${moved} WHERE collection_id = ? AND ${touched}`).bind(collectionId),
    db.prepare(`UPDATE entry_revisions SET data = ${moved} WHERE entry_id IN (SELECT id FROM entries WHERE collection_id = ?) AND ${touched}`)
      .bind(collectionId),
  ];
}

/** Most paths one json_remove call takes: D1 allows 32 function arguments, the first is the JSON. */
const REMOVE_PATHS = 31;

/**
 * Deletes the values of `removals` (names as stored before the update) from the collection's entries (trash included):
 * first one revision per entry holding a value of any of them (its content before the removal, replaced by the caller;
 * selected at batch time, so a value written after the count is kept too), then one UPDATE for the top-level fields and one per list sub-field. Stored nulls go too, without a revision.
 * `updated_at` / `updated_by` stay. Run them in the batch that saves the new definition, ahead of the rename moves.
 */
export function removalStatements(ctx: Ctx, collectionId: string, removals: Removal[]): D1PreparedStatement[] {
  const holdsAValue = (r: Removal) => (r.sub === undefined ? holdsValue(r.field) : holdsValueIn(r.field, r.sub));
  const out: D1PreparedStatement[] = [];
  if (removals.length > 0) {
    out.push(ctx.db
      .prepare(
        "INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, unpublish_at, authored_by, replaced_by, message, replaced_at) " +
          "SELECT 'r_' || lower(hex(randomblob(6))), id, slug, status, data, published_at, unpublish_at, updated_by, ?, ?, ? " +
          `FROM entries WHERE collection_id = ? AND (${removals.map(holdsAValue).join(" OR ")})`,
      )
      .bind(ctx.user?.id ?? null, ctx.message ?? null, ctx.now().toISOString(), collectionId));
  }
  const top = removals.filter((r) => r.sub === undefined).map((r) => safeName(r.field));
  if (top.length > 0) {
    let removed = "data";
    for (let i = 0; i < top.length; i += REMOVE_PATHS) {
      removed = `json_remove(${removed}, ${top.slice(i, i + REMOVE_PATHS).map((f) => `'$.${f}'`).join(", ")})`;
    }
    out.push(ctx.db
      .prepare(`UPDATE entries SET data = ${removed} WHERE collection_id = ? AND (${top.map(holds).join(" OR ")})`)
      .bind(collectionId));
  }
  for (const r of removals) {
    if (r.sub === undefined) continue;
    const l = safeName(r.field);
    const k = safeName(r.sub);
    // Each item again, in order: an object item without the sub-field, any other item as it is.
    const items = `(SELECT json_group_array(CASE WHEN j.type = 'object' THEN json_remove(j.value, '$.${k}') ` +
      `ELSE json(data -> j.fullkey) END ORDER BY j.key) FROM json_each(data, '$.${l}') j)`;
    out.push(ctx.db
      .prepare(`UPDATE entries SET data = json_set(data, '$.${l}', json(${items})) WHERE collection_id = ? AND ${holdsIn(l, k, false)}`)
      .bind(collectionId));
  }
  return out;
}

/** D1 refused the batch of an update that renames or removes fields (the time limit): the whole batch was undone. */
const updateTooLarge = (what: { renames: boolean; removals: boolean }): FemtoError =>
  new FemtoError("payload_too_large", "The update did not finish in one database batch, so nothing was changed", {
    hint: [
      "The collection has too many entries and revisions to change in one go.",
      ...(what.renames
        ? ["Rename step by step instead: add the new field next to the old one (collections update, or update_collection over MCP), copy each entry's value into " +
          "it with entries update (update_entry over MCP), then remove the old field with collections update and allowRemove."]
        : []),
      ...(what.removals
        ? ['Remove step by step instead: clear the field a few entries at a time (entries batch, or save_entries over MCP, with {"<field>": ' +
          "null}; for a field inside a list, write the list without it), then remove it: a field without values needs no allowRemove."]
        : []),
    ].join(" "),
  });

/**
 * The warning of a switch of `restricted`: the active users whose "*" (reader, contributor or editor) is all they have for
 * the collection, `n` of them, at most 20 names (sorted) then `and <n-20> more`. Empty when nobody is affected.
 */
async function restrictedWarnings(ctx: Ctx, c: string, toRestricted: boolean): Promise<string[]> {
  const { results } = await ctx.db
    .prepare(
      "SELECT name FROM users WHERE removed_at IS NULL AND json_extract(roles, '$.\"*\"') IN ('reader', 'contributor', 'editor') " +
      "AND json_type(roles, ?) IS NULL ORDER BY name",
    )
    .bind(`$."${c}"`).all<{ name: string }>();
  const n = results.length;
  if (n === 0) return [];
  const names = results.slice(0, 20).map((r) => r.name).join(", ") + (n > 20 ? ` and ${n - 20} more` : "");
  return [toRestricted
    ? `restricted: ${n} user${n === 1 ? "" : "s"} read${n === 1 ? "s" : ""} "${c}" only through "*" and no longer reach${n === 1 ? "es" : ""} it: ${names}. ` +
      `Give them an entry (users update <name> --roles ...,${c}=<role>) if they should.`
    : `restricted off: ${n} user${n === 1 ? "" : "s"} now reach${n === 1 ? "es" : ""} "${c}" through "*": ${names}.`];
}

export type UpdatedCollection = Collection & {
  /** The renames this update applied, with how many entries (trash included) held a value. */
  renamed?: { from: string; to: string; entries: number }[];
  /** The removed fields whose values this update deleted (as allowRemove names them), with how many entries held one. */
  removed?: { field: string; entries: number }[];
  warnings?: string[];
};

/**
 * The ledger after an update, when it is new or its field, `by`, `min` or `max` changed (a rename alone changes nothing),
 * with `stored`: the same ledger under the names the entries hold before the update's renames run. Null when the
 * update leaves the ledger as it is or removes it (removing is always allowed).
 */
function changedLedger(before: Ledger | null, after: Ledger | null, renames: Rename[]): { next: Ledger; stored: Ledger } | null {
  if (!after) return null;
  const forward = (n: string | null) => (n === null ? null : renames.find((r) => r.from === n)?.to ?? n);
  const back = (n: string | null) => (n === null ? null : renames.find((r) => r.to === n)?.from ?? n);
  if (before && forward(before.field) === after.field && forward(before.by) === after.by && before.min === after.min && before.max === after.max) {
    return null;
  }
  return { next: after, stored: { ...after, field: back(after.field)!, by: back(after.by) } };
}

/** The save's assertion failed, yet the lines read after it break nothing: a write mended them meanwhile. */
const linesChangedWhileSaving = (): FemtoError =>
  new FemtoError("conflict", "The lines changed while the balance was being saved", { hint: "Send the update again." });

export async function updateCollection(ctx: Ctx, name: string, patch: unknown): Promise<UpdatedCollection> {
  requireAdmin(ctx);
  const current = await getCollectionRow(ctx, name);
  const { patch: definition, allowed } = takeAllowRemove(patch);
  const def = parseCollectionInput(definition, "update", current.fields);
  if (def.name !== undefined && def.name !== current.name) {
    throw new FemtoError("validation_failed", "Collection name cannot be changed", {
      issues: [{ path: "name", message: "name cannot be changed after creation", expected: current.name, received: def.name }],
    });
  }
  const nextFields = def.fields ? withoutRenamedFrom(def.fields) : current.fields;
  if ((def.kind ?? current.kind) === "single" && ledgerOf(nextFields)) {
    throw new FemtoError("validation_failed", "Invalid collection definition", {
      issues: [{ path: "kind", message: `A single collection cannot hold a ledger (fields[${nextFields.findIndex((f) => f.balance)}] has a balance)` }],
    });
  }
  if (def.kind === "single" && current.kind !== "single") {
    const { n } = (await ctx.db
      .prepare("SELECT COUNT(*) AS n FROM entries WHERE collection_id = ? AND deleted_at IS NULL")
      .bind(current.id).first<{ n: number }>())!;
    if (n >= 2) {
      throw new FemtoError("conflict", `Cannot change to single because the collection has ${n} active entries`, {
        hint: "Move entries to the trash until only one is left, then change the kind.",
      });
    }
  }
  if (def.fields) {
    const issues = [];
    for (const ref of referencedCollections(def.fields)) {
      if (ref.collection === current.name) continue;
      const found = await ctx.db
        .prepare("SELECT 1 AS x FROM collections WHERE name = ? AND deleted_at IS NULL").bind(ref.collection).first();
      if (!found) issues.push({ path: ref.path, message: `Referenced collection "${ref.collection}" does not exist` });
    }
    if (issues.length) throw new FemtoError("validation_failed", "Invalid collection definition", { issues });
  }
  const renames = def.fields ? plannedRenames(current.fields, def.fields) : [];
  const removals = def.fields ? plannedRemovals(current.fields, def.fields, renames) : [];
  // The resulting href must name what the resulting fields have. An href the update leaves as it is names the stored
  // fields, so a rename or removal of one it uses says how to fix it.
  const href = def.href === undefined ? current.href : def.href;
  if ((def.href !== undefined || def.fields) && href !== null && !hrefProblem(href)) {
    const kept = def.href === undefined || def.href === current.href;
    const issues = hrefNameIssues(href, nextFields.map((f) => f.name), (name) => {
      if (!kept) return undefined;
      const rename = renames.find((r) => r.from === name);
      if (rename) return `href uses {${name}}, and this update renames that field to "${rename.to}": change href in the same update to use {${rename.to}}`;
      if (removals.some((r) => r.sub === undefined && r.field === name)) {
        return `href uses {${name}}, and this update removes that field: change or clear href in the same update`;
      }
      return undefined;
    });
    if (issues.length > 0) throw new FemtoError("validation_failed", "Invalid collection definition", { issues });
  }
  // Per rename: entries holding the old name; then per removal.
  const counts = await countEntries(ctx.db, current.id, [
    ...renames.map((r) => holds(r.from)),
    ...removals.map((r) => (r.sub === undefined ? holdsValue(r.field) : holdsValueIn(r.field, r.sub))),
  ]);
  const unconfirmed = removals
    .map((r, i) => ({ label: r.label, entries: counts[renames.length + i]! }))
    .filter((r) => r.entries > 0 && !allowed.has(r.label));
  if (unconfirmed.length > 0) {
    const names = unconfirmed.map((r) => r.label);
    throw new FemtoError("conflict", `Removing fields that hold values: ${unconfirmed.map((r) => `${r.label} (${plural(r.entries)})`).join(", ")}`, {
      hint: "If a field was renamed, give the new field renamedFrom with the old name and its values move. Otherwise removing it deletes " +
        "its values from every entry (trash included); each entry keeps its content before the removal as a revision. " +
        `To remove ${names.length === 1 ? "it" : "them"}, send allowRemove: ${JSON.stringify(names)} (CLI: ${names.map((n) => `--allow-remove ${n}`).join(" ")}).`,
    });
  }
  // A changed ledger must fit the lines already written: read under the names stored now, asserted again in the save.
  const ledger = changedLedger(ledgerOf(current.fields), ledgerOf(nextFields), renames);
  if (ledger) {
    const breaks = await ledgerBreaks(ctx.db, current.id, ledger.stored);
    if (breaksAny(breaks)) throw ledgerBreaksError(ledger.next, breaks);
  }
  const next = {
    label: def.label ?? current.label, description: def.description ?? current.description, kind: def.kind ?? current.kind,
    public: def.public ?? current.public, restricted: def.restricted ?? current.restricted, href, fields: nextFields,
  };
  // A switch to public needs a collection that owns no file: checked now for the answer, guarded again in the batch.
  const toPublic = next.public && !current.public;
  if (toPublic && (await ctx.db.prepare("SELECT 1 AS x FROM media WHERE collection = ?").bind(current.name).first())) {
    throw await privateFilesRefusal(ctx.db, current.name);
  }
  const save = ctx.db
    .prepare("UPDATE collections SET label = ?, description = ?, kind = ?, public = ?, restricted = ?, href = ?, fields = ?, updated_at = ? WHERE id = ?")
    .bind(
      next.label, next.description, next.kind, next.public ? 1 : 0, next.restricted ? 1 : 0, next.href, JSON.stringify(next.fields),
      ctx.now().toISOString(), current.id,
    );
  const removed = removals.map((r, i) => ({ field: r.label, entries: counts[renames.length + i]! })).filter((r) => r.entries > 0);
  // Removals run under the names stored now; the rename moves after them rewrite their revisions too.
  const deletes = removalStatements(ctx, current.id, removals);
  const moves = renames.flatMap((r) => renameStatements(ctx.db, current.id, r.from, r.to));
  // Logged only when the definition changes: the same definition again is a no-op.
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => !sameJson(next[k], current[k]));
  const logged = changed.length === 0 ? [] : logRows(ctx, [{
    action: "collection.update", targetType: "collection", targetId: current.id, collection: current.name, label: current.name,
    detail: {
      changed, ...(renames.length > 0 ? { renamed: renames.map((r) => ({ from: r.from, to: r.to })) } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    },
  }]);
  const assertion = ledger
    ? [linesAssertion(ctx.db, current.id, ledger.next), wholeLedgerAssertion(ctx.db, current.id, ledger.next)]
    : [];
  try {
    await ctx.db.batch([...(toPublic ? [privateFilesGuard(ctx.db, current.name)] : []), save, ...deletes, ...moves, ...assertion, ...logged]);
  } catch (err) {
    if (toPublic && isPrivateFilesGuard(err)) throw await privateFilesRefusal(ctx.db, current.name);
    // A line written since the check broke the new ledger: name what breaks it now (nothing: another write mended it).
    if (ledger && isBalanceFailure(err)) {
      const breaks = await ledgerBreaks(ctx.db, current.id, ledger.stored);
      throw breaksAny(breaks) ? ledgerBreaksError(ledger.next, breaks) : linesChangedWhileSaving();
    }
    // A transient error is already `unavailable`; anything else D1 refused (the time limit) undid the whole batch.
    if ((renames.length === 0 && removals.length === 0) || err instanceof FemtoError) throw err;
    console.error("collection update: the batch failed", err);
    throw updateTooLarge({ renames: renames.length > 0, removals: removals.length > 0 });
  } finally {
    forgetCollections(ctx);
  }
  const { rowsWritten, failed } = await syncIndexes(ctx.db);
  const warnings = [
    ...indexingWarnings(rowsWritten),
    ...indexFailureWarnings(failed),
  ];
  // Stored values stay as they are under the new rules: say how many no longer fit (read under the names they have now).
  // The update is saved already, and the same update again finds nothing changed: a failed check is a warning, not an error.
  if (def.fields) {
    try {
      const { ruleCheck, ruleCheckChars } = capsOf(ctx.env);
      warnings.push(...(await ruleWarnings(ctx.db, current.id, changedRuleFields(current.fields, nextFields, renames), ruleCheck, ruleCheckChars)));
      warnings.push(...(await uniqueWarnings(ctx.db, current.id, newlyUniqueFields(current.fields, nextFields, renames))));
    } catch (err) {
      console.error("collection update: checking the stored values failed", err);
      warnings.push(`The update was saved, but its stored values could not be checked (${err instanceof Error ? err.message : String(err)}).`);
    }
  }
  const updated = await getCollectionRow(ctx, name);
  // Only an update that changes the fields, or makes the collection public: a label-only update says nothing it has not
  // said before.
  if (def.fields || (updated.public && !current.public)) warnings.push(...titleWarnings(updated));
  // Only a switch of restricted: one query over users.
  if (updated.restricted !== current.restricted) warnings.push(...(await restrictedWarnings(ctx, name, updated.restricted)));
  return {
    ...updated,
    ...(renames.length > 0 ? { renamed: renames.map((r, i) => ({ ...r, entries: counts[i]! })) } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
