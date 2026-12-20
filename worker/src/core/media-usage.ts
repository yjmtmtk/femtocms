import { assertStaff, canChangeAnyMedia, limitedMediaWho } from "./access";
import { logSelect } from "./activity";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { mediaOpenSql } from "./media-access";
import { cleanExpiredUploads } from "./media-upload";
import { noRecord } from "./message";
import { scopeOf } from "./scope";
import { FORM_UPLOAD_SQL, mediaTrashLogged, sweepOrphanUploads } from "./trash";
import type { Status } from "./types";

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
/** `swept` is the form uploads deleted for good (see sweepOrphanUploads): always `[]` on a dry run. */
export interface PruneResult { applied: boolean; items: PruneItem[]; count: number; bytes: number; swept: string[] }

export interface Bucket { count: number; bytes: number }
export interface Usage {
  database: { bytes: number | null };
  /** The database is at 80 % or more of D1's 500 MB limit on Workers Free (400 MB; Workers Paid allows 10 GB). */
  databaseWarning: boolean;
  /**
   * `count` is items; `bytes` is everything stored: every kept version of each item (in the item's bucket; versions that
   * share an object count it once) and the declared size of unfinished upload sessions (`uploads`). `recent` is live
   * media that no entry uses and is less than 1 hour old (`PRUNE_MIN_AGE_MS`), so prune skips it. `orphans` is live form
   * uploads (private, a submitter's) that no entry uses, of any age: the orphan sweep deletes them, so they are in neither
   * `unused` nor `recent`.
   */
  media: Bucket & { inUse: Bucket; unused: Bucket; recent: Bucket; trashed: Bucket; orphans: Bucket; uploads: Bucket };
  /** Media storage is at 80 % or more of R2's 10 GB free storage. */
  storageWarning: boolean;
  entries: { count: number; drafts: number; trashed: number; revisions: number };
}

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

interface ScannedEntry { status: Status; deletedAt: string | null; data: string }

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
 * The one rule for "in use", shared by the prune list and usage: the media ids that an entry's stored data (trashed
 * entries included), or one of its kept revisions, mentions anywhere (image field, image in a list, a Markdown link), so restoring a revision
 * never meets media that prune took away. Revisions are bounded (KEEP per entry plus one per author). One pass over
 * the rows, a page at a time, collecting the ids here: a query per media row would read every revision again. `visit`
 * sees every entry on the way (usage counts them with it); `revisions` is how many revisions were read.
 * `media delete` asks a different question (will a page break) and counts only live entries: see trashMediaMany.
 */
async function scanForMedia(ctx: Ctx, visit?: (row: ScannedEntry) => void): Promise<{ used: Set<string>; revisions: number }> {
  const used = new Set<string>();
  const collect = (data: string) => { for (const m of data.matchAll(MEDIA_ID_IN_TEXT)) used.add(m[1]); };
  await scanPages<ScannedEntry & { k: number }>(
    ctx,
    "SELECT e.rowid AS k, e.status, e.deleted_at AS deletedAt, e.data FROM entries e WHERE e.rowid > ? ORDER BY e.rowid LIMIT ?",
    (r) => { collect(r.data); visit?.(r); },
  );
  let revisions = 0;
  await scanPages<{ k: number; data: string }>(
    ctx,
    "SELECT rowid AS k, data FROM entry_revisions WHERE rowid > ? ORDER BY rowid LIMIT ?",
    (r) => { collect(r.data); revisions++; },
  );
  return { used, revisions };
}

/**
 * apply's check at the moment it moves (alias `m`): an entry's data mentions the media now. Revisions need no second
 * look: a revision is a copy of earlier entry data, so a new one mentions only media its entry already did.
 */
const USED_BY_ENTRY_NOW = "EXISTS (SELECT 1 FROM entries e WHERE instr(e.data, m.id) > 0)";

const byAge = (a: PruneRow, b: PruneRow) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at < b.created_at ? -1 : 1);

/**
 * Finds live media that no entry uses and is at least 1 hour old. With `apply` it checks again at that moment and
 * moves what is unused and still open to the caller then to the trash, in one statement, so media an entry started using
 * in between, or a file whose collection went to the trash in between, stays. Form
 * uploads (FORM_UPLOAD_SQL) are never listed or trashed here: `apply` sweeps them (deletes the unused ones for good).
 */
