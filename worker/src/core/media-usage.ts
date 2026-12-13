import { assertStaff } from "./access";
import { requireAdmin, type Ctx } from "./context";

/** Media younger than this is never pruned, so an upload made just before its entry is created is safe. */
export const PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneItem { id: string; filename: string; size: number; createdAt: string }
export interface PruneResult { applied: boolean; items: PruneItem[]; count: number; bytes: number }

interface Bucket { count: number; bytes: number }
export interface Usage {
  database: { bytes: number | null };
  media: Bucket & { inUse: Bucket; unused: Bucket; recent: Bucket; trashed: Bucket };
  entries: { count: number; drafts: number; trashed: number; revisions: number };
}

interface PruneRow { id: string; filename: string; size: number; created_at: string }

const cutoff = (ctx: Ctx) => new Date(ctx.now().getTime() - PRUNE_MIN_AGE_MS).toISOString();

/**
 * The one rule for "in use", shared by the prune list, prune apply and usage (alias `m` is the media row): some entry's
 * stored data, or one of its kept revisions, mentions the media id, anywhere (image field, image in a list, a Markdown
 * link), so restoring a revision never meets media that prune took away. Revisions are bounded (KEEP per entry plus one
 * per author). Entries in the trash, or in a trashed collection, count (with their revisions) unless `ignoreTrashed`.
 */
const inUse = (ignoreTrashed: boolean) =>
  "EXISTS (SELECT 1 FROM entries e WHERE (instr(e.data, m.id) > 0" +
  " OR EXISTS (SELECT 1 FROM entry_revisions r WHERE r.entry_id = e.id AND instr(r.data, m.id) > 0))" +
  (ignoreTrashed ? " AND e.deleted_at IS NULL AND e.collection_id NOT IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)" : "") +
  ")";

/** Live, old enough and not in use: `?` is the cut-off. */
const candidates = (ignoreTrashed: boolean) =>
  `SELECT m.id FROM media m WHERE m.deleted_at IS NULL AND m.created_at <= ? AND NOT ${inUse(ignoreTrashed)}`;

const byAge = (a: PruneRow, b: PruneRow) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at < b.created_at ? -1 : 1);

/**
 * Finds live media that no entry uses and is at least 24 hours old. With `apply` it checks again at that moment and
 * moves what is unused then to the trash, in one statement, so media an entry started using in between stays.
 */
export async function pruneMedia(ctx: Ctx, opts: { apply?: boolean; ignoreTrashed?: boolean }): Promise<PruneResult> {
  requireAdmin(ctx);
  const apply = opts.apply === true;
  const select = candidates(opts.ignoreTrashed === true);
  const at = cutoff(ctx);
  const { results } = apply
    ? await ctx.db
      .prepare(`UPDATE media SET deleted_at = ? WHERE id IN (${select}) RETURNING id, filename, size, created_at`)
      .bind(ctx.now().toISOString(), at).all<PruneRow>()
    : await ctx.db
      .prepare(`SELECT id, filename, size, created_at FROM media WHERE id IN (${select})`)
      .bind(at).all<PruneRow>();
  const items = [...results].sort(byAge).map((r) => ({ id: r.id, filename: r.filename, size: r.size, createdAt: r.created_at }));
  return { applied: apply, items, count: items.length, bytes: items.reduce((n, i) => n + i.size, 0) };
}

const bucket = (rows: { k: string; n: number; bytes: number }[], k: string): Bucket => {
  const r = rows.find((x) => x.k === k);
  return { count: r?.n ?? 0, bytes: r?.bytes ?? 0 };
};

/** Sizes of the database, media and entries. `unused` is exactly what `pruneMedia` (default options) would list. */
export async function getUsage(ctx: Ctx): Promise<Usage> {
  assertStaff(ctx);
  const [media, entries, revisions] = await ctx.db.batch([
    ctx.db.prepare(
      "SELECT k, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM (" +
      "SELECT CASE WHEN m.deleted_at IS NOT NULL THEN 'trashed' WHEN " + inUse(false) + " THEN 'inUse' " +
      "WHEN m.created_at <= ? THEN 'unused' ELSE 'recent' END AS k, m.size AS size FROM media m) GROUP BY k",
    ).bind(cutoff(ctx)),
    ctx.db.prepare(
      "SELECT COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS count, " +
      "COUNT(CASE WHEN deleted_at IS NULL AND status = 'draft' THEN 1 END) AS drafts, " +
      "COUNT(CASE WHEN deleted_at IS NOT NULL THEN 1 END) AS trashed FROM entries",
    ),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM entry_revisions"),
  ]);
  const rows = media.results as { k: string; n: number; bytes: number }[];
  const [inUseB, unused, recent, trashed] = ["inUse", "unused", "recent", "trashed"].map((k) => bucket(rows, k));
  const parts = [inUseB, unused, recent, trashed];
  const size = revisions.meta.size_after;
  return {
    database: { bytes: typeof size === "number" ? size : null },
    media: {
      count: parts.reduce((n, b) => n + b.count, 0), bytes: parts.reduce((n, b) => n + b.bytes, 0),
      inUse: inUseB, unused, recent, trashed,
    },
    entries: { ...(entries.results[0] as { count: number; drafts: number; trashed: number }), revisions: (revisions.results[0] as { n: number }).n },
  };
}
