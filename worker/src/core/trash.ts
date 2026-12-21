import { assertCanTrash, assertStaff, assertStaffIn, canChangeMediaOf, limitedMediaWho, requireAdmin, requireManager } from "./access";
import { ENTRY_TITLE_SQL, logSelect, mediaLabelSql } from "./activity";
import { balanceAssertion, balanceRefusal, guardRefusal, isBalanceFailure, ledgerOf, ledgerReadable, lineOf, restoreRefusal, type LineMove } from "./balance";
import {
  collectionChangedWhileSaving, definitionGuard, definitionGuardOf, forgetCollections, getCollectionRow, isDefinitionChanged, settleHidden,
} from "./collections";
import type { Ctx } from "./context";
import { canRead, changedWhileSaving, readFacts } from "./entries";
import { entryNotFound, FemtoError } from "./errors";
import { mediaOpenSql } from "./media-access";
import { askEditor, deleteObjects, dropAllUploads, inUseFrom, mediaObjectKeys, notOwn } from "./media-delete";
import { entryTitle } from "./revisions";
import { assertRoleIn, collectionsAtLeast, collectionsSql, holderReadable, readsAsUnknown, roleIn } from "./role-table";
import { isStaff } from "./roles";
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

interface EntryTrashRow {
  id: string; slug: string | null; data: string; deleted_at: string | null; trashed_with: string | null;
  status: Status; created_by: string | null; published_at: string | null; unpublish_at: string | null;
  collection_id: string; cname: string; ckind: string; cpublic: number; cfields: string; c_deleted: string | null;
}

const entryItem = (r: EntryTrashRow): TrashItem => ({
  type: "entry", id: r.id, collection: r.cname, deletedAt: r.deleted_at ?? "",
  title: entryTitle(JSON.parse(r.data) as Record<string, unknown>, r.slug, r.id),
});

const ENTRY_SELECT =
  "SELECT e.id, e.slug, e.data, e.deleted_at, e.trashed_with, e.status, e.created_by, e.published_at, e.unpublish_at, e.collection_id, " +
  "c.name AS cname, c.kind AS ckind, c.public AS cpublic, c.fields AS cfields, c.deleted_at AS c_deleted " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id";

