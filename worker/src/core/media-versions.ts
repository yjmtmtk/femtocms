// Versions of a media item: replace (a new version under the same id), the version list, restore, and retention. Every
// version row points at an R2 object; a restored version shares the key of the version it restores (no copy), so an
// object is deleted only when no row uses its key any more.
import { assertStaff } from "./access";
import { logSelect, mediaLabelSql } from "./activity";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { changeableMedia, checkBufferedSize, getMediaRecord, mediaNotFound, r2Key, type UploadInput } from "./media";
import { mediaLinks } from "./media-links";
import { importMediaFromUrl, streamUpload, type Stored, type StreamInput } from "./media-upload";
import { mediaUrl } from "./present";
import type { MediaRecord } from "./types";
import { nameOf, userNames } from "./users";

/** Versions kept per item, newest by number (the current one is the newest, so it is never removed). */
export const MEDIA_VERSIONS_KEPT = 10;

/** A stored object that becomes the next version of an item; `md5` is R2's MD5 of it (null when R2 gives none). */
export interface NewVersion {
  r2Key: string; filename: string; mimeType: string; size: number; width: number | null; height: number | null; md5: string | null;
}

export interface MediaVersion {
  version: number; filename: string; mimeType: string; size: number; createdAt: string;
  /** Current name of the user who stored this version (null when unknown). */
  createdBy: string | null;
  current: boolean;
  /** The versioned URL of this version: its bytes, as long as the version is kept. For a private file, a 1-hour signed link. */
  url: string;
  /** When the signed link of a private file ends. */
  urlExpiresAt?: string;
}

const isImage = (mimeType: string) => mimeType.startsWith("image/");
const IMAGE_SQL = (col: string) => `substr(${col}, 1, 6) = 'image/'`;

/** Image fields rely on an image staying an image, so an image is replaced (or restored) only by an image. */
export function assertKeepsImage(current: string, next: string): void {
  if (isImage(current) && !isImage(next)) {
    throw new FemtoError("bad_request", `An image (${current}) cannot be replaced by a file of type ${next}`, {
      hint: "An image can only be replaced by another image, because image fields rely on it. Upload the file as a new item instead.",
    });
  }
}

/**
 * Version 1 of an item that an older Worker wrote without a version row (upgrade window): the object it already has at
 * media/<id>. A no-op for every other item.
 */
const backfill = (ctx: Ctx, id: string) =>
  ctx.db
    .prepare(
      "INSERT OR IGNORE INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) " +
        "SELECT id, version, ?, filename, mime_type, size, width, height, created_at, NULL FROM media " +
        "WHERE id = ? AND NOT EXISTS (SELECT 1 FROM media_versions WHERE media_id = ?)",
    )
    .bind(r2Key(id), id, id);

interface MediaRow { mime_type: string; alt: string; created_at: string; collection: string | null }
interface VersionRow { version: number; filename: string; mime_type: string; size: number; width: number | null; height: number | null }

const versionNotFound = (id: string, n: number) =>
  new FemtoError("not_found", `Version ${n} of media "${id}" not found`, {
    hint: `Only the newest ${MEDIA_VERSIONS_KEPT} versions are kept. Call GET /api/media/${id}/versions to see them.`,
  });

/**
 * Writes the next version of live item `id` in one batch: the bytes of `values`, or those of kept version `from`
 * (restore). The number is one past the highest so far, assigned inside the batch, so concurrent writes get distinct
 * numbers; the media row takes the newest version's file; versions past the newest MEDIA_VERSIONS_KEPT are removed, and
 * the objects no kept row uses any more are deleted afterwards (their rows are gone, so nothing can come to use them).
 */
