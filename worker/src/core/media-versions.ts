import type { Ctx } from "./context";
import { getMediaRecord } from "./media";
import type { MediaRecord } from "./types";

/** A stored object that becomes the next version of an item. */
export interface NewVersion { r2Key: string; filename: string; mimeType: string; size: number; width: number | null; height: number | null }

/**
 * Makes `v` the current version of media `id`. The number is assigned inside the writing batch (one past the highest so
 * far, counting the media row for items written before versions existed), so concurrent replaces get distinct numbers.
 * A trashed or missing item gets no version and throws not_found; the caller deletes the object it stored.
 */
export async function addVersion(ctx: Ctx, id: string, v: NewVersion): Promise<{ media: MediaRecord; warning?: string }> {
  const createdAt = ctx.now().toISOString();
  await ctx.db.batch([
    ctx.db
      .prepare(
        "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) " +
          "SELECT id, MAX(version, COALESCE((SELECT MAX(version) FROM media_versions WHERE media_id = ?), 0)) + 1, ?, ?, ?, ?, ?, ?, ?, ? " +
          "FROM media WHERE id = ? AND deleted_at IS NULL",
      )
      .bind(id, v.r2Key, v.filename, v.mimeType, v.size, v.width, v.height, createdAt, ctx.user?.id ?? null, id),
    ctx.db
      .prepare(
        "UPDATE media SET version = (SELECT MAX(version) FROM media_versions WHERE media_id = ?), filename = ?, mime_type = ?, " +
          "size = ?, width = ?, height = ? WHERE id = ? AND deleted_at IS NULL",
      )
      .bind(id, v.filename, v.mimeType, v.size, v.width, v.height, id),
  ]);
  return { media: await getMediaRecord(ctx, id) };
}
