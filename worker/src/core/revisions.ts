import { assertMember } from "./access";
import { getCollectionRow } from "./collections";
import type { Ctx } from "./context";
import type { Change, EntryRow } from "./entries";
import { FemtoError } from "./errors";
import { newId } from "./ids";
import type { Collection, FieldDef, Status } from "./types";

export interface RevisionSummary {
  id: string; replacedAt: string; authoredBy: string | null; replacedBy: string | null; status: Status;
  slug: string | null; title: string;
}

export type Revision = RevisionSummary & { entryId: string; data: Record<string, unknown>; publishedAt: string | null };

export interface RevisionRow {
  id: string; entry_id: string; slug: string | null; status: Status; data: string; published_at: string | null;
  authored_by: string | null; replaced_by: string | null; replaced_at: string;
}

/** Newest revisions kept per entry; each author's newest revision is kept on top of these. */
const KEEP = 20;

// JSON with object keys sorted, so two objects with the same content compare equal whatever their key order.
const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
};

/** Whether saving `next` over `before` leaves the content (data, slug, status, publishedAt) as it is. */
export function sameContent(before: Pick<EntryRow, "slug" | "status" | "published_at" | "data">, next: Change): boolean {
  return before.slug === next.slug && before.status === next.status && before.published_at === next.publishedAt &&
    JSON.stringify(canonical(JSON.parse(before.data))) === JSON.stringify(canonical(next.data));
}

/**
 * Keeps the stored row as a revision when `next` changes the content of `before`: the INSERT, then the pruning DELETE.
 * Run them in the batch that saves `next`, ahead of its UPDATE. The INSERT carries the UPDATE's guard (the row is still
 * `before`: status, trash state and content), so a save that loses a race (its UPDATE changes nothing) leaves no
 * revision either.
 */
export function revisionStatements(ctx: Ctx, before: EntryRow, next: Change): D1PreparedStatement[] {
  if (sameContent(before, next)) return [];
  return [
    // Copies the row as it is inside the batch, before the UPDATE.
    ctx.db
      .prepare(
        "INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, authored_by, replaced_by, replaced_at) " +
          "SELECT ?, id, slug, status, data, published_at, updated_by, ?, ? " +
          "FROM entries WHERE id = ? AND status = ? AND deleted_at IS ? AND data = ? AND slug IS ? AND published_at IS ?",
      )
      .bind(
        newId("r"), ctx.key?.name ?? null, ctx.now().toISOString(),
        before.id, before.status, before.deleted_at, before.data, before.slug, before.published_at,
      ),
    pruneStatement(ctx, [before.id]),
  ];
}

/**
 * Prunes the revisions of `entryIds` (one statement however many there are): per entry, keep the newest KEEP plus the
 * newest of each author (NULL counts as one author; key names are never empty). Run it in the batch that adds revisions.
 */
export function pruneStatement(ctx: Ctx, entryIds: string[]): D1PreparedStatement {
  const ids = JSON.stringify(entryIds);
  return ctx.db
    .prepare(
      "DELETE FROM entry_revisions WHERE entry_id IN (SELECT value FROM json_each(?)) AND rowid NOT IN (" +
        "SELECT rid FROM (SELECT rowid AS rid, " +
        "ROW_NUMBER() OVER (PARTITION BY entry_id ORDER BY replaced_at DESC, rowid DESC) AS n, " +
        "ROW_NUMBER() OVER (PARTITION BY entry_id, COALESCE(authored_by, '') ORDER BY replaced_at DESC, rowid DESC) AS a " +
        "FROM entry_revisions WHERE entry_id IN (SELECT value FROM json_each(?))) WHERE n <= ? OR a = 1)",
    )
    .bind(ids, ids, KEEP);
}

/**
 * For import: copies stored entry rows as revisions, many per statement. Bind one JSON array of
 * `{ rid, id, by, at }` (revision id, entry id, replaced_by, replaced_at); each entry's row is copied as it is inside
 * the batch, so put it ahead of the statements that overwrite the entries.
 */
export const COPY_ROWS_AS_REVISIONS =
  "INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, authored_by, replaced_by, replaced_at) " +
  "SELECT json_extract(j.value, '$.rid'), e.id, e.slug, e.status, e.data, e.published_at, e.updated_by, " +
  "json_extract(j.value, '$.by'), json_extract(j.value, '$.at') " +
  "FROM json_each(?) j JOIN entries e ON e.id = json_extract(j.value, '$.id')";

/** First `text` field with a non-empty string value, else the slug, else the entry id (the trash list uses it too). */
export function entryTitle(fields: FieldDef[], data: Record<string, unknown>, slug: string | null, id: string): string {
  const first = fields.find((f) => f.type === "text");
  const v = first ? data[first.name] : undefined;
  return typeof v === "string" && v !== "" ? v : (slug ?? id);
}

/** The entry by id or slug, trash included (revisions of a trashed entry can be read). Throws not_found. */
export async function entryRowWithTrash(ctx: Ctx, c: Collection, idOrSlug: string): Promise<EntryRow> {
  const row = await ctx.db
    .prepare("SELECT * FROM entries WHERE collection_id = ? AND (id = ? OR slug = ?)")
    .bind(c.id, idOrSlug, idOrSlug).first<EntryRow>();
  if (!row) {
    throw new FemtoError("not_found", `Entry "${idOrSlug}" not found in collection "${c.name}"`, {
      hint: "Call list_entries to see the existing entries.",
    });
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
      hint: "Call list_revisions to see the entry's revisions.",
    });
  }
  return rev;
}

function toSummary(c: Collection, r: RevisionRow): RevisionSummary {
  return {
    id: r.id, replacedAt: r.replaced_at, authoredBy: r.authored_by, replacedBy: r.replaced_by, status: r.status,
    slug: r.slug, title: entryTitle(c.fields, JSON.parse(r.data) as Record<string, unknown>, r.slug, r.entry_id),
  };
}

/** Admin and members only. Newest first; an entry in the trash has its revisions listed too. */
export async function listRevisions(ctx: Ctx, collection: string, idOrSlug: string): Promise<RevisionSummary[]> {
  assertMember(ctx);
  const c = await getCollectionRow(ctx, collection);
  const entry = await entryRowWithTrash(ctx, c, idOrSlug);
  const { results } = await ctx.db
    .prepare("SELECT * FROM entry_revisions WHERE entry_id = ? ORDER BY replaced_at DESC, rowid DESC")
    .bind(entry.id).all<RevisionRow>();
  return results.map((r) => toSummary(c, r));
}

export async function getRevision(ctx: Ctx, collection: string, idOrSlug: string, revisionId: string): Promise<Revision> {
  assertMember(ctx);
  const c = await getCollectionRow(ctx, collection);
  const rev = await revisionRow(ctx, await entryRowWithTrash(ctx, c, idOrSlug), revisionId);
  return {
    ...toSummary(c, rev), entryId: rev.entry_id, data: JSON.parse(rev.data) as Record<string, unknown>,
    publishedAt: rev.published_at,
  };
}
