import { parseCollectionInput } from "./collection-def";
import { requireAdmin, type Ctx } from "./context";
import { collectionNotFound, FemtoError } from "./errors";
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

export async function updateCollection(ctx: Ctx, name: string, patch: unknown): Promise<Collection> {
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
  await ctx.db
    .prepare("UPDATE collections SET label = ?, description = ?, kind = ?, public = ?, href = ?, fields = ?, updated_at = ? WHERE id = ?")
    .bind(
      def.label ?? current.label, def.description ?? current.description, def.kind ?? current.kind,
      (def.public ?? current.public) ? 1 : 0, def.href === undefined ? current.href : def.href, JSON.stringify(def.fields ?? current.fields),
      ctx.now().toISOString(), current.id,
    )
    .run();
  await syncUniqueIndexes(ctx.db);
  return getCollectionRow(ctx, name);
}
