import type { Ctx } from "./context";
import type { Change, EntryRow } from "./entries";
import { newId } from "./ids";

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
export function sameContent(before: EntryRow, next: Change): boolean {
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
    // Keep the newest KEEP, plus the newest of each author (NULL counts as one author; key names are never empty).
    ctx.db
      .prepare(
        "DELETE FROM entry_revisions WHERE entry_id = ? AND rowid NOT IN (" +
          "SELECT rid FROM (SELECT rowid AS rid, " +
          "ROW_NUMBER() OVER (ORDER BY replaced_at DESC, rowid DESC) AS n, " +
          "ROW_NUMBER() OVER (PARTITION BY COALESCE(authored_by, '') ORDER BY replaced_at DESC, rowid DESC) AS a " +
          "FROM entry_revisions WHERE entry_id = ?) WHERE n <= ? OR a = 1)",
      )
      .bind(before.id, before.id, KEEP),
  ];
}
