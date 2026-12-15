import { assertStaff } from "./access";
import { listCollections } from "./collections";
import { requireAdmin, type Ctx } from "./context";
import { isObject, MEDIA_ID_RE } from "./ids";
import { cleanExpiredUploads } from "./media-upload";
import type { FieldDef } from "./types";

/**
 * Media younger than this (1 hour) is never pruned, so an upload made just before its entry is created is safe, and the
 * files of a failed import can be pruned the same day.
 */
export const PRUNE_MIN_AGE_MS = 3_600_000;
/** 80 % of R2's 10 GB free storage (10 GB as the CLI counts it: 10,000,000,000 bytes). */
export const STORAGE_WARNING_BYTES = 8_000_000_000;

export interface PruneItem { id: string; filename: string; size: number; createdAt: string }
export interface PruneResult { applied: boolean; items: PruneItem[]; count: number; bytes: number }

interface Bucket { count: number; bytes: number }
export interface Usage {
  database: { bytes: number | null };
  /**
   * `count` is items; `bytes` is everything stored: every kept version of each item (in the item's bucket; versions that
   * share an object count it once) and the declared size of unfinished upload sessions (`uploads`). `recent` is live
   * media that no entry uses and is less than 1 hour old (`PRUNE_MIN_AGE_MS`), so prune skips it.
   */
  media: Bucket & { inUse: Bucket; unused: Bucket; recent: Bucket; trashed: Bucket; uploads: Bucket };
  /** Media storage is at 80 % or more of R2's 10 GB free storage. */
  storageWarning: boolean;
  entries: { count: number; drafts: number; trashed: number; revisions: number };
  /** Image fields that hold a file that is not an image (saving or publishing those entries fails until the field becomes a file field). */
  imageFieldIssues: ImageFieldIssue[];
}

export interface ImageFieldIssue { collection: string; entry: string; field: string; mediaId: string; mimeType: string }

interface PruneRow { id: string; filename: string; size: number; created_at: string }

const cutoff = (ctx: Ctx) => new Date(ctx.now().getTime() - PRUNE_MIN_AGE_MS).toISOString();

/**
 * Every place stored text holds the media id format (m_ and 12 of [0-9a-z]), overlaps included: a zero-width match, so
 * a longer token cannot swallow the start of a real id. Ids are compared whole, so another id that shares the first
 * characters is never taken for this one; text that only contains an id (xm_…) counts, as it did, which can keep a
 * file but never prunes one in use.
 */
const MEDIA_ID_IN_TEXT = /(?=(m_[0-9a-z]{12}))/g;
const PAGE = 500;

/** The entries that count as users (alias `e`): all of them, or only live ones in live collections with `ignoreTrashed`. */
const counted = (ignoreTrashed: boolean) =>
  ignoreTrashed ? "e.deleted_at IS NULL AND e.collection_id NOT IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)" : "1";

/**
 * The one rule for "in use", shared by the prune list and usage: the media ids that a counted entry's stored data, or
 * one of its kept revisions, mentions anywhere (image field, image in a list, a Markdown link), so restoring a revision
 * never meets media that prune took away. Revisions are bounded (KEEP per entry plus one per author). One pass over
 * the rows, a page at a time, collecting the ids here: a query per media row would read every revision again.
 * `media delete` asks a different question (will a page break) and counts only live entries: see trashMediaMany.
 */
async function usedMediaIds(ctx: Ctx, ignoreTrashed: boolean): Promise<Set<string>> {
  const used = new Set<string>();
  const where = counted(ignoreTrashed);
  for (const sql of [
    `SELECT e.rowid AS k, e.data AS data FROM entries e WHERE e.rowid > ? AND ${where} ORDER BY e.rowid LIMIT ?`,
    `SELECT r.rowid AS k, r.data AS data FROM entry_revisions r JOIN entries e ON e.id = r.entry_id WHERE r.rowid > ? AND ${where} ORDER BY r.rowid LIMIT ?`,
  ]) {
    for (let after = 0; ;) {
      const { results } = await ctx.db.prepare(sql).bind(after, PAGE).all<{ k: number; data: string }>();
      for (const r of results) for (const m of r.data.matchAll(MEDIA_ID_IN_TEXT)) used.add(m[1]);
      if (results.length < PAGE) break;
      after = results[results.length - 1].k;
    }
  }
  return used;
}