async function writeVersion(
  ctx: Ctx, id: string, source: { values: NewVersion } | { from: number },
): Promise<{ media: MediaRecord; warning?: string }> {
  const createdAt = ctx.now().toISOString();
  const by = ctx.user?.id ?? null;
  const cols = "media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by, md5";
  const next = "COALESCE((SELECT MAX(version) FROM media_versions WHERE media_id = m.id), m.version) + 1";
  const returning = "RETURNING version, filename, mime_type, size, width, height";
  const insert = "values" in source
    ? ctx.db
      .prepare(
        `INSERT INTO media_versions (${cols}) SELECT m.id, ${next}, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM media m ` +
          `WHERE m.id = ? AND m.deleted_at IS NULL AND (NOT ${IMAGE_SQL("m.mime_type")} OR ${IMAGE_SQL("?")}) ${returning}`,
      )
      .bind(
        source.values.r2Key, source.values.filename, source.values.mimeType, source.values.size, source.values.width,
        source.values.height, createdAt, by, source.values.md5, id, source.values.mimeType,
      )
    : ctx.db
      .prepare(
        `INSERT INTO media_versions (${cols}) SELECT m.id, ${next}, v.r2_key, v.filename, v.mime_type, v.size, v.width, v.height, ?, ?, v.md5 ` +
          "FROM media m JOIN media_versions v ON v.media_id = m.id AND v.version = ? " +
          `WHERE m.id = ? AND m.deleted_at IS NULL AND (NOT ${IMAGE_SQL("m.mime_type")} OR ${IMAGE_SQL("v.mime_type")}) ${returning}`,
      )
      .bind(createdAt, by, source.from, id);
  const kept = `SELECT version FROM media_versions WHERE media_id = ? ORDER BY version DESC LIMIT ${MEDIA_VERSIONS_KEPT}`;
  // The version just written (only when the insert right before it wrote one), named by its filename.
  const logged = logSelect(
    ctx,
    `SELECT ${"values" in source ? "'media.replace'" : "'media.restore_version'"}, 'media', x.media_id, x.collection, ${mediaLabelSql("x")}, ` +
      `json_object('version', x.version${"values" in source ? "" : ", 'from', CAST(? AS INTEGER)"}) FROM ` +
      // The version just written, with the item's collection (the item row still holds the old filename: it is updated later).
      "(SELECT v.media_id, v.version, v.filename, m.id, m.collection FROM media_versions v JOIN media m ON m.id = v.media_id " +
      "WHERE v.media_id = ? AND changes() = 1 ORDER BY v.version DESC LIMIT 1) x",
    "values" in source ? [id] : [source.from, id],
  );
  const [, before, inserted, , , , dropped] = await ctx.db.batch([
    backfill(ctx, id),
    ctx.db.prepare("SELECT mime_type, alt, created_at, collection FROM media WHERE id = ? AND deleted_at IS NULL").bind(id),
    insert,
    ...logged,
    ctx.db
      .prepare(
        "UPDATE media SET (version, filename, mime_type, size, width, height) = (SELECT version, filename, mime_type, size, width, height " +
          "FROM media_versions WHERE media_id = media.id ORDER BY version DESC LIMIT 1) WHERE id = ? AND deleted_at IS NULL",
      )
      .bind(id),
    // Keys of the versions about to be removed that no kept version shares.
    ctx.db
      .prepare(
        `SELECT DISTINCT r2_key FROM media_versions WHERE media_id = ? AND version NOT IN (${kept}) ` +
          `AND r2_key NOT IN (SELECT r2_key FROM media_versions WHERE media_id = ? AND version IN (${kept}))`,
      )
      .bind(id, id, id, id),
    ctx.db.prepare(`DELETE FROM media_versions WHERE media_id = ? AND version NOT IN (${kept})`).bind(id, id),
  ]);
  const prev = before.results[0] as MediaRow | undefined;
  const row = inserted.results[0] as VersionRow | undefined;
  if (!prev) throw mediaNotFound(id);
  if (!row) {
    // Nothing was written: the version to restore is gone, or the type rule refused the file.
    const nextType = "values" in source
      ? source.values.mimeType
      : (await ctx.db.prepare("SELECT mime_type FROM media_versions WHERE media_id = ? AND version = ?")
        .bind(id, source.from).first<{ mime_type: string }>())?.mime_type;
    if (nextType === undefined) throw versionNotFound(id, (source as { from: number }).from);
    assertKeepsImage(prev.mime_type, nextType);
    throw new FemtoError("conflict", `Media "${id}" changed while saving`, { hint: "Try again." });
  }
  const orphaned = (dropped.results as { r2_key: string }[]).map((r) => r.r2_key);
  // Best effort: the version is written either way, and a failed delete leaves only an object no row points at.
  if (orphaned.length) await ctx.bucket.delete(orphaned).catch(() => {});
  const media: MediaRecord = {
    id, filename: row.filename, mimeType: row.mime_type, size: row.size, width: row.width, height: row.height,
    alt: prev.alt, version: row.version, createdAt: prev.created_at, private: prev.collection ?? false,
  };
  return row.mime_type === prev.mime_type
    ? { media }
    : { media, warning: `The file type changed from ${prev.mime_type} to ${row.mime_type}.` };
}

