import { assertStaff } from "./access";
import { listCollections } from "./collections";
import { requireAdmin, type Ctx } from "./context";
import { isObject, MEDIA_ID_RE } from "./ids";
import { cleanExpiredUploads } from "./media-upload";
import type { Collection, FieldDef, Status } from "./types";

/**
 * Media younger than this (1 hour) is never pruned, so an upload made just before its entry is created is safe, and the
 * files of a failed import can be pruned the same day.
 */
export const PRUNE_MIN_AGE_MS = 3_600_000;
/** 80 % of R2's 10 GB free storage (10 GB as the CLI counts it: 10,000,000,000 bytes). */
export const STORAGE_WARNING_BYTES = 8_000_000_000;

/** 80 % of D1's 500 MB limit on Workers Free (Workers Paid allows 10 GB). */
export const DATABASE_WARNING_BYTES = 400_000_000;
/** True when the database size is known and at 80 % or more of the Workers Free limit. */
export const databaseWarning = (bytes: number | null): boolean => bytes !== null && bytes >= DATABASE_WARNING_BYTES;

export interface PruneItem { id: string; filename: string; size: number; createdAt: string }
export interface PruneResult { applied: boolean; items: PruneItem[]; count: number; bytes: number }

interface Bucket { count: number; bytes: number }
export interface Usage {
  database: { bytes: number | null };
  /** The database is at 80 % or more of D1's 500 MB limit on Workers Free (400 MB; Workers Paid allows 10 GB). */
  databaseWarning: boolean;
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
/**
 * Scan pages: the first holds 0.15.0's 500 rows; each next one as many rows of the largest size seen so far as fit in
 * `PAGE_CHARS` characters, 500 to `PAGE_MAX` rows, and at most twice the page before. A scan never uses more statements
 * than 0.15.0's fixed 500. Rows come in rowid order, so a run of small rows followed by large ones still puts up to that
 * page size of large rows into one page: `PAGE_MAX` keeps that page at most 1,000 large rows (0.15.0 read 500).
 */
const FIRST_PAGE = 500;
const PAGE_MIN = 500;
const PAGE_MAX = 1_000;
const PAGE_CHARS = 8_000_000;

/** The page size after a page of `size` rows, when the largest row so far in the scan held `largest` characters of data. */
export function nextPageSize(largest: number, size: number): number {
  return Math.max(PAGE_MIN, Math.min(PAGE_MAX, 2 * size, Math.floor(PAGE_CHARS / largest)));
}

/** The entries that count as users (alias `e`): all of them, or only live ones in live collections with `ignoreTrashed`. */
const counted = (ignoreTrashed: boolean) =>
  ignoreTrashed ? "e.deleted_at IS NULL AND e.collection_id NOT IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)" : "1";

interface ScannedEntry { id: string; collectionId: string; status: Status; deletedAt: string | null; data: string }

/** Reads `sql` (bound to the last rowid and a page size) a page at a time, in rowid order, passing each row to `each`. */
async function scanPages<T extends { k: number; data: string }>(ctx: Ctx, sql: string, each: (row: T) => void): Promise<void> {
  for (let after = 0, size = FIRST_PAGE, largest = 0; ;) {
    const { results } = await ctx.db.prepare(sql).bind(after, size).all<T>();
    for (const r of results) {
      largest = Math.max(largest, r.data.length);
      each(r);
    }
    if (results.length < size) return;
    after = results[results.length - 1].k;
    size = nextPageSize(largest, size);
  }
}

/**
 * The one rule for "in use", shared by the prune list and usage: the media ids that a counted entry's stored data, or
 * one of its kept revisions, mentions anywhere (image field, image in a list, a Markdown link), so restoring a revision
 * never meets media that prune took away. Revisions are bounded (KEEP per entry plus one per author). One pass over
 * the rows, a page at a time, collecting the ids here: a query per media row would read every revision again. `visit`
 * sees every counted entry on the way (usage counts and checks image fields with it); `revisions` is how many revisions
 * were read. Without `ignoreTrashed` every revision counts, so that scan needs no look at its entry.
 * `media delete` asks a different question (will a page break) and counts only live entries: see trashMediaMany.
 */
async function scanForMedia(ctx: Ctx, ignoreTrashed: boolean, visit?: (row: ScannedEntry) => void): Promise<{ used: Set<string>; revisions: number }> {
  const used = new Set<string>();
  const collect = (data: string) => { for (const m of data.matchAll(MEDIA_ID_IN_TEXT)) used.add(m[1]); };
  const where = counted(ignoreTrashed);
  await scanPages<ScannedEntry & { k: number }>(
    ctx,
    "SELECT e.rowid AS k, e.id, e.collection_id AS collectionId, e.status, e.deleted_at AS deletedAt, e.data FROM entries e " +
      `WHERE e.rowid > ? AND ${where} ORDER BY e.rowid LIMIT ?`,
    (r) => { collect(r.data); visit?.(r); },
  );
  let revisions = 0;
  await scanPages<{ k: number; data: string }>(
    ctx,
    ignoreTrashed
      ? `SELECT r.rowid AS k, r.data FROM entry_revisions r JOIN entries e ON e.id = r.entry_id WHERE r.rowid > ? AND ${where} ORDER BY r.rowid LIMIT ?`
      : "SELECT rowid AS k, data FROM entry_revisions WHERE rowid > ? ORDER BY rowid LIMIT ?",
    (r) => { collect(r.data); revisions++; },
  );
  return { used, revisions };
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
  const { used } = await scanForMedia(ctx, ignoreTrashed);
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

/** Sizes of the database, media and entries. `unused` is exactly what `pruneMedia` (default options) would list. */
export async function getUsage(ctx: Ctx): Promise<Usage> {
  assertStaff(ctx);
  await cleanExpiredUploads(ctx);
  // Image fields are checked on live entries of live collections, in name order: the type rule is checked again when
  // an entry is saved, published or restored, so the trash and revisions are not looked at.
  const imaged = new Map<string, { collection: Collection; found: { entry: string; field: string; mediaId: string }[] }>();
  for (const c of await listCollections(ctx)) if (hasImageField(c.fields)) imaged.set(c.id, { collection: c, found: [] });
  const entries = { count: 0, drafts: 0, trashed: 0 };
  const { used, revisions } = await scanForMedia(ctx, false, (e) => {
    if (e.deletedAt !== null) {
      entries.trashed++;
      return;
    }
    entries.count++;
    if (e.status === "draft") entries.drafts++;
    const c = imaged.get(e.collectionId);
    if (!c) return;
    const values: { field: string; mediaId: string }[] = [];
    imageValues(c.collection.fields, JSON.parse(e.data) as Record<string, unknown>, "", values);
    for (const v of values) c.found.push({ entry: e.id, ...v });
  });
  const at = cutoff(ctx);
  const [media, uploads] = await ctx.db.batch([
    // An item an older Worker wrote has no version row: its size is the row's.
    ctx.db.prepare(
      "SELECT m.id, COALESCE(v.bytes, m.size) AS size, m.mime_type, m.created_at, m.deleted_at FROM media m LEFT JOIN " +
        "(SELECT media_id, SUM(size) AS bytes FROM (SELECT DISTINCT media_id, r2_key, size FROM media_versions) GROUP BY media_id) v " +
        "ON v.media_id = m.id",
    ),
    // Live sessions only: an expired one can no longer complete (and is cleaned up a batch at a time).
    ctx.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM media_uploads WHERE expires_at > ?").bind(ctx.now().toISOString()),
  ]);
  const b: Record<"inUse" | "unused" | "recent" | "trashed", Bucket> = { inUse: { count: 0, bytes: 0 }, unused: { count: 0, bytes: 0 }, recent: { count: 0, bytes: 0 }, trashed: { count: 0, bytes: 0 } };
  const mime = new Map<string, string>();
  for (const m of media.results as { id: string; size: number; mime_type: string; created_at: string; deleted_at: string | null }[]) {
    if (m.deleted_at === null) mime.set(m.id, m.mime_type);
    const k = m.deleted_at !== null ? b.trashed : used.has(m.id) ? b.inUse : m.created_at <= at ? b.unused : b.recent;
    k.count++;
    k.bytes += m.size;
  }
  // Live media that is not an image, held by an image field.
  const imageFieldIssues: ImageFieldIssue[] = [];
  for (const { collection, found } of imaged.values()) {
    for (const v of found) {
      const mimeType = mime.get(v.mediaId);
      if (mimeType !== undefined && !mimeType.startsWith("image/")) imageFieldIssues.push({ collection: collection.name, ...v, mimeType });
    }
  }
  const parts = [b.inUse, b.unused, b.recent, b.trashed];
  const pending = uploads.results[0] as Bucket;
  const bytes = parts.reduce((n, x) => n + x.bytes, 0) + pending.bytes;
  const size = media.meta.size_after;
  return {
    database: { bytes: typeof size === "number" ? size : null },
    databaseWarning: databaseWarning(typeof size === "number" ? size : null),
    media: { count: parts.reduce((n, x) => n + x.count, 0), bytes, ...b, uploads: pending },
    storageWarning: bytes >= STORAGE_WARNING_BYTES,
    entries: { ...entries, revisions },
    imageFieldIssues,
  };
}
