import { assertStaff } from "./access";
import { getCollectionRow, settleHidden } from "./collections";
import type { Ctx } from "./context";
import { canRead, readFacts, type EntryRow } from "./entries";
import { collectionNotFound, entryNotFound, FemtoError } from "./errors";
import { newId } from "./ids";
import { missingToWrite, roleIn } from "./role-table";
import { isStaff } from "./roles";
import type { Collection, Status } from "./types";
import { nameOf, userNames } from "./users";
import type { Change } from "./write-plan";

export interface RevisionSummary {
  id: string; replacedAt: string;
  /** Current names of the user who wrote this content and of the user whose save replaced it (null when unknown). */
  authoredBy: string | null; replacedBy: string | null;
  /** The reason the replacing save gave (null: none). The reason for the current version is in the activity log. */
  message: string | null;
  status: Status; slug: string | null; title: string;
}

export type Revision = RevisionSummary & {
  entryId: string; data: Record<string, unknown>; publishedAt: string | null; unpublishAt: string | null;
};

export interface RevisionRow {
  id: string; entry_id: string; slug: string | null; status: Status; data: string; published_at: string | null;
  unpublish_at: string | null; authored_by: string | null; replaced_by: string | null; message: string | null; replaced_at: string;
}

/** Newest revisions kept per entry; each author's newest revision is kept on top of these. */
const KEEP = 20;

/**
 * Whether two JSON values are equal, object key order ignored: what comparing their key-sorted JSON texts gave, without
 * building them. A key whose value is undefined counts as absent, as JSON.stringify leaves it out.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameJson(v ?? null, b[i] ?? null));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra).filter((k) => ra[k] !== undefined);
  const kb = Object.keys(rb).filter((k) => rb[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(rb, k) && sameJson(ra[k], rb[k]));
}

/** Whether saving `next` over `before` leaves the content (data, slug, status, publishedAt, unpublishAt) as it is. */
export function sameContent(before: Pick<EntryRow, "slug" | "status" | "published_at" | "unpublish_at" | "data">, next: Change): boolean {
  return before.slug === next.slug && before.status === next.status && before.published_at === next.publishedAt &&
    before.unpublish_at === next.unpublishAt && sameJson(JSON.parse(before.data), next.data);
}

/**
 * Keeps the stored row as a revision when `next` changes the content of `before`: the INSERT, then the pruning DELETE.
 * Run them in the batch that saves `next`, ahead of its UPDATE. The INSERT carries the UPDATE's guard (the row is still
 * `before`: status, trash state and content), so a save that loses a race (its UPDATE changes nothing) leaves no
 * revision either. `prune: false` leaves out the pruning DELETE (the caller prunes many entries in one statement).
 * `changed`: the caller's own sameContent answer (not compared again). `asserted: true` (batch writes only): the UPDATE is
 * followed by an assertion that fails, and so rolls back, the whole D1 batch when it changed no row; the INSERT then
 * needs no guard of its own, and copies the row by id.
 */
export function revisionStatements(
  ctx: Ctx, before: EntryRow, next: Change, guard: { sql: string; binds: unknown[] } | null = null,
  opts?: { prune?: boolean; changed?: boolean; asserted?: boolean },
): D1PreparedStatement[] {
  if (opts?.changed === undefined ? sameContent(before, next) : !opts.changed) return [];
  const prune = opts?.prune === false ? [] : [pruneStatement(ctx, [before.id])];
  if (opts?.asserted) {
    // No guard: this depends on the assertion after the UPDATE. A row that changed since it was read makes the UPDATE
    // change nothing, the assertion fail, and D1 undo this INSERT with the rest of the batch.
    return [
      ctx.db
        .prepare(
          "INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, unpublish_at, authored_by, replaced_by, message, replaced_at) " +
            "SELECT ?, id, slug, status, data, published_at, unpublish_at, updated_by, ?, ?, ? FROM entries WHERE id = ?",
        )
        .bind(newId("r"), ctx.user?.id ?? null, ctx.message ?? null, ctx.now().toISOString(), before.id),
      ...prune,
    ];
  }
  return [
    // Copies the row as it is inside the batch, before the UPDATE.
    ctx.db
      .prepare(
        "INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, unpublish_at, authored_by, replaced_by, message, replaced_at) " +
          "SELECT ?, id, slug, status, data, published_at, unpublish_at, updated_by, ?, ?, ? " +
          "FROM entries WHERE id = ? AND status = ? AND deleted_at IS ? AND data = ? AND slug IS ? AND published_at IS ? AND unpublish_at IS ?" +
          (guard ? ` AND ${guard.sql}` : ""),
      )
      .bind(
        newId("r"), ctx.user?.id ?? null, ctx.message ?? null, ctx.now().toISOString(),
        before.id, before.status, before.deleted_at, before.data, before.slug, before.published_at, before.unpublish_at,
        ...(guard?.binds ?? []),
      ),
    ...prune,
  ];
}

/**
 * Prunes the revisions of `entryIds` (one statement however many there are): per entry, keep the newest KEEP plus the
 * newest of each author (NULL counts as one author; user ids are never empty). Run it in the batch that adds revisions.
 *
 * Newest means latest `replaced_at`, then latest rowid, the order of the (entry_id, replaced_at) index, so nothing is sorted.
 * `cut` is each entry's newest revision outside the newest KEEP, found by stepping KEEP rows down the index: an entry with
 * KEEP revisions or fewer has none and costs only those steps. The rows from `cut` down are deleted when a newer row has
 * the same author. Rows read, measured locally: 3 / 9 / 24 / 50 / 102 for 0 / 5 / 20 / 21 / 25 revisions, where ranking
 * every revision with window functions read 2 / 56 / 193 / 202 / 241.
 */