/**
 * Makes the stored object `v` the current version of media `id` (no role check: the caller has made it). A trashed or
 * missing item, or a non-image for an image, gets no version and throws; the caller deletes the object it stored.
 */
export function addVersion(ctx: Ctx, id: string, v: NewVersion): Promise<{ media: MediaRecord; warning?: string }> {
  return writeVersion(ctx, id, { values: v });
}

export type ReplaceInput = UploadInput | { url: string; filename?: string } | StreamInput;

/**
 * Replaces the file of media `id`, keeping its id: the new bytes become the next version (an editor's rights on the item,
 * canChangeMediaOf). Entries keep the id, so they follow without being written. `warning` names the new type when it
 * differs from the old one.
 */
export async function replaceMedia(ctx: Ctx, id: string, input: ReplaceInput): Promise<Stored> {
  // Each path below checks the item and the caller's rights on it (replaceTarget) before it reads or fetches a byte.
  const target = { replace: id };
  if ("url" in input) return importMediaFromUrl(ctx, { url: input.url, filename: input.filename }, target);
  if ("bytes" in input) {
    checkBufferedSize(input.bytes.byteLength);
    const body = new Response(input.bytes).body!;
    return streamUpload(ctx, { body, size: input.bytes.byteLength, filename: input.filename, mimeType: input.mimeType }, target);
  }
  return streamUpload(ctx, input, target);
}

/** The kept versions of media `id`, newest first; not_found for a file the caller may not open. A private file's versions come as signed links. */
export async function listVersions(ctx: Ctx, id: string): Promise<MediaVersion[]> {
  assertStaff(ctx);
  const media = await getMediaRecord(ctx, id);
  const { results } = await ctx.db
    .prepare("SELECT version, filename, mime_type, size, created_at, created_by FROM media_versions WHERE media_id = ? ORDER BY version DESC")
    .bind(id)
    .all<{ version: number; filename: string; mime_type: string; size: number; created_at: string; created_by: string | null }>();
  // An item an older Worker wrote has no version row yet: its one version is the item itself.
  const rows = results.length ? results : [{
    version: media.version, filename: media.filename, mime_type: media.mimeType, size: media.size, created_at: media.createdAt, created_by: null,
  }];
  const [names, links] = await Promise.all([
    userNames(ctx, rows.map((r) => r.created_by)),
    media.private ? mediaLinks(ctx, rows.map((r) => ({ id, filename: r.filename, version: r.version }))) : null,
  ]);
  return rows.map((r, i) => ({
    version: r.version, filename: r.filename, mimeType: r.mime_type, size: r.size, createdAt: r.created_at,
    createdBy: nameOf(names, r.created_by), current: r.version === media.version,
    url: links ? links[i]!.url : mediaUrl(ctx.origin, { id, filename: r.filename, version: r.version }),
    ...(links ? { urlExpiresAt: links[i]!.expiresAt } : {}),
  }));
}

/**
 * Makes kept version `n` current again as a new version (an editor's rights on the item, canChangeMediaOf): the history stays
 * linear, so a restore can be undone like any replace. The new version shares version n's object.
 */
export async function restoreVersion(ctx: Ctx, id: string, n: number): Promise<MediaRecord> {
  await changeableMedia(ctx, id); // writeVersion reads the media row unfiltered: the caller may open it and change it
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new FemtoError("bad_request", "The version must be a whole number of at least 1", {
      hint: `Call GET /api/media/${id}/versions to see the kept versions.`,
    });
  }
  return (await writeVersion(ctx, id, { from: n })).media;
}
