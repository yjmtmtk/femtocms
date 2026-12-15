import { assertCanTrash, assertStaff } from "./access";
import { getCollectionRow } from "./collections";
import { requireConfirm, requireAdmin, type Ctx } from "./context";
import { changedWhileSaving } from "./entries";
import { entryNotFound, FemtoError } from "./errors";
import { r2Key } from "./media";
import { entryTitle } from "./revisions";
import type { FieldDef, Status } from "./types";
import { syncUniqueIndexes } from "./unique";

export interface TrashItem {
  type: "entry" | "media" | "collection";
  id: string;
  title: string;
  collection?: string;
  deletedAt: string;
}

const R2_DELETE_BATCH = 1000;

interface EntryTrashRow {
  id: string; slug: string | null; data: string; deleted_at: string | null; trashed_with: string | null;
  status: Status; created_by: string | null;
  collection_id: string; cname: string; ckind: string; cfields: string; c_deleted: string | null;
}

const entryItem = (r: EntryTrashRow): TrashItem => ({
  type: "entry", id: r.id, collection: r.cname, deletedAt: r.deleted_at ?? "",
  title: entryTitle(JSON.parse(r.cfields) as FieldDef[], JSON.parse(r.data) as Record<string, unknown>, r.slug, r.id),
});

const ENTRY_SELECT =
  "SELECT e.id, e.slug, e.data, e.deleted_at, e.trashed_with, e.status, e.created_by, e.collection_id, " +
  "c.name AS cname, c.kind AS ckind, c.fields AS cfields, c.deleted_at AS c_deleted " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id";

const notInTrash = (id: string) =>
  new FemtoError("not_found", `"${id}" not found in the trash`, { hint: "Call list_trash to see what is in the trash." });

export async function trashEntry(ctx: Ctx, collection: string, idOrSlug: string): Promise<void> {
  assertStaff(ctx);
  const c = await getCollectionRow(ctx, collection);
  const row = await ctx.db
    .prepare("SELECT id, status, created_by FROM entries WHERE collection_id = ? AND deleted_at IS NULL AND (id = ? OR slug = ?)")
    .bind(c.id, idOrSlug, idOrSlug).first<{ id: string; status: Status; created_by: string | null }>();
  if (!row) {
    throw entryNotFound(collection, idOrSlug);
  }
  assertCanTrash(ctx, { status: row.status, createdBy: row.created_by });
  // Guarded on the status the check used (see saveRow in entries.ts).
  const res = await ctx.db
    .prepare("UPDATE entries SET deleted_at = ? WHERE id = ? AND status = ? AND deleted_at IS NULL")
    .bind(ctx.now().toISOString(), row.id, row.status).run();
  if (res.meta.changes === 0) throw changedWhileSaving();
}

export async function trashMedia(ctx: Ctx, id: string): Promise<void> {
  requireAdmin(ctx);
  const res = await ctx.db
    .prepare("UPDATE media SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
    .bind(ctx.now().toISOString(), id).run();
  if (res.meta.changes === 0) {
    throw new FemtoError("not_found", `Media "${id}" not found`, { hint: "Call list_media to see the existing media." });
  }
}

export async function trashCollection(ctx: Ctx, name: string): Promise<void> {
  requireAdmin(ctx);
  const c = await getCollectionRow(ctx, name);
  const now = ctx.now().toISOString();
  // Entries already in the trash keep their own deleted_at and stay unmarked, so restoring the collection leaves them there.
  await ctx.db.batch([
    ctx.db.prepare("UPDATE collections SET deleted_at = ? WHERE id = ?").bind(now, c.id),
    ctx.db
      .prepare("UPDATE entries SET deleted_at = ?, trashed_with = ? WHERE collection_id = ? AND deleted_at IS NULL")
      .bind(now, c.id, c.id),
  ]);
}

async function trashedEntries(ctx: Ctx, where: string, ...binds: unknown[]): Promise<EntryTrashRow[]> {
  const { results } = await ctx.db.prepare(`${ENTRY_SELECT} WHERE e.deleted_at IS NOT NULL ${where}`)
    .bind(...binds).all<EntryTrashRow>();
  return results;
}

async function trashedMedia(ctx: Ctx): Promise<TrashItem[]> {
  const { results } = await ctx.db
    .prepare("SELECT id, filename, deleted_at FROM media WHERE deleted_at IS NOT NULL")
    .all<{ id: string; filename: string; deleted_at: string }>();
  return results.map((r) => ({ type: "media", id: r.id, title: r.filename, deletedAt: r.deleted_at }));
}

async function trashedCollections(ctx: Ctx): Promise<TrashItem[]> {
  const { results } = await ctx.db
    .prepare("SELECT id, name, deleted_at FROM collections WHERE deleted_at IS NOT NULL")
    .all<{ id: string; name: string; deleted_at: string }>();
  return results.map((r) => ({ type: "collection", id: r.id, title: r.name, deletedAt: r.deleted_at }));
}

/** Newest first. Entries trashed together with their collection are part of that collection's item, not listed. */
export async function listTrash(ctx: Ctx): Promise<TrashItem[]> {
  assertStaff(ctx);
  const [entries, media, collections] = await Promise.all([
    trashedEntries(ctx, "AND e.trashed_with IS NULL"), trashedMedia(ctx), trashedCollections(ctx),
  ]);
  return [...entries.map(entryItem), ...media, ...collections]
    .sort((a, b) => (a.deletedAt === b.deletedAt ? a.id.localeCompare(b.id) : a.deletedAt < b.deletedAt ? 1 : -1));
}

type Kind = TrashItem["type"];

function kindOf(id: string): Kind {
  if (id.startsWith("e_")) return "entry";
  if (id.startsWith("m_")) return "media";
  if (id.startsWith("c_")) return "collection";
  throw new FemtoError("bad_request", `Cannot tell what kind of item id "${id}" is`, {
    hint: "Pass an id that starts with e_ (entry), m_ (media) or c_ (collection).",
  });
}

/** The item with this id as it is now: `trashed` tells whether it is in the trash. null when it does not exist. */
async function findItem(ctx: Ctx, kind: Kind, id: string): Promise<{ item: TrashItem; trashed: boolean; entry?: EntryTrashRow } | null> {
  if (kind === "entry") {
    const r = await ctx.db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).bind(id).first<EntryTrashRow>();
    return r && { item: entryItem(r), trashed: r.deleted_at !== null, entry: r };
  }
  const sql = kind === "media"
    ? "SELECT id, filename AS title, deleted_at FROM media WHERE id = ?"
    : "SELECT id, name AS title, deleted_at FROM collections WHERE id = ?";
  const r = await ctx.db.prepare(sql).bind(id).first<{ id: string; title: string; deleted_at: string | null }>();
  return r && { item: { type: kind, id: r.id, title: r.title, deletedAt: r.deleted_at ?? "" }, trashed: r.deleted_at !== null };
}