export function pruneStatement(ctx: Ctx, entryIds: string[]): D1PreparedStatement {
  return ctx.db
    .prepare(
      "WITH cut AS MATERIALIZED (SELECT j.value AS entry_id, (SELECT rowid FROM entry_revisions WHERE entry_id = j.value " +
        "ORDER BY replaced_at DESC, rowid DESC LIMIT 1 OFFSET ?) AS rid FROM json_each(?) AS j) " +
        "DELETE FROM entry_revisions WHERE rowid IN (SELECT r.rowid FROM cut JOIN entry_revisions AS c ON c.rowid = cut.rid " +
        "JOIN entry_revisions AS r ON r.entry_id = cut.entry_id AND r.replaced_at <= c.replaced_at " +
        "WHERE (r.replaced_at < c.replaced_at OR r.rowid <= c.rowid) AND EXISTS (SELECT 1 FROM entry_revisions AS x " +
        "WHERE x.entry_id = r.entry_id AND x.replaced_at >= r.replaced_at AND x.authored_by IS r.authored_by " +
        "AND (x.replaced_at > r.replaced_at OR x.rowid > r.rowid)))",
    )
    .bind(KEEP, JSON.stringify(entryIds));
}

/** The `title` value when it is a non-empty string, else the slug, else the entry id (feeds and the trash list use it too). */
export function entryTitle(data: Record<string, unknown>, slug: string | null, id: string): string {
  const v = data.title;
  return typeof v === "string" && v !== "" ? v : (slug ?? id);
}

/** The entry by id or slug, trash included (revisions of a trashed entry can be read). Throws not_found. */
export async function entryRowWithTrash(ctx: Ctx, c: Collection, idOrSlug: string): Promise<EntryRow> {
  const row = await ctx.db
    .prepare("SELECT * FROM entries WHERE collection_id = ? AND (id = ? OR slug = ?)")
    .bind(c.id, idOrSlug, idOrSlug).first<EntryRow>();
  if (!row) {
    throw entryNotFound(c.name, idOrSlug);
  }
  return row;
}

/** A revision of this entry. One that belongs to another entry is not found, like one that does not exist. */
export async function revisionRow(ctx: Ctx, entry: EntryRow, revisionId: string): Promise<RevisionRow> {
  const rev = await ctx.db
    .prepare("SELECT * FROM entry_revisions WHERE id = ? AND entry_id = ?")
    .bind(revisionId, entry.id).first<RevisionRow>();
  if (!rev) {
    throw new FemtoError("not_found", `Revision "${revisionId}" not found for entry "${entry.id}"`, {
      hint: "See the entry's revisions with entries revisions <collection> <id>, or list_revisions over MCP.",
    });
  }
  return rev;
}

function toSummary(c: Collection, r: RevisionRow, names: Map<string, string>): RevisionSummary {
  return {
    id: r.id, replacedAt: r.replaced_at, authoredBy: nameOf(names, r.authored_by), replacedBy: nameOf(names, r.replaced_by),
    message: r.message, status: r.status,
    slug: r.slug, title: entryTitle(JSON.parse(r.data) as Record<string, unknown>, r.slug, r.entry_id),
  };
}

/**
 * The entry whose revisions are read, with its collection: staff only, and only where the caller's role is staff (elsewhere
 * the entry is not found, as a visitor or a reader finds no drafts), and only an entry the caller can read (canRead: a
 * contributor finds no draft of another), live or in the trash.
 */
async function revisionsTarget(ctx: Ctx, collection: string, idOrSlug: string): Promise<{ c: Collection; entry: EntryRow }> {
  assertStaff(ctx);
  // A hidden collection answers as an unknown name: missing where "*" would let that name through, else not found below.
  await settleHidden(ctx, collection);
  if (missingToWrite(ctx, collection)) throw collectionNotFound(collection);
  if (!isStaff(roleIn(ctx, collection))) throw entryNotFound(collection, idOrSlug);
  const c = await getCollectionRow(ctx, collection);
  const entry = await entryRowWithTrash(ctx, c, idOrSlug);
  if (!canRead(ctx, c, readFacts(entry))) throw entryNotFound(c.name, idOrSlug);
  return { c, entry };
}

/** Staff only. Newest first; an entry in the trash has its revisions listed too. */
export async function listRevisions(ctx: Ctx, collection: string, idOrSlug: string): Promise<RevisionSummary[]> {
  const { c, entry } = await revisionsTarget(ctx, collection, idOrSlug);
  const { results } = await ctx.db
    .prepare("SELECT * FROM entry_revisions WHERE entry_id = ? ORDER BY replaced_at DESC, rowid DESC")
    .bind(entry.id).all<RevisionRow>();
  const names = await userNames(ctx, results.flatMap((r) => [r.authored_by, r.replaced_by]));
  return results.map((r) => toSummary(c, r, names));
}

export async function getRevision(ctx: Ctx, collection: string, idOrSlug: string, revisionId: string): Promise<Revision> {
  const { c, entry } = await revisionsTarget(ctx, collection, idOrSlug);
  const rev = await revisionRow(ctx, entry, revisionId);
  return {
    ...toSummary(c, rev, await userNames(ctx, [rev.authored_by, rev.replaced_by])), entryId: rev.entry_id, data: JSON.parse(rev.data) as Record<string, unknown>,
    publishedAt: rev.published_at, unpublishAt: rev.unpublish_at,
  };
}