/** One log row for entry `?` (bound) as it is now, only when the write right before it changed one row. */
const ENTRY_LOGGED = (action: "entry.trash" | "entry.restore") =>
  `SELECT '${action}', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
  "WHERE e.id = ? AND changes() = 1";

/** A media item's log label (`FROM media`): its id when private, else its filename. */
const MEDIA_LABEL = mediaLabelSql("media");

const notInTrash = (id: string) =>
  new FemtoError("not_found", `"${id}" not found in the trash`, { hint: "See what is in the trash with trash list, or list_trash over MCP." });

export async function trashEntry(ctx: Ctx, collection: string, idOrSlug: string): Promise<void> {
  await settleHidden(ctx, collection);
  assertStaffIn(ctx, collection);
  const c = await getCollectionRow(ctx, collection);
  const row = await ctx.db
    .prepare("SELECT id, status, created_by, published_at, unpublish_at, data FROM entries WHERE collection_id = ? AND deleted_at IS NULL AND (id = ? OR slug = ?)")
    .bind(c.id, idOrSlug, idOrSlug)
    .first<{ id: string; status: Status; created_by: string | null; published_at: string | null; unpublish_at: string | null; data: string }>();
  // An entry the caller cannot read (a contributor and another's draft) is not found.
  if (!row || !canRead(ctx, c, readFacts(row))) {
    throw entryNotFound(collection, idOrSlug);
  }
  assertCanTrash(ctx, { status: row.status, createdBy: row.created_by }, c.name);
  // Guarded on the status the check used and on the data the balance check reads (see saveRow in entries.ts): a write that
  // moved the line to another group or changed its amount meanwhile would leave the new group unchecked, so it must lose.
  // Trash moves no updated_at: public_seq tells the webhook.
  const l = ledgerOf(c.fields);
  const before = l && lineOf(l, JSON.parse(row.data) as Record<string, unknown>);
  const moves: LineMove[] = l ? [{ before, after: null }] : [];
  let results: D1Result[];
  try {
    // A ledger line leaving takes its amount out of its group: the batch ends with the balance assertion.
    results = await ctx.db.batch([
      ctx.db.prepare("UPDATE entries SET deleted_at = ? WHERE id = ? AND status = ? AND data = ? AND deleted_at IS NULL")
        .bind(ctx.now().toISOString(), row.id, row.status, row.data),
      ...logSelect(ctx, ENTRY_LOGGED("entry.trash"), [row.id]),
      bumpPublicSeq(ctx.db),
      ...(l && before ? [balanceAssertion(ctx.db, c.id, l, [before.group])] : []),
      definitionGuardOf(ctx.db, c),
    ]);
  } catch (e) {
    throw (await guardRefusal(ctx, e, c, l, moves)) ?? e;
  }
  if (results[0]!.meta.changes === 0) throw changedWhileSaving();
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
      // Its private files close with it (mediaOpenSql); the links signed before end here.
      ctx.db.prepare("UPDATE media SET link_seq = link_seq + 1 WHERE collection = ?").bind(c.name),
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

/** The trashed media the caller may open. */
async function trashedMedia(ctx: Ctx): Promise<TrashItem[]> {
  const open = mediaOpenSql(ctx);
  const { results } = await ctx.db
    .prepare(`SELECT m.id, m.filename, m.deleted_at FROM media m WHERE m.deleted_at IS NOT NULL AND ${open.sql}`)
    .bind(...open.binds).all<{ id: string; filename: string; deleted_at: string }>();
  return results.map((r) => ({ type: "media", id: r.id, title: r.filename, deletedAt: r.deleted_at }));
}

/** The trashed collections, but those named in `except`. */
async function trashedCollections(ctx: Ctx, except: string[]): Promise<TrashItem[]> {
  const { results } = await ctx.db
    .prepare(`SELECT id, name, deleted_at FROM collections WHERE deleted_at IS NOT NULL${except.length ? " AND name NOT IN (SELECT value FROM json_each(?))" : ""}`)
    .bind(...(except.length ? [JSON.stringify(except)] : [])).all<{ id: string; name: string; deleted_at: string }>();
  return results.map((r) => ({ type: "collection", id: r.id, title: r.name, deletedAt: r.deleted_at }));
}

/**
 * Newest first. Entries trashed together with their collection are part of that collection's item, not listed. The caller
 * sees the entries of collections where it is a contributor or above that it could read live (canRead: where it is a
 * contributor, published entries and its own drafts), the media it may open, and collections only through `"*"` of
 * contributor or above (minus the collections named below it).
 */
export async function listTrash(ctx: Ctx): Promise<TrashItem[]> {
  assertStaff(ctx);
  const inSet = collectionsSql(ctx, "contributor", "c.name");
  const allDrafts = collectionsSql(ctx, "editor", "c.name");
  const where = ["e.trashed_with IS NULL"];
  const binds: unknown[] = [];
  if (inSet.sql !== "1") {
    where.push(inSet.sql);
    binds.push(...inSet.binds);
  }
  if (allDrafts.sql !== "1") {
    where.push(`(${allDrafts.sql} OR e.status = 'published' OR e.created_by = ?)`);
    binds.push(...allDrafts.binds, ctx.user?.id ?? null);
  }
  const set = collectionsAtLeast(ctx, "contributor");
  const [entries, media, collections] = await Promise.all([
    trashedEntries(ctx, `AND ${where.join(" AND ")}`, ...binds),
    trashedMedia(ctx),
    set.all ? trashedCollections(ctx, set.except) : [],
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
async function findItem(
  ctx: Ctx, kind: Kind, id: string,
): Promise<{ item: TrashItem; trashed: boolean; entry?: EntryTrashRow; collection?: string | null } | null> {
  if (kind === "entry") {
    const r = await ctx.db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).bind(id).first<EntryTrashRow>();
    return r && { item: entryItem(r), trashed: r.deleted_at !== null, entry: r };
  }
  // A media file the caller may not open does not exist for it.
  const open = kind === "media" ? mediaOpenSql(ctx) : null;
  const sql = open
    ? `SELECT m.id, m.filename AS title, m.deleted_at, m.collection FROM media m WHERE m.id = ? AND ${open.sql}`
    : "SELECT id, name AS title, deleted_at, NULL AS collection FROM collections WHERE id = ?";
  const r = await ctx.db.prepare(sql).bind(id, ...(open?.binds ?? []))
    .first<{ id: string; title: string; deleted_at: string | null; collection: string | null }>();
  return r && { item: { type: kind, id: r.id, title: r.title, deletedAt: r.deleted_at ?? "" }, trashed: r.deleted_at !== null, collection: r.collection };
}

/**
 * Staff restore entries under the trash rule (judged on the stored status). With an editor's rights on a media item
 * (canChangeMediaOf) any item comes back; without them (a contributor; an editor in some collections on public media) only media the
 * caller uploaded that no entry uses, checked again as it is restored, so it never puts an image back on a page.
 * Collections need an admin.
 */
export async function restoreFromTrash(ctx: Ctx, id: string): Promise<TrashItem> {
  assertStaff(ctx);
  const kind = kindOf(id);
  if (kind === "collection") requireAdmin(ctx);
  const found = await findItem(ctx, kind, id);
  if (found?.entry) {
    const e = found.entry;
    // An entry where the caller has no role is refused whether or not it is in the trash; one a staff caller cannot read
    // (a contributor and another's draft) is not found, in the trash or not. An entry of a collection hidden from the caller
    // is an unknown id.
    const known = { public: e.cpublic === 1 };
    if (readsAsUnknown(ctx, e.cname, known)) throw notInTrash(id);
    assertRoleIn(ctx, e.cname, known);
    if (isStaff(roleIn(ctx, e.cname)) && !canRead(ctx, { name: e.cname, public: e.cpublic === 1 }, readFacts(e))) {
      throw entryNotFound(e.cname, id);
    }
  }
  if (!found?.trashed) throw notInTrash(id);

  if (kind === "entry") {
    const e = found.entry!;
    assertCanTrash(ctx, { status: e.status, createdBy: e.created_by }, e.cname);
    if (e.c_deleted) {
      throw new FemtoError("conflict", `Parent collection "${e.cname}" is in the trash`, {
        hint: `Restore collection ${e.cname} first (an admin restores collections).`,
      });
    }
    if (e.ckind === "single" && await ctx.db.prepare("SELECT 1 AS x FROM entries WHERE collection_id = ? AND deleted_at IS NULL").bind(e.collection_id).first()) {
      throw new FemtoError("conflict", `Single collection "${e.cname}" already has another entry`, {
        hint: "Move the current entry to the trash, then restore this one.",
      });
    }
    // A ledger line coming back puts its amount into its group: the batch ends with the balance assertion, and the guard
    // that the definition is still the one read here. A line the ledger cannot count (no group, not an integer) stays out.
    const fields = JSON.parse(e.cfields) as FieldDef[];
    const data = JSON.parse(e.data) as Record<string, unknown>;
    const refused = restoreRefusal(fields, data);
    if (refused) throw refused;
    const l = ledgerOf(fields);
    const after = l && lineOf(l, data);
    let results: D1Result[];
    try {
      results = await ctx.db.batch([
        ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE id = ? AND status = ? AND deleted_at IS NOT NULL")
          .bind(id, e.status),
        ...logSelect(ctx, ENTRY_LOGGED("entry.restore"), [id]),
        bumpPublicSeq(ctx.db),
        ...(l && after ? [balanceAssertion(ctx.db, e.collection_id, l, [after.group])] : []),
        definitionGuard(ctx.db, e.collection_id, e.ckind, e.cfields),
      ]);
    } catch (err) {
      if (isDefinitionChanged(err)) throw collectionChangedWhileSaving(e.cname);
      if (l && after && isBalanceFailure(err)) {
        throw await balanceRefusal(ctx, { id: e.collection_id, name: e.cname }, l, [{ before: null, after }], ledgerReadable(ctx, { name: e.cname, public: e.cpublic === 1 }));
      }
      throw err;
    }
    if (results[0]!.meta.changes === 0) throw changedWhileSaving();
  } else if (kind === "media") {
    const contributor = !canChangeMediaOf(ctx, found.collection ?? null);
    if (contributor) {
      if ((await notOwn(ctx, [id])).length) {
        throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} can restore only media it uploaded (not ${id})`, { hint: askEditor(ctx) });
      }
      const use = await ctx.db.prepare(`SELECT e.id, e.slug, c.name, e.status, e.created_by ${inUseFrom([id])} LIMIT 1`)
        .first<{ id: string; slug: string | null; name: string; status: Status; created_by: string | null }>();
      if (use) {
        // Named only where the caller is staff and may read the entry: a reader does not see drafts or trashed entries.
        const by = !isStaff(roleIn(ctx, use.name)) ? "an entry in another collection"
          : holderReadable(ctx, use.name)({ status: use.status, createdBy: use.created_by }) ? `${use.name}/${use.slug ?? use.id}`
          : "an entry you cannot read";
        throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} can restore only media no entry uses (${id} is used by ${by})`, {
          hint: askEditor(ctx),
        });
      }
    }
    const [res] = await ctx.db.batch([
      ctx.db.prepare(`UPDATE media SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL${contributor ? ` AND NOT EXISTS (SELECT 1 ${inUseFrom([id])})` : ""}`).bind(id),
      ...logSelect(ctx, `SELECT 'media.restore', 'media', id, collection, ${MEDIA_LABEL}, NULL FROM media WHERE id = ? AND changes() = 1`, [id]),
    ]);
    if (contributor && res!.meta.changes === 0) throw changedWhileSaving();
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
 * Same effect as trashCollection on every live collection plus trashMedia on every live media row: entries
 * go with their collection (trashed_with), entries already in the trash keep their own deleted_at.
 * Entries first, while their collections are still live.
 */
function trashAllStatements(ctx: Ctx): D1PreparedStatement[] {
  const now = ctx.now().toISOString();
  return [
    ctx.db
      .prepare(
        "UPDATE entries SET deleted_at = ?, trashed_with = collection_id WHERE deleted_at IS NULL " +
          "AND collection_id IN (SELECT id FROM collections WHERE deleted_at IS NULL)",
      )
      .bind(now),
    ctx.db.prepare("UPDATE collections SET deleted_at = ? WHERE deleted_at IS NULL").bind(now),
    ctx.db.prepare("UPDATE media SET deleted_at = ?, link_seq = link_seq + 1 WHERE deleted_at IS NULL").bind(now),
    bumpPublicSeq(ctx.db), // trash moves no updated_at (see webhook.ts)
  ];
}

/**
 * Moves every live collection (with its entries) and media to the trash, and aborts every unfinished upload session.
 * `trashed` counts what listTrash gains.
 */
export async function resetSite(ctx: Ctx): Promise<{ trashed: number }> {
  requireAdmin(ctx);
  // Unfinished uploads go too: their parts would otherwise hold R2 space (and keep destroy from deleting the bucket).
  await dropAllUploads(ctx);
  let results: D1Result[];
  try {
    results = await ctx.db.batch([
      ctx.db.prepare("SELECT COUNT(*) AS n FROM collections WHERE deleted_at IS NULL"),
      ctx.db.prepare("SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL"),
      // Before the trash statements, and only when something moves.
      ...logSelect(
        ctx,
        "SELECT 'site.reset', 'site', NULL, NULL, NULL, json_object('collections', c, 'media', m) FROM (SELECT " +
          "(SELECT COUNT(*) FROM collections WHERE deleted_at IS NULL) AS c, (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL) AS m) " +
          "WHERE c + m > 0",
        [],
      ),
      ...trashAllStatements(ctx),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  const [collections, media] = results;
  return { trashed: (collections.results[0] as { n: number }).n + (media.results[0] as { n: number }).n };
}

/** Deletes everything in the trash (manager or admin; no confirmation: the trash is the undo of everything before it). `deleted` counts the items listTrash shows (a collection's own entries are part of it). */
export async function emptyTrash(ctx: Ctx): Promise<{ deleted: number }> {
  requireManager(ctx);
  const items = await listTrash(ctx);
  // A trashed collection's files are closed, so listTrash does not show them, yet they go with it: taken unfiltered.
  const { results: owned } = await ctx.db
    .prepare("SELECT id FROM media WHERE collection IN (SELECT name FROM collections WHERE deleted_at IS NOT NULL)").all<{ id: string }>();
  const mediaIds = [...new Set([...items.filter((i) => i.type === "media").map((i) => i.id), ...owned.map((r) => r.id)])];
  // Every stored object of these items, read from their version rows before the rows go (see mediaObjectKeys).
  await deleteObjects(ctx, await mediaObjectKeys(ctx, mediaIds));
  const gone = "deleted_at IS NOT NULL OR collection_id IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)";
  const ids = JSON.stringify(mediaIds);
  // The media read above, still in the trash or of a still-trashed collection when the batch runs: a collection restored
  // in between keeps its files' rows (with the collection's rows, so they stay consistent). Run before the collections go.
  const mediaGone = "SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND " +
    "(deleted_at IS NOT NULL OR collection IN (SELECT name FROM collections WHERE deleted_at IS NOT NULL))";
  try {
    await ctx.db.batch([
      // One row per item deleted for good, written before the rows go (the batch is all or nothing).
      ...logSelect(ctx,
        `SELECT 'trash.empty', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
          `WHERE e.id IN (SELECT id FROM entries WHERE ${gone})`, []),
      ...logSelect(ctx, "SELECT 'trash.empty', 'collection', id, name, name, NULL FROM collections WHERE deleted_at IS NOT NULL", []),
      ...logSelect(ctx, `SELECT 'trash.empty', 'media', id, collection, ${MEDIA_LABEL}, NULL FROM media WHERE id IN (${mediaGone})`, [ids]),
      ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (${mediaGone})`).bind(ids),
      ctx.db.prepare(`DELETE FROM media WHERE id IN (${mediaGone})`).bind(ids),
      ctx.db.prepare(`DELETE FROM entry_revisions WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entries WHERE ${gone}`),
      ctx.db.prepare("DELETE FROM collections WHERE deleted_at IS NOT NULL"),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  await syncIndexes(ctx.db); // a purged collection may have been the last to need an index
  return { deleted: items.length };
}
