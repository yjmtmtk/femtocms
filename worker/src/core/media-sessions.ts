// Multipart upload sessions (a part per request, so files larger than a request body can go up): start, parts, status,
// complete and abort. The stored object becomes an item through media-upload.ts (finish); expired sessions are cleaned by
// media-delete.ts (cleanExpiredUploads).
import { assertStaff, requireAdmin } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { MEDIA_ID_RE, newId } from "./ids";
import { altOnReplace, changeableMedia, mimeFromFilename, normalizeMime, r2Key, sanitizeFilename, versionKey } from "./media";
import { cleanExpiredUploads } from "./media-delete";
import { checkUploadFits, declaredFile, resolveUploadField, uploadCollection, type UploadField } from "./media-forms";
import {
  UPLOAD_PART_SIZE, dimensions, errorMessage, finish, readHead, refusePrivateOn, replaceTarget, storeExactly, type Prepared, type Stored,
} from "./media-upload";
import { assertKeepsImage } from "./media-versions";
import { IMPORT_FILE_HINT, noRecord } from "./message";
import { assertInScope } from "./scope";
import { assertEmptySite, refuseChildTransfer } from "./transfer";

export const UPLOAD_TTL_MS = 86400000;
const MAX_PARTS = 10_000;

interface UploadRow {
  id: string; r2_key: string; r2_upload_id: string; media_id: string; purpose: "new" | "replace" | "import";
  filename: string; mime_type: string; size: number; part_size: number; parts: string; alt: string;
  created_by: string | null; created_at: string; expires_at: string; collection: string | null;
}
interface StoredPart { n: number; etag: string }

const partCountOf = (size: number, partSize: number) => Math.max(1, Math.ceil(size / partSize));
const storedParts = (parts: string): StoredPart[] =>
  (JSON.parse(parts) as StoredPart[]).sort((a, b) => a.n - b.n);
const resume = (ctx: Ctx, row: Pick<UploadRow, "r2_key" | "r2_upload_id">) =>
  ctx.bucket.resumeMultipartUpload(row.r2_key, row.r2_upload_id);

/** The caller's live session. Someone else's, an expired or an unknown one are all not_found. */
async function loadSession(ctx: Ctx, uploadId: string): Promise<UploadRow> {
  assertStaff(ctx);
  const row = await ctx.db.prepare("SELECT * FROM media_uploads WHERE id = ?").bind(uploadId).first<UploadRow>();
  if (!row || row.created_by !== (ctx.user?.id ?? null) || row.expires_at < ctx.now().toISOString()) throw sessionNotFound(uploadId);
  return row;
}

const sessionNotFound = (uploadId: string) =>
  new FemtoError("not_found", `Upload session "${uploadId}" not found`, {
    hint: "Only the user who started a session can use it, sessions expire after 24 hours, and a completed one is gone. Start a new one with POST /api/media/uploads.",
  });

/**
 * Starts a multipart upload of `size` bytes: a new item, a new version of `replace` (editor, manager or admin), or the file of
 * `importId` for femtocms import (admin, empty site only; no row is written, POST /api/import writes it). `for`
 * (`<collection>.<field>`, a new item only) checks the declared size and type against that field first.
 */
