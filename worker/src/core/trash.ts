import { assertCanTrash, assertStaff } from "./access";
import { ENTRY_TITLE_SQL, LABEL_MAX, logRows, logSelect } from "./activity";
import { forgetCollections, getCollectionRow } from "./collections";
import { requireManager, requireAdmin, type Ctx } from "./context";
import { changedWhileSaving } from "./entries";
import { entryNotFound, FemtoError, invalid } from "./errors";
import { MEDIA_ID_RE } from "./ids";
import { r2Key } from "./media";
import { entryTitle } from "./revisions";
import { syncIndexes } from "./sync-indexes";
import type { FieldDef, Status } from "./types";
import { bumpPublicSeq } from "./webhook";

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

/** One log row for entry `?` (bound) as it is now, only when the write right before it changed one row. */
const ENTRY_LOGGED = (action: "entry.trash" | "entry.restore") =>
  `SELECT '${action}', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
  "WHERE e.id = ? AND changes() = 1";

/** A media item's filename as a log label. */
const MEDIA_LABEL = `substr(filename, 1, ${LABEL_MAX})`;

/**
 * Log rows for the media of the JSON id list `?` that the move right before it trashed at `?` (this move's time; a
 * refused move changed nothing).
 */
export const mediaTrashLogged = (detail: string) =>
  `SELECT 'media.trash', 'media', id, NULL, ${MEDIA_LABEL}, ${detail} FROM media ` +
  "WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at = ? AND changes() > 0";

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
  // Guarded on the status the check used (see saveRow in entries.ts). Trash moves no updated_at: public_seq tells the webhook.
  const [res] = await ctx.db.batch([
    ctx.db.prepare("UPDATE entries SET deleted_at = ? WHERE id = ? AND status = ? AND deleted_at IS NULL")
      .bind(ctx.now().toISOString(), row.id, row.status),
    ...logSelect(ctx, ENTRY_LOGGED("entry.trash"), [row.id]),
    bumpPublicSeq(ctx.db),
  ]);
  if (res!.meta.changes === 0) throw changedWhileSaving();
}

/**
 * The most ids one `media delete` takes. Each id adds one instr that runs on every live entry, so the check's time
 * grows with ids x entries. `media prune` is the way to clear unused files in bulk.
 */
export const MAX_MEDIA_DELETE = 100;
/** The most entries named for each media in use. */
const USES_SHOWN = 5;

function mediaIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MEDIA_DELETE) {
    throw invalid([{
      path: "ids", message: `ids must be an array of 1 to ${MAX_MEDIA_DELETE} media ids`, expected: "string[]",
      received: Array.isArray(ids) ? `${ids.length} ids` : ids,
    }], undefined, `Send at most ${MAX_MEDIA_DELETE} ids per request; to clear unused files in bulk, use media prune (MCP prune_media).`);
  }
  const bad = ids.findIndex((id) => typeof id !== "string");
  if (bad >= 0) throw invalid([{ path: `ids[${bad}]`, message: "Each id must be a string", expected: "string", received: ids[bad] }]);
  return ids as string[];
}

/**
 * SQL that is true when the entry `e` mentions one of these media ids anywhere in its stored data: a field, a list
 * item, a Markdown link. Media ids have a fixed length (m_ and 12 characters), so one id is never part of another.
 * The ids are inlined, so each must match MEDIA_ID_RE (it throws otherwise). One instr per id keeps entries read once:
 * D1 bills every row a json_each visits, so json_each joined with entries read entries x ids rows. The ORs nest as a
 * balanced tree because workerd's SQLite refuses an expression deeper than 100, which a flat chain of 100 ids is.
 */
export function mentionsAnyMedia(ids: string[]): string {
  const tree = (part: string[]): string => {
    if (part.length === 1) return `instr(e.data, '${part[0]}') > 0`;
    const half = Math.ceil(part.length / 2);
    return `(${tree(part.slice(0, half))} OR ${tree(part.slice(half))})`;
  };
  const bad = ids.find((id) => !MEDIA_ID_RE.test(id));
  if (bad !== undefined || ids.length === 0) throw new Error(`Not a list of media ids: ${JSON.stringify(bad ?? ids)}`);
  return ids.length === 1 ? `(${tree(ids)})` : tree(ids);
}

/**
 * The live entries of live collections that mention one of the ids. Revisions and trashed entries do not count, unlike
 * prune: the question is whether a page breaks.
 */
const inUseFrom = (ids: string[]) =>
  "FROM entries e JOIN collections c ON c.id = e.collection_id " +
  `WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL AND ${mentionsAnyMedia(ids)}`;

/**
 * Moves media to the trash (manager or admin), all or nothing. Without `force`, media an entry uses stays and the error names the
 * entries; ids that are unknown, already in the trash or not media ids at all are not_found.
 */
export async function trashMediaMany(ctx: Ctx, ids: unknown, opts: { force?: boolean } = {}): Promise<{ trashed: string[] }> {
  requireManager(ctx);
  const given = mediaIds(ids);
  return moveMedia(ctx, given, opts.force === true);
}

/**
 * The move is one guarded UPDATE: it changes rows only when every id is live and (without force) none is in use, so the
 * all-or-nothing rule holds in that one statement. Why it refused is read afterwards, only when it did.
 */
async function moveMedia(ctx: Ctx, given: string[], force: boolean): Promise<{ trashed: string[] }> {
  const unique = [...new Set(given)];
  // An id that is not a media id cannot exist: it is not_found, and no SQL is built or bound from it.
  const wellFormed = unique.filter((id) => MEDIA_ID_RE.test(id));
  const json = JSON.stringify(wellFormed);
  const now = ctx.now().toISOString();
  const liveRead = ctx.db.prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL").bind(json);
  let live: { id: string }[];
  if (wellFormed.length < unique.length) {
    live = wellFormed.length ? (await liveRead.all<{ id: string }>()).results : [];
  } else {
    const [read, moved] = await ctx.db.batch([
      liveRead,
      ctx.db.prepare(
        "UPDATE media SET deleted_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL " +
          "AND (SELECT COUNT(*) FROM media WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL) = ?" +
          (force ? "" : ` AND NOT EXISTS (SELECT 1 ${inUseFrom(unique)})`) + " RETURNING id",
      ).bind(now, json, json, unique.length),
      ...logSelect(ctx, mediaTrashLogged("NULL"), [json, now]),
    ]);
    if (moved.results.length === unique.length) return { trashed: unique };
    live = read.results as { id: string }[];
  }

  const found = new Set(live.map((r) => r.id));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) {
    throw new FemtoError("not_found", `Media not found (or already in the trash): ${missing.join(", ")}`, {
      hint: "Call list_media to see the existing media; nothing was moved.",
    });
  }
  if (force) throw changedWhileSaving();
  // Every entry that mentions any id, in entry order; which ids each one mentions is found here, not in SQL.
  const { results: rows } = await ctx.db.prepare(`SELECT e.id, e.slug, c.name, e.data ${inUseFrom(unique)} ORDER BY e.rowid`)
    .all<{ id: string; slug: string | null; name: string; data: string }>();
  const uses = new Map<string, string[]>();
  for (const r of rows) {
    for (const id of unique) {
      if (!r.data.includes(id)) continue;
      const names = uses.get(id) ?? [];
      if (names.length < USES_SHOWN) names.push(`${r.name}/${r.slug ?? r.id}`);
      uses.set(id, names);
    }
  }
  if (uses.size) {
    const used = unique.filter((id) => uses.has(id));
    throw new FemtoError("conflict", `${used.length} of ${unique.length} media ${used.length === 1 ? "is" : "are"} used by entries, so nothing was moved to the trash`, {
      issues: used.flatMap((id) => uses.get(id)!.map((name) => ({ path: `ids[${given.indexOf(id)}]`, message: `used by ${name}`, received: id }))),
      hint: "Remove them from these entries first, or delete with force: true (CLI --force) " +
        "to move them to the trash anyway; pages that show them break until they are restored.",
    });
  }
  throw changedWhileSaving();
}

/**
 * One log row for collection `?` (bound) when it is in the state `state`, with the number of its entries matching
 * `entries` (those that move with it). It runs before the collection's own batch writes; the batch is all or nothing.
 */
const collectionLogged = (action: "collection.trash" | "collection.restore", state: string, entries: string) =>
  `SELECT '${action}', 'collection', c.id, c.name, c.name, json_object('entries', ` +
  `(SELECT COUNT(*) FROM entries e WHERE e.collection_id = c.id AND ${entries})) FROM collections c WHERE c.id = ? AND c.${state}`;

export async function trashCollection(ctx: Ctx, name: string): Promise<void> {
  requireAdmin(ctx);
  const c = await getCollectionRow(ctx, name);
  const now = ctx.now().toISOString();
  // Entries already in the trash keep their own deleted_at and stay unmarked, so restoring the collection leaves them there.
  try {
    await ctx.db.batch([
      // Logged first, while its live entries are still the ones that move with it.
      ...logSelect(ctx, collectionLogged("collection.trash", "deleted_at IS NULL", "e.deleted_at IS NULL"), [c.id]),
      ctx.db.prepare("UPDATE collections SET deleted_at = ? WHERE id = ?").bind(now, c.id),
      ctx.db
        .prepare("UPDATE entries SET deleted_at = ?, trashed_with = ? WHERE collection_id = ? AND deleted_at IS NULL")
        .bind(now, c.id, c.id),
      bumpPublicSeq(ctx.db),
    ]);
  } finally {
    forgetCollections(ctx);
  }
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

/** Staff restore entries under the trash rule (judged on the stored status); media needs a manager or admin, collections an admin. */
export async function restoreFromTrash(ctx: Ctx, id: string): Promise<TrashItem> {
  assertStaff(ctx);
  const kind = kindOf(id);
  if (kind === "media") requireManager(ctx);
  if (kind === "collection") requireAdmin(ctx);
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
    const [res] = await ctx.db.batch([
      ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE id = ? AND status = ? AND deleted_at IS NOT NULL")
        .bind(id, e.status),
      ...logSelect(ctx, ENTRY_LOGGED("entry.restore"), [id]),
      bumpPublicSeq(ctx.db),
    ]);
    if (res!.meta.changes === 0) throw changedWhileSaving();
  } else if (kind === "media") {
    await ctx.db.batch([
      ctx.db.prepare("UPDATE media SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL").bind(id),
      ...logRows(ctx, [{ action: "media.restore", targetType: "media", targetId: id, label: found.item.title }], { when: "changes() = 1" }),
    ]);
  } else {
    try {
      await ctx.db.batch([
        ...logSelect(ctx, collectionLogged("collection.restore", "deleted_at IS NOT NULL", "e.trashed_with = c.id"), [id]),
        ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE trashed_with = ?").bind(id),
        ctx.db.prepare("UPDATE collections SET deleted_at = NULL WHERE id = ?").bind(id),
        bumpPublicSeq(ctx.db),
      ]);
    } finally {
      forgetCollections(ctx);
    }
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

/** Deletes everything in the trash (manager or admin; no confirmation: the trash is the undo of everything before it). `deleted` counts the items listTrash shows (a collection's own entries are part of it). */
export async function emptyTrash(ctx: Ctx): Promise<{ deleted: number }> {
  requireManager(ctx);
  const items = await listTrash(ctx);
  const mediaIds = items.filter((i) => i.type === "media").map((i) => i.id);
  await deleteMediaObjects(ctx, mediaIds);
  const gone = "deleted_at IS NOT NULL OR collection_id IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)";
  const ids = JSON.stringify(mediaIds);
  try {
    await ctx.db.batch([
      // One row per item deleted for good, written before the rows go (the batch is all or nothing).
      ...logSelect(ctx,
        `SELECT 'trash.empty', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
          `WHERE e.id IN (SELECT id FROM entries WHERE ${gone})`, []),
      ...logSelect(ctx, "SELECT 'trash.empty', 'collection', id, name, name, NULL FROM collections WHERE deleted_at IS NOT NULL", []),
      ...logSelect(ctx,
        `SELECT 'trash.empty', 'media', id, NULL, ${MEDIA_LABEL}, NULL FROM media WHERE id IN (SELECT value FROM json_each(?))`, [ids]),
      ctx.db.prepare(`DELETE FROM entry_revisions WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entries WHERE ${gone}`),
      ctx.db.prepare("DELETE FROM collections WHERE deleted_at IS NOT NULL"),
      ctx.db.prepare("DELETE FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))").bind(ids),
      ctx.db.prepare("DELETE FROM media WHERE id IN (SELECT value FROM json_each(?))").bind(ids),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  await syncIndexes(ctx.db); // a purged collection may have been the last to need an index
  return { deleted: items.length };
}