/** Staff restore entries under the trash rule (judged on the stored status); media and collections are admin only. */
export async function restoreFromTrash(ctx: Ctx, id: string): Promise<TrashItem> {
  assertStaff(ctx);
  const kind = kindOf(id);
  if (kind !== "entry") requireAdmin(ctx);
  const found = await findItem(ctx, kind, id);
  if (!found?.trashed) throw notInTrash(id);

  if (kind === "entry") {
    const e = found.entry!;
    assertCanTrash(ctx, { status: e.status, createdBy: e.created_by });
    if (e.c_deleted) {
      throw new FemtoError("conflict", `Parent collection "${e.cname}" is in the trash`, {
        hint: `Restore collection ${e.cname} first.`,
      });
    }
    if (e.ckind === "single" && await ctx.db.prepare("SELECT 1 AS x FROM entries WHERE collection_id = ? AND deleted_at IS NULL").bind(e.collection_id).first()) {
      throw new FemtoError("conflict", `Single collection "${e.cname}" already has another entry`, {
        hint: "Move the current entry to the trash, then restore this one.",
      });
    }
    const res = await ctx.db
      .prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE id = ? AND status = ? AND deleted_at IS NOT NULL")
      .bind(id, e.status).run();
    if (res.meta.changes === 0) throw changedWhileSaving();
  } else if (kind === "media") {
    await ctx.db.prepare("UPDATE media SET deleted_at = NULL WHERE id = ?").bind(id).run();
  } else {
    await ctx.db.batch([
      ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE trashed_with = ?").bind(id),
      ctx.db.prepare("UPDATE collections SET deleted_at = NULL WHERE id = ?").bind(id),
    ]);
  }
  return found.item;
}

/**
 * Deletes every stored object of these items, read from their version rows before the rows go: each version's key once
 * (a restored version shares its key), and media/<id>, which an item an older Worker wrote has without a version row.
 */
async function deleteMediaObjects(ctx: Ctx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { results } = await ctx.db
    .prepare("SELECT DISTINCT r2_key FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ r2_key: string }>();
  const keys = [...new Set([...ids.map(r2Key), ...results.map((r) => r.r2_key)])];
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
    await ctx.bucket.delete(keys.slice(i, i + R2_DELETE_BATCH));
  }
}

/** Deletes everything in the trash. `deleted` counts the items listTrash shows (a collection's own entries are part of it). */
export async function emptyTrash(ctx: Ctx, confirm: string | undefined): Promise<{ deleted: number }> {
  requireAdmin(ctx);
  requireConfirm(ctx, confirm);
  const items = await listTrash(ctx);
  const mediaIds = items.filter((i) => i.type === "media").map((i) => i.id);
  await deleteMediaObjects(ctx, mediaIds);
  const gone = "deleted_at IS NOT NULL OR collection_id IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)";
  await ctx.db.batch([
    ctx.db.prepare(`DELETE FROM entry_revisions WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
    ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
    ctx.db.prepare(`DELETE FROM entries WHERE ${gone}`),
    ctx.db.prepare("DELETE FROM collections WHERE deleted_at IS NOT NULL"),
    ctx.db.prepare("DELETE FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(mediaIds)),
    ctx.db.prepare("DELETE FROM media WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(mediaIds)),
  ]);
  await syncUniqueIndexes(ctx.db); // a purged collection may have been the last to need an index
  return { deleted: items.length };
}