export async function startUpload(
  ctx: Ctx, input: { filename: string; mimeType?: string; size: number; alt?: string; replace?: string; importId?: string; private?: string; for?: string },
): Promise<{ uploadId: string; partSize: number; partCount: number }> {
  assertStaff(ctx);
  const size = input.size as unknown;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
    throw invalid([{ path: "size", message: "size must be the file size in bytes (a whole number of at least 1)", expected: "integer >= 1", received: size }]);
  }
  const partCount = partCountOf(size, UPLOAD_PART_SIZE);
  if (partCount > MAX_PARTS) {
    throw new FemtoError("payload_too_large", `File is too large (limit ${MAX_PARTS} parts of ${UPLOAD_PART_SIZE} bytes)`);
  }
  if (input.replace !== undefined && input.importId !== undefined) {
    throw new FemtoError("bad_request", "Pass replace or importId, not both");
  }
  if (input.replace !== undefined) refusePrivateOn("a replace", input.private);
  if (input.replace !== undefined && input.alt !== undefined) throw altOnReplace(); // a replace keeps the item's alt
  if (input.importId !== undefined) refusePrivateOn("an import", input.private);
  let field: UploadField | undefined;
  if (input.for !== undefined) {
    // The declared size, type and name must fit the field before a session (and an R2 upload) exists.
    if (input.replace !== undefined || input.importId !== undefined) {
      throw new FemtoError("bad_request", "for cannot be used with replace or importId", { hint: "for names the field of a new item." });
    }
    field = await resolveUploadField(ctx, input.for);
    checkUploadFits(field, declaredFile({ size, filename: input.filename, mimeType: input.mimeType }));
  }
  // The collection the new item belongs to (null: public), checked before a session (and an R2 upload) exists.
  const collection = input.replace === undefined && input.importId === undefined ? await uploadCollection(ctx, { private: input.private, field }) : null;
  const uploadId = newId("s");
  let purpose: UploadRow["purpose"];
  let mediaId: string;
  let key: string;
  const filename = sanitizeFilename(input.filename);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(filename);
  if (input.replace !== undefined) {
    const current = await replaceTarget(ctx, { replace: input.replace });
    assertKeepsImage(current.mimeType, mimeType);
    mediaId = current.id;
    key = versionKey(mediaId, uploadId);
    purpose = "replace";
  } else if (input.importId !== undefined) {
    requireAdmin(ctx);
    refuseChildTransfer(ctx);
    if (!MEDIA_ID_RE.test(input.importId)) {
      throw new FemtoError("bad_request", `Invalid media id format: "${input.importId}"`, { hint: "Use m_ followed by 12 lowercase letters or digits (example: m_0123456789ab)." });
    }
    await assertEmptySite(ctx);
    mediaId = input.importId;
    key = r2Key(mediaId);
    purpose = "import";
  } else {
    mediaId = newId("m");
    key = r2Key(mediaId);
    purpose = "new";
  }
  await cleanExpiredUploads(ctx);

  const mp = await ctx.bucket.createMultipartUpload(key, { httpMetadata: { contentType: mimeType } });
  const now = ctx.now();
  try {
    await ctx.db
      .prepare(
        "INSERT INTO media_uploads (id, r2_key, r2_upload_id, media_id, purpose, filename, mime_type, size, part_size, parts, alt, created_by, created_at, expires_at, collection) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)",
      )
      .bind(
        uploadId, key, mp.uploadId, mediaId, purpose, filename, mimeType, size, UPLOAD_PART_SIZE, input.alt ?? "",
        ctx.user?.id ?? null, now.toISOString(), new Date(now.getTime() + UPLOAD_TTL_MS).toISOString(),
        collection,
      )
      .run();
  } catch (e) {
    await mp.abort().catch(() => {});
    throw e;
  }
  return { uploadId, partSize: UPLOAD_PART_SIZE, partCount };
}

/** Stores part `n` (1-based). Every part is exactly partSize bytes except the last; sending a part again replaces it. */
export async function putPart(
  ctx: Ctx, uploadId: string, n: number, body: ReadableStream<Uint8Array>, length: number,
): Promise<{ n: number }> {
  const row = await loadSession(ctx, uploadId);
  const partCount = partCountOf(row.size, row.part_size);
  if (!Number.isSafeInteger(n) || n < 1 || n > partCount) {
    throw new FemtoError("bad_request", `Part number must be between 1 and ${partCount}`, {
      hint: `This upload has ${partCount} part${partCount === 1 ? "" : "s"}: PUT /api/media/uploads/${uploadId}/parts/<n>.`,
    });
  }
  const expected = n < partCount ? row.part_size : row.size - row.part_size * (partCount - 1);
  if (length !== expected) {
    throw new FemtoError("bad_request", `Part ${n} must be ${expected} bytes, not ${length}`, {
      hint: `Every part is ${row.part_size} bytes except the last, which holds the rest of the file.`,
    });
  }
  // A part that fails is not recorded, so complete never uses it; sending it again replaces it.
  const part = await storeExactly(body, length, (s) => resume(ctx, row).uploadPart(n, s), (e) =>
    new FemtoError("bad_request", `Part ${n} was not stored: ${errorMessage(e)}`, {
      hint: `Send the part again: exactly ${length} bytes, as its Content-Length says.`,
    }));
  // One statement, so parts sent in parallel do not overwrite each other's entries.
  await ctx.db
    .prepare(
      "UPDATE media_uploads SET parts = (SELECT json_group_array(json(value)) FROM (" +
        "SELECT value FROM json_each(media_uploads.parts) WHERE json_extract(value, '$.n') <> ? " +
        "UNION ALL SELECT json_object('n', ?, 'etag', ?))) WHERE id = ?",
    )
    .bind(n, n, part.etag, uploadId)
    .run();
  return { n };
}