/**
 * apply's check at the moment it moves (alias `m`): an entry's data mentions the media now. Revisions need no second
 * look: a revision is a copy of earlier entry data, so a new one mentions only media its entry already did.
 */
const usedByEntryNow = (ignoreTrashed: boolean) =>
  `EXISTS (SELECT 1 FROM entries e WHERE instr(e.data, m.id) > 0 AND ${counted(ignoreTrashed)})`;

const byAge = (a: PruneRow, b: PruneRow) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at < b.created_at ? -1 : 1);

/**
 * Finds live media that no entry uses and is at least 1 hour old. With `apply` it checks again at that moment and
 * moves what is unused then to the trash, in one statement, so media an entry started using in between stays.
 */
export async function pruneMedia(ctx: Ctx, opts: { apply?: boolean; ignoreTrashed?: boolean }): Promise<PruneResult> {
  requireAdmin(ctx);
  const apply = opts.apply === true;
  const ignoreTrashed = opts.ignoreTrashed === true;
  const at = cutoff(ctx);
  const used = await usedMediaIds(ctx, ignoreTrashed);
  const { results: live } = await ctx.db
    .prepare("SELECT id, filename, size, created_at FROM media WHERE deleted_at IS NULL AND created_at <= ?")
    .bind(at).all<PruneRow>();
  let rows = live.filter((r) => !used.has(r.id));
  if (apply && rows.length) {
    rows = (await ctx.db
      .prepare(
        "UPDATE media SET deleted_at = ? WHERE id IN (SELECT m.id FROM media m WHERE m.id IN (SELECT value FROM json_each(?)) " +
          `AND m.deleted_at IS NULL AND m.created_at <= ? AND NOT ${usedByEntryNow(ignoreTrashed)}) RETURNING id, filename, size, created_at`,
      )
      .bind(ctx.now().toISOString(), JSON.stringify(rows.map((r) => r.id)), at).all<PruneRow>()).results;
  }
  const items = [...rows].sort(byAge).map((r) => ({ id: r.id, filename: r.filename, size: r.size, createdAt: r.created_at }));
  return { applied: apply, items, count: items.length, bytes: items.reduce((n, i) => n + i.size, 0) };
}

/** The media ids held by image fields among `fields` (list items and `multiple` arrays included), with the path inside the entry data. */
function imageValues(fields: FieldDef[], data: Record<string, unknown>, prefix: string, into: { field: string; mediaId: string }[]): void {
  for (const f of fields) {
    const v = Object.hasOwn(data, f.name) ? data[f.name] : undefined;
    const at = `${prefix}${f.name}`;
    if (f.type === "image") {
      (Array.isArray(v) ? v : [v]).forEach((x, i) => {
        if (typeof x === "string" && MEDIA_ID_RE.test(x)) into.push({ field: Array.isArray(v) ? `${at}[${i}]` : at, mediaId: x });
      });
    } else if (f.type === "list" && Array.isArray(v)) {
      v.forEach((item, i) => { if (isObject(item)) imageValues(f.fields ?? [], item, `${at}[${i}].`, into); });
    }
  }
}

const hasImageField = (fields: FieldDef[]): boolean => fields.some((f) => f.type === "image" || (f.type === "list" && hasImageField(f.fields ?? [])));

/**
 * Image fields of live entries that hold live media which is not an image. Entries in the trash and revisions are not
 * looked at: the type rule is checked when an entry is saved, published or restored.
 */