export async function pruneMedia(ctx: Ctx, opts: { apply?: boolean }): Promise<PruneResult> {
  assertStaff(ctx);
  if (!canChangeAnyMedia(ctx)) {
    const scoped = scopeOf(ctx) !== null;
    throw new FemtoError("forbidden", scoped ? "Pruning media requires an editor, manager or admin without a scope (media is shared across collections)" : "Pruning media requires the editor, manager or admin role", {
      hint: `${limitedMediaWho(ctx)} moves only media it uploaded that no entry uses (delete media with its ids). Ask ${scoped ? "an editor, manager or admin without a scope" : "an editor, manager or admin"} to prune.`,
    });
  }
  const apply = opts.apply === true;
  if (!apply && ctx.message != null) throw noRecord("Without apply, prune only lists the media no entry uses; send the message with apply: true.");
  const at = cutoff(ctx);
  const { used } = await scanForMedia(ctx);
  // The caller's open rule: files of a trashed collection are part of its trash item, never listed or moved on their own.
  const open = mediaOpenSql(ctx, { alias: "m" });
  const { results: live } = await ctx.db
    .prepare(`SELECT m.id, m.filename, m.size, m.created_at FROM media m WHERE m.deleted_at IS NULL AND m.created_at <= ? AND NOT COALESCE(${FORM_UPLOAD_SQL("m")}, 0) AND ${open.sql}`)
    .bind(at, ...open.binds).all<PruneRow>();
  let rows = live.filter((r) => !used.has(r.id));
  if (apply && rows.length) {
    const now = ctx.now().toISOString();
    const ids = JSON.stringify(rows.map((r) => r.id));
    const [moved] = await ctx.db.batch([
      ctx.db.prepare(
        "UPDATE media SET deleted_at = ?, link_seq = link_seq + 1 WHERE id IN (SELECT m.id FROM media m WHERE m.id IN (SELECT value FROM json_each(?)) " +
          `AND m.deleted_at IS NULL AND m.created_at <= ? AND NOT ${USED_BY_ENTRY_NOW} AND ${open.sql}) RETURNING id, filename, size, created_at`,
      ).bind(now, ids, at, ...open.binds),
      ...logSelect(ctx, mediaTrashLogged("json_object('prune', json('true'))"), [ids, now]),
    ]);
    rows = moved!.results as PruneRow[];
  }
  const items = [...rows].sort(byAge).map((r) => ({ id: r.id, filename: r.filename, size: r.size, createdAt: r.created_at }));
  let swept: string[] = [];
  if (apply) {
    try {
      swept = await sweepOrphanUploads(ctx);
    } catch (e) {
      // The pruning above stands; the next prune or form upload sweeps again.
      console.error("orphan sweep failed", e instanceof Error ? e.message : e);
    }
  }
  return { applied: apply, items, count: items.length, bytes: items.reduce((n, i) => n + i.size, 0), swept };
}

/** Sizes of the database, media and entries. `unused` is exactly what `pruneMedia` (default options) would list. */
export async function getUsage(ctx: Ctx): Promise<Usage> {
  assertStaff(ctx);
  await cleanExpiredUploads(ctx);
  const entries = { count: 0, drafts: 0, trashed: 0 };
  const { used, revisions } = await scanForMedia(ctx, (e) => {
    if (e.deletedAt !== null) {
      entries.trashed++;
      return;
    }
    entries.count++;
    if (e.status === "draft") entries.drafts++;
  });
  const at = cutoff(ctx);
  const [media, uploads] = await ctx.db.batch([
    // An item an older Worker wrote has no version row: its size is the row's.
    ctx.db.prepare(
      // A file of a trashed collection is part of that trash item, so it counts as trashed (and never as unused, as prune).
      `SELECT m.id, COALESCE(v.bytes, m.size) AS size, m.created_at, COALESCE(m.deleted_at, ` +
        `(SELECT c.deleted_at FROM collections c WHERE c.name = m.collection AND c.deleted_at IS NOT NULL)) AS deleted_at, ` +
        `${FORM_UPLOAD_SQL("m")} AS form FROM media m LEFT JOIN ` +
        "(SELECT media_id, SUM(size) AS bytes FROM (SELECT DISTINCT media_id, r2_key, size FROM media_versions) GROUP BY media_id) v " +
        "ON v.media_id = m.id",
    ),
    // Live sessions only: an expired one can no longer complete (and is cleaned up a batch at a time).
    ctx.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM media_uploads WHERE expires_at > ?").bind(ctx.now().toISOString()),
  ]);
  const none = (): Bucket => ({ count: 0, bytes: 0 });
  const b: Record<"inUse" | "unused" | "recent" | "trashed" | "orphans", Bucket> = { inUse: none(), unused: none(), recent: none(), trashed: none(), orphans: none() };
  for (const m of media.results as { id: string; size: number; created_at: string; deleted_at: string | null; form: number }[]) {
    const k = m.deleted_at !== null ? b.trashed : used.has(m.id) ? b.inUse : m.form === 1 ? b.orphans : m.created_at <= at ? b.unused : b.recent;
    k.count++;
    k.bytes += m.size;
  }
  const parts = [b.inUse, b.unused, b.recent, b.trashed, b.orphans];
  const pending = uploads.results[0] as Bucket;
  const bytes = parts.reduce((n, x) => n + x.bytes, 0) + pending.bytes;
  const size = media.meta.size_after;
  return {
    database: { bytes: typeof size === "number" ? size : null },
    databaseWarning: databaseWarning(typeof size === "number" ? size : null),
    media: { count: parts.reduce((n, x) => n + x.count, 0), bytes, ...b, uploads: pending },
    storageWarning: bytes >= STORAGE_WARNING_BYTES,
    entries: { ...entries, revisions },
  };
}