export async function uploadStatus(
  ctx: Ctx, uploadId: string,
): Promise<{ uploadId: string; partSize: number; partCount: number; parts: number[]; size: number; filename: string }> {
  const row = await loadSession(ctx, uploadId);
  // size and filename are what the session was started with: a client resuming checks that it holds the same file.
  return {
    uploadId, partSize: row.part_size, partCount: partCountOf(row.size, row.part_size), parts: storedParts(row.parts).map((p) => p.n),
    size: row.size, filename: row.filename,
  };
}

/**
 * Joins the parts into the file and writes its rows (an import session writes none). The session is claimed first (its
 * row deleted), so only one complete can go on: a concurrent or retried one is not_found and never touches the object
 * or the rows the first one wrote. A failure after the claim aborts the R2 upload, or deletes the joined object once it
 * is complete, since no row is left to clean it up later.
 */
export async function completeUpload(ctx: Ctx, uploadId: string): Promise<Stored> {
  const row = await loadSession(ctx, uploadId);
  const partCount = partCountOf(row.size, row.part_size);
  const have = new Set(storedParts(row.parts).map((p) => p.n));
  const missing: number[] = [];
  for (let n = 1; n <= partCount; n++) if (!have.has(n)) missing.push(n);
  if (missing.length > 0) {
    const list = missing.length > 20 ? `${missing.slice(0, 20).join(", ")} and ${missing.length - 20} more` : missing.join(", ");
    throw new FemtoError("bad_request", `Parts missing: ${list}`, {
      hint: `Send them with PUT /api/media/uploads/${uploadId}/parts/<n>, then complete again. GET /api/media/uploads/${uploadId} lists the stored parts.`,
    });
  }
  // Checked again, as at the start: the caller's rights on the item (its scope, the item's collection), or the site's emptiness, may have changed since.
  if (row.purpose === "replace") await changeableMedia(ctx, row.media_id);
  if (row.purpose === "new" && row.collection !== null) assertInScope(ctx, row.collection);
  if (row.purpose === "import") {
    requireAdmin(ctx);
    refuseChildTransfer(ctx);
    await assertEmptySite(ctx);
    if (ctx.message != null) throw noRecord(IMPORT_FILE_HINT);
  }

  const claimed = await ctx.db.prepare("DELETE FROM media_uploads WHERE id = ? RETURNING parts").bind(uploadId).first<{ parts: string }>();
  if (!claimed) throw sessionNotFound(uploadId);
  // The parts as claimed: a part sent again after the read above has a new ETag.
  const parts = storedParts(claimed.parts);
  try {
    await resume(ctx, row).complete(parts.map((p) => ({ partNumber: p.n, etag: p.etag })));
  } catch (e) {
    await resume(ctx, row).abort().catch(() => {});
    throw e;
  }

  const p: Prepared = { id: row.media_id, key: row.r2_key, filename: row.filename, mimeType: row.mime_type, replace: row.purpose === "replace" };
  // A joined multipart object has no MD5, and a session is never deduplicated.
  if (row.purpose !== "import") return finish(ctx, p, row.size, row.alt, row.created_by, null, row.collection === null ? {} : { private: row.collection });
  try {
    const head = await readHead(ctx.bucket, p.key, row.size, p.mimeType);
    return {
      media: {
        id: p.id, filename: p.filename, mimeType: p.mimeType, size: row.size, ...dimensions(head, p.mimeType), alt: row.alt,
        version: 1, createdAt: ctx.now().toISOString(), private: false,
      },
    };
  } catch (e) {
    await ctx.bucket.delete(p.key).catch(() => {}); // the site is empty (checked above), so nothing else uses the key
    throw e;
  }
}

export async function abortUpload(ctx: Ctx, uploadId: string): Promise<void> {
  const row = await loadSession(ctx, uploadId);
  await resume(ctx, row).abort().catch(() => {});
  await ctx.db.prepare("DELETE FROM media_uploads WHERE id = ?").bind(uploadId).run();
}