export async function imageFieldIssues(ctx: Ctx): Promise<ImageFieldIssue[]> {
  assertStaff(ctx);
  const issues: ImageFieldIssue[] = [];
  for (const c of (await listCollections(ctx)).filter((x) => hasImageField(x.fields))) {
    for (let after = 0; ;) {
      const { results } = await ctx.db
        .prepare("SELECT rowid AS k, id, data FROM entries WHERE collection_id = ? AND deleted_at IS NULL AND rowid > ? ORDER BY rowid LIMIT ?")
        .bind(c.id, after, PAGE).all<{ k: number; id: string; data: string }>();
      const found: { entry: string; field: string; mediaId: string }[] = [];
      for (const r of results) {
        const values: { field: string; mediaId: string }[] = [];
        imageValues(c.fields, JSON.parse(r.data) as Record<string, unknown>, "", values);
        for (const v of values) found.push({ entry: r.id, ...v });
      }
      if (found.length) {
        const { results: media } = await ctx.db
          .prepare("SELECT id, mime_type FROM media WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify([...new Set(found.map((v) => v.mediaId))])).all<{ id: string; mime_type: string }>();
        const mime = new Map(media.map((m) => [m.id, m.mime_type]));
        for (const v of found) {
          const mimeType = mime.get(v.mediaId);
          if (mimeType !== undefined && !mimeType.startsWith("image/")) issues.push({ collection: c.name, ...v, mimeType });
        }
      }
      if (results.length < PAGE) break;
      after = results[results.length - 1].k;
    }
  }
  return issues;
}

/** Sizes of the database, media and entries. `unused` is exactly what `pruneMedia` (default options) would list. */
export async function getUsage(ctx: Ctx): Promise<Usage> {
  assertStaff(ctx);
  await cleanExpiredUploads(ctx);
  const used = await usedMediaIds(ctx, false);
  const at = cutoff(ctx);
  const [media, uploads, entries, revisions] = await ctx.db.batch([
    // An item an older Worker wrote has no version row: its size is the row's.
    ctx.db.prepare(
      "SELECT m.id, COALESCE(v.bytes, m.size) AS size, m.created_at, m.deleted_at FROM media m LEFT JOIN " +
        "(SELECT media_id, SUM(size) AS bytes FROM (SELECT DISTINCT media_id, r2_key, size FROM media_versions) GROUP BY media_id) v " +
        "ON v.media_id = m.id",
    ),
    // Live sessions only: an expired one can no longer complete (and is cleaned up a batch at a time).
    ctx.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM media_uploads WHERE expires_at > ?").bind(ctx.now().toISOString()),
    ctx.db.prepare(
      "SELECT COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS count, " +
      "COUNT(CASE WHEN deleted_at IS NULL AND status = 'draft' THEN 1 END) AS drafts, " +
      "COUNT(CASE WHEN deleted_at IS NOT NULL THEN 1 END) AS trashed FROM entries",
    ),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM entry_revisions"),
  ]);
  const b: Record<"inUse" | "unused" | "recent" | "trashed", Bucket> = { inUse: { count: 0, bytes: 0 }, unused: { count: 0, bytes: 0 }, recent: { count: 0, bytes: 0 }, trashed: { count: 0, bytes: 0 } };
  for (const m of media.results as { id: string; size: number; created_at: string; deleted_at: string | null }[]) {
    const k = m.deleted_at !== null ? b.trashed : used.has(m.id) ? b.inUse : m.created_at <= at ? b.unused : b.recent;
    k.count++;
    k.bytes += m.size;
  }
  const parts = [b.inUse, b.unused, b.recent, b.trashed];
  const pending = uploads.results[0] as Bucket;
  const bytes = parts.reduce((n, x) => n + x.bytes, 0) + pending.bytes;
  const size = revisions.meta.size_after;
  return {
    database: { bytes: typeof size === "number" ? size : null },
    media: { count: parts.reduce((n, x) => n + x.count, 0), bytes, ...b, uploads: pending },
    storageWarning: bytes >= STORAGE_WARNING_BYTES,
    entries: { ...(entries.results[0] as { count: number; drafts: number; trashed: number }), revisions: (revisions.results[0] as { n: number }).n },
    imageFieldIssues: await imageFieldIssues(ctx),
  };
}
