import { parseCollectionInput, withoutRenamedFrom } from "./collection-def";
import { requireAdmin, type Ctx } from "./context";
import { collectionNotFound, FemtoError, type Issue } from "./errors";
import { hrefFields } from "./href";
import { newId } from "./ids";
import type { Collection, FieldDef } from "./types";
import { syncUniqueIndexes } from "./unique";

interface CollectionRow {
  id: string; name: string; label: string | null; description: string | null;
  kind: "list" | "single"; public: number; href: string | null; fields: string;
  created_at: string; updated_at: string; deleted_at: string | null;
}

function toCollection(r: CollectionRow): Collection {
  return {
    id: r.id, name: r.name, label: r.label, description: r.description, kind: r.kind,
    public: r.public === 1, href: r.href, fields: JSON.parse(r.fields) as FieldDef[],
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** The live collection named `name` (no row when it is missing or trashed), for a caller's batch. Read it with collectionFrom. */
export function collectionStatement(db: D1Database, name: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM collections WHERE name = ? AND deleted_at IS NULL").bind(name);
}

/** The collection a `collectionStatement` found, or null. */
export function collectionFrom(result: D1Result): Collection | null {
  const row = result.results[0] as CollectionRow | undefined;
  return row ? toCollection(row) : null;
}

/** Internal: no role check (callers do their own). Trashed collections are hidden unless includeTrashed. */
export async function getCollectionRow(
  ctx: Ctx, name: string, opts?: { includeTrashed?: boolean },
): Promise<Collection> {
  const stmt = opts?.includeTrashed
    ? ctx.db.prepare("SELECT * FROM collections WHERE name = ?").bind(name)
    : collectionStatement(ctx.db, name);
  const row = await stmt.first<CollectionRow>();
  if (!row) throw collectionNotFound(name);
  return toCollection(row);
}

// Reads: any role may read public collections; every key may read all. Non-public ones look absent to `public`.
export async function listCollections(ctx: Ctx): Promise<Collection[]> {
  const sql = "SELECT * FROM collections WHERE deleted_at IS NULL" + (ctx.role === "public" ? " AND public = 1" : "") + " ORDER BY name";
  const { results } = await ctx.db.prepare(sql).all<CollectionRow>();
  return results.map(toCollection);
}

/** `pre`: the collection the caller's batch already read (null when it found none), so nothing is read again. */
export async function getCollection(ctx: Ctx, name: string, pre?: Collection | null): Promise<Collection> {
  const c = pre === undefined ? await getCollectionRow(ctx, name) : pre;
  if (!c || (ctx.role === "public" && !c.public)) throw collectionNotFound(name);
  return c;
}

export async function createCollection(ctx: Ctx, input: unknown): Promise<Collection> {
  requireAdmin(ctx);
  const def = parseCollectionInput(input, "create");
  const existing = await ctx.db
    .prepare("SELECT deleted_at FROM collections WHERE name = ?").bind(def.name).first<{ deleted_at: string | null }>();
  if (existing) {
    throw new FemtoError("conflict", `Collection "${def.name}" already exists`, {
      hint: existing.deleted_at
        ? "It is in the trash. Call restore_from_trash to bring it back, or empty the trash and then create it."
        : "Use a different name, or change the existing collection with update_collection.",
    });
  }
  const now = ctx.now().toISOString();
  const id = newId("c");
  await ctx.db
    .prepare(
      "INSERT INTO collections (id, name, label, description, kind, public, href, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id, def.name, def.label ?? null, def.description ?? null, def.kind ?? "list",
      def.public === false ? 0 : 1, def.href ?? null, JSON.stringify(def.fields), now, now)
    .run();
  await syncUniqueIndexes(ctx.db);
  return getCollectionRow(ctx, def.name);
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

// Names match FIELD_NAME_RE (letters, digits, underscore), so they are safe inside a JSON path literal.
const holds = (key: string) => `json_type(data, '$.${key}') IS NOT NULL`;

/** Per condition (an SQL expression on an `entries` row), how many entries of the collection (trash included) meet it: one query. */
async function countEntries(db: D1Database, collectionId: string, conditions: string[]): Promise<number[]> {
  if (conditions.length === 0) return [];
  const row = await db
    .prepare(`SELECT ${conditions.map((c, i) => `COUNT(*) FILTER (WHERE ${c}) AS n${i}`).join(", ")} FROM entries WHERE collection_id = ?`)
    .bind(collectionId).first<Record<string, number>>();
  return conditions.map((_, i) => row![`n${i}`]!);
}

/**
 * Moves the values of field `from` to `to` in the collection's entries (trash included), then in their revisions: after it,
 * `to` holds exactly what `from` held (no `to` key when there was no `from` key; a leftover `to` value is dropped) and
 * `from` is gone. Values move as JSON, so their types stay. Run them in the batch that saves the new definition.
 */
export function renameStatements(db: D1Database, collectionId: string, from: string, to: string): D1PreparedStatement[] {
  const moved = `CASE WHEN ${holds(from)} THEN json_set(json_remove(data, '$.${from}'), '$.${to}', json(data -> '$.${from}')) ` +
    `ELSE json_remove(data, '$.${to}') END`;
  const touched = `(${holds(from)} OR ${holds(to)})`;
  return [
    db.prepare(`UPDATE entries SET data = ${moved} WHERE collection_id = ? AND ${touched}`).bind(collectionId),
    db.prepare(`UPDATE entry_revisions SET data = ${moved} WHERE entry_id IN (SELECT id FROM entries WHERE collection_id = ?) AND ${touched}`)
      .bind(collectionId),
  ];
}

const renameTooLarge = () =>
  new FemtoError("payload_too_large", "The rename did not finish in one database batch, so nothing was changed", {
    hint: "The collection has too many entries and revisions to rename in one go. Rename step by step instead: add the new field " +
      "next to the old one (update_collection), copy each entry's value into it with update_entry, then remove the old field " +
      "with update_collection and allowRemove.",
  });

export type UpdatedCollection = Collection & {
  /** The renames this update applied, with how many entries (trash included) held a value. */
  renamed?: { from: string; to: string; entries: number }[];
  warnings?: string[];
};

export async function updateCollection(ctx: Ctx, name: string, patch: unknown): Promise<UpdatedCollection> {
  requireAdmin(ctx);
  const current = await getCollectionRow(ctx, name);
  const def = parseCollectionInput(patch, "update");
  if (def.name !== undefined && def.name !== current.name) {
    throw new FemtoError("validation_failed", "Collection name cannot be changed", {
      issues: [{ path: "name", message: "name cannot be changed after creation", expected: current.name, received: def.name }],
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
  const counts = await countEntries(ctx.db, current.id, renames.map((r) => holds(r.from)));
  const href = def.href === undefined ? current.href : def.href;
  const save = ctx.db
    .prepare("UPDATE collections SET label = ?, description = ?, kind = ?, public = ?, href = ?, fields = ?, updated_at = ? WHERE id = ?")
    .bind(
      def.label ?? current.label, def.description ?? current.description, def.kind ?? current.kind,
      (def.public ?? current.public) ? 1 : 0, href, JSON.stringify(def.fields ? withoutRenamedFrom(def.fields) : current.fields),
      ctx.now().toISOString(), current.id,
    );
  try {
    await ctx.db.batch([save, ...renames.flatMap((r) => renameStatements(ctx.db, current.id, r.from, r.to))]);
  } catch (err) {
    // A transient error is already `unavailable`; anything else D1 refused (the time limit) undid the whole batch.
    if (renames.length === 0 || err instanceof FemtoError) throw err;
    throw renameTooLarge();
  }
  await syncUniqueIndexes(ctx.db);
  const used = href === null ? [] : hrefFields(href);
  const warnings = renames.filter((r) => used.includes(r.from)).map((r) =>
    `href uses {${r.from}}, and this update renames that field to "${r.to}": change href to use {${r.to}}, or entry URLs and the sitemap get an empty part there.`);
  return {
    ...(await getCollectionRow(ctx, name)),
    ...(renames.length > 0 ? { renamed: renames.map((r, i) => ({ ...r, entries: counts[i]! })) } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
