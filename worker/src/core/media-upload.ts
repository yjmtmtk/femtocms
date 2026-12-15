// Uploads that never hold a whole file in Worker memory: a raw body streamed into R2, multipart sessions (a part per
// request, so files larger than a request body can go up), and URL import (streamed, or cut into parts when the source
// sends no length). The buffered inputs (multipart form, base64) stay in media.ts with their 20 MB cap.
import { assertCanChangeMedia, assertStaff } from "./access";
import { requireAdmin, type Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { MEDIA_ID_RE, newId } from "./ids";
import { imageSize } from "./image-size";
import { getMediaRecord, insertMediaRows, mimeFromFilename, normalizeMime, r2Key, sanitizeFilename, versionKey } from "./media";
import { addVersion, assertKeepsImage } from "./media-versions";
import { assertEmptySite } from "./transfer";
import type { MediaRecord } from "./types";

/** Size of every part of a session except the last (R2: ≥ 5 MiB, all equal but the last; well under the 100 MB request body). */
export const UPLOAD_PART_SIZE = 33554432;
export const UPLOAD_TTL_MS = 86400000;
const MAX_PARTS = 10_000;
/** Bytes read ahead for image dimensions: a JPEG frame header can sit after long EXIF and ICC segments. */
const HEAD_BYTES = 256 * 1024;
/** Expired sessions cleaned per startUpload, so a backlog cannot use up the request's subrequests. */
const CLEANUP_BATCH = 20;

export type StreamInput = { body: ReadableStream<Uint8Array>; size: number; filename: string; mimeType?: string; alt?: string };
type Target = { replace: string };
/** The stored item, or the new version of the replaced one; `warning` names a changed file type on a replace. */
export type Stored = { media: MediaRecord; warning?: string };

interface Prepared { id: string; key: string; filename: string; mimeType: string; replace: boolean }
interface StoredFile { size: number; head: Uint8Array }

/**
 * Exactly `length` bytes with the length known up front, as R2 needs. A source that runs past `length` is cut there and
 * reported by `tooLong()` once the write is done (the caller then discards what it stored); a source that ends early
 * fails the stream, and with it the write. The pipe's own rejection is that same failure, so it is not left unhandled.
 */
function exactly(body: ReadableStream<Uint8Array>, length: number): { stream: ReadableStream<Uint8Array>; tooLong: () => boolean } {
  let seen = 0;
  let over = false;
  const cut = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      const room = length - seen;
      if (chunk.byteLength <= room) {
        seen += chunk.byteLength;
        ctl.enqueue(chunk);
        return;
      }
      over = true;
      if (room > 0) ctl.enqueue(chunk.subarray(0, room));
      seen = length;
      ctl.terminate();
    },
  });
  const fixed = new FixedLengthStream(length);
  body.pipeThrough(cut).pipeTo(fixed.writable).catch(() => {});
  return { stream: fixed.readable, tooLong: () => over };
}

const longerThanDeclared = (what: string, length: number) =>
  new FemtoError("bad_request", `${what} is longer than ${length} bytes`, {
    hint: `Send exactly ${length} bytes, as the Content-Length says.`,
  });

const emptyStream = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Reads the first `bytes` of a stream. `body` replays everything (the head included) and then the rest of the source,
 * so the caller can look at the head and still store the whole file.
 */
export async function peekHead(
  source: ReadableStream<Uint8Array>, bytes: number,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> {
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let ended = false;
  while (total < bytes) {
    const r = await reader.read();
    if (r.done) { ended = true; break; }
    chunks.push(r.value);
    total += r.value.byteLength;
  }
  const head = new Uint8Array(Math.min(total, bytes));
  let at = 0;
  for (const c of chunks) {
    if (at === head.length) break;
    const n = Math.min(c.byteLength, head.length - at);
    head.set(c.subarray(0, n), at);
    at += n;
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const next = chunks.shift();
      if (next) return ctl.enqueue(next);
      const r = ended ? { done: true as const } : await reader.read();
      if (r.done) ctl.close();
      else ctl.enqueue(r.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { head, body };
}

/** The item a replace goes to (editor or admin): it must exist now. Checked before any byte is read or fetched. */
async function replaceTarget(ctx: Ctx, target: Target): Promise<MediaRecord> {
  assertCanChangeMedia(ctx);
  return getMediaRecord(ctx, target.replace);
}

/** Permission and target checks, the cleaned name and type, and the R2 key the file goes to. */
async function prepare(ctx: Ctx, input: { filename: string; mimeType?: string }, target?: Target): Promise<Prepared> {
  assertStaff(ctx);
  const filename = sanitizeFilename(input.filename);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(filename);
  if (target) {
    const current = await replaceTarget(ctx, target);
    assertKeepsImage(current.mimeType, mimeType); // checked again when the version is written; this saves storing it
    // A new key per replace (never reused), so concurrent replaces cannot overwrite each other's object.
    return { id: current.id, key: versionKey(current.id, newId("s")), filename, mimeType, replace: true };
  }
  const id = newId("m");
  return { id, key: r2Key(id), filename, mimeType, replace: false };
}

const dimensions = (head: Uint8Array, mimeType: string) => {
  const d = imageSize(head, mimeType);
  return { width: d?.width ?? null, height: d?.height ?? null };
};

/** Writes the rows for a stored object: a new item (version 1), or the next version of the target. */
async function finish(ctx: Ctx, p: Prepared, file: StoredFile, alt: string, createdBy: string | null): Promise<Stored> {
  const { width, height } = dimensions(file.head, p.mimeType);
  if (p.replace) {
    try {
      return await addVersion(ctx, p.id, { r2Key: p.key, filename: p.filename, mimeType: p.mimeType, size: file.size, width, height });
    } catch (e) {
      await ctx.bucket.delete(p.key).catch(() => {}); // no row points at it
      throw e;
    }
  }
  return {
    media: await insertMediaRows(ctx, {
      id: p.id, filename: p.filename, mimeType: p.mimeType, size: file.size, width, height, alt, version: 1,
      createdAt: ctx.now().toISOString(),
    }, createdBy),
  };
}

/** Streams a body of known length into R2 (no cap of our own); a new item, or a new version with `target.replace`. */
export async function streamUpload(ctx: Ctx, input: StreamInput, target?: Target): Promise<Stored> {
  if (!Number.isSafeInteger(input.size) || input.size < 0) {
    throw invalid([{ path: "size", message: "size must be a whole number of bytes", expected: "integer >= 0", received: input.size }]);
  }
  const p = await prepare(ctx, input, target);
  // Only images need a look at the first bytes; everything else goes straight through.
  const { head, body } = p.mimeType.startsWith("image/")
    ? await peekHead(input.body, HEAD_BYTES)
    : { head: new Uint8Array(), body: input.body };
  const sized = exactly(body, input.size);
  try {
    await ctx.bucket.put(p.key, sized.stream, { httpMetadata: { contentType: p.mimeType } });
  } catch (e) {
    throw new FemtoError("bad_request", `The file was not stored: ${message(e)}`, {
      hint: `The body must be exactly ${input.size} bytes, as its Content-Length says.`,
    });
  }
  if (sized.tooLong()) {
    await ctx.bucket.delete(p.key).catch(() => {});
    throw longerThanDeclared("The file", input.size);
  }
  return finish(ctx, p, { size: input.size, head }, input.alt ?? "", ctx.user?.id ?? null);
}

/**
 * The file of an imported item, streamed into R2 at `media/<id>` (no cap of our own, no row: POST /api/import writes
 * it, taking the size from R2). Admin and an empty site only, like import itself, so no file a row points at can be overwritten.
 */
export async function putImportFile(ctx: Ctx, id: string, input: StreamInput): Promise<void> {
  requireAdmin(ctx);
  if (!MEDIA_ID_RE.test(id)) {
    throw new FemtoError("bad_request", `Invalid media id format: "${id}"`, { hint: "Use m_ followed by 12 lowercase letters or digits (example: m_0123456789ab)." });
  }
  if (!Number.isSafeInteger(input.size) || input.size < 0) {
    throw invalid([{ path: "size", message: "size must be a whole number of bytes", expected: "integer >= 0", received: input.size }]);
  }
  await assertEmptySite(ctx);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(sanitizeFilename(input.filename));
  const sized = exactly(input.body, input.size);
  try {
    await ctx.bucket.put(r2Key(id), sized.stream, { httpMetadata: { contentType: mimeType } });
  } catch (e) {
    throw new FemtoError("bad_request", `The file was not stored: ${message(e)}`, {
      hint: `The body must be exactly ${input.size} bytes, as its Content-Length says.`,
    });
  }
  if (sized.tooLong()) {
    await ctx.bucket.delete(r2Key(id)).catch(() => {});
    throw longerThanDeclared("The file", input.size);
  }
}

/**
 * Stores a body of unknown length without holding more than one part: up to UPLOAD_PART_SIZE is collected, and only
 * when more follows does it become a multipart upload (so a small file is one plain put).
 */
async function putUnknownLength(bucket: R2Bucket, key: string, source: ReadableStream<Uint8Array>, contentType: string): Promise<StoredFile> {
  const reader = source.getReader();
  const buf = new Uint8Array(UPLOAD_PART_SIZE);
  const parts: R2UploadedPart[] = [];
  let mp: R2MultipartUpload | null = null;
  let head: Uint8Array | null = null;
  let fill = 0;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let at = 0; at < value.byteLength;) {
        if (fill === buf.byteLength) {
          // A full buffer is sent only once more bytes arrive, so the last part is never empty.
          head ??= buf.slice(0, HEAD_BYTES);
          mp ??= await bucket.createMultipartUpload(key, { httpMetadata: { contentType } });
          parts.push(await mp.uploadPart(parts.length + 1, buf));
          fill = 0;
        }
        const n = Math.min(value.byteLength - at, buf.byteLength - fill);
        buf.set(value.subarray(at, at + n), fill);
        fill += n;
        at += n;
        size += n;
      }
    }
    if (!mp) {
      await bucket.put(key, buf.subarray(0, fill), { httpMetadata: { contentType } });
      return { size, head: buf.slice(0, Math.min(fill, HEAD_BYTES)) };
    }
    parts.push(await mp.uploadPart(parts.length + 1, buf.subarray(0, fill)));
    await mp.complete(parts);
    return { size, head: head ?? new Uint8Array() };
  } catch (e) {
    await reader.cancel().catch(() => {});
    await mp?.abort().catch(() => {});
    throw e;
  }
}

const badUrl = (url: string, hint: string) => new FemtoError("bad_request", `Cannot import URL: ${url}`, { hint });

/** Fetches an http(s) URL (follows redirects). Throws bad_request when the URL is unusable or the fetch fails. */
async function fetchRemote(rawUrl: string): Promise<{ res: Response; url: URL }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badUrl(rawUrl, "Pass a URL that starts with http:// or https://.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badUrl(rawUrl, "Only http:// or https:// URLs can be imported.");
  }
  let res: Response;
  try {
    res = await fetch(url.href, { redirect: "follow" });
  } catch (e) {
    throw badUrl(rawUrl, `Fetching failed: ${message(e)}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw badUrl(rawUrl, `The server returned HTTP ${res.status}`);
  }
  return { res, url };
}

/**
 * Imports a file from a URL without a size cap: a known length streams straight into R2; an unknown one (or a
 * compressed response, whose Content-Length is not the length of the decoded body) goes up in parts.
 */
export async function importMediaFromUrl(
  ctx: Ctx, input: { url: string; filename?: string; alt?: string }, target?: Target,
): Promise<Stored> {
  assertStaff(ctx);
  if (target) await replaceTarget(ctx, target); // before fetching: a refused replace never downloads the file
  const { res, url } = await fetchRemote(input.url);
  let filename = input.filename;
  if (filename === undefined) {
    const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
    try { filename = decodeURIComponent(last); } catch { filename = last; }
  }
  const mimeType = normalizeMime(res.headers.get("content-type")) ?? undefined;
  const declared = res.headers.get("content-length")?.trim() ?? "";
  const encoded = (res.headers.get("content-encoding") ?? "identity").trim().toLowerCase() !== "identity";
  const body = res.body ?? emptyStream();
  if (/^\d+$/.test(declared) && !encoded) {
    return streamUpload(ctx, { body, size: Number(declared), filename, mimeType, alt: input.alt }, target);
  }
  let p: Prepared;
  try {
    p = await prepare(ctx, { filename, mimeType }, target);
  } catch (e) {
    await body.cancel().catch(() => {});
    throw e;
  }
  let file: StoredFile;
  try {
    file = await putUnknownLength(ctx.bucket, p.key, body, p.mimeType);
  } catch (e) {
    throw badUrl(input.url, `Reading the file failed: ${message(e)}`);
  }
  return finish(ctx, p, file, input.alt ?? "", ctx.user?.id ?? null);
}

// --- multipart sessions ----------------------------------------------------------------------

interface UploadRow {
  id: string; r2_key: string; r2_upload_id: string; media_id: string; purpose: "new" | "replace" | "import";
  filename: string; mime_type: string; size: number; part_size: number; parts: string; alt: string;
  created_by: string | null; created_at: string; expires_at: string;
}
interface StoredPart { n: number; etag: string }

const partCountOf = (size: number, partSize: number) => Math.max(1, Math.ceil(size / partSize));
const storedParts = (parts: string): StoredPart[] =>
  (JSON.parse(parts) as StoredPart[]).sort((a, b) => a.n - b.n);
const resume = (ctx: Ctx, row: Pick<UploadRow, "r2_key" | "r2_upload_id">) =>
  ctx.bucket.resumeMultipartUpload(row.r2_key, row.r2_upload_id);

/** Aborts and removes a few sessions past their expiry (there is no cron; this runs whenever a session starts). */
async function cleanExpired(ctx: Ctx): Promise<void> {
  const { results } = await ctx.db
    .prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads WHERE expires_at < ? ORDER BY expires_at LIMIT ?")
    .bind(ctx.now().toISOString(), CLEANUP_BATCH)
    .all<Pick<UploadRow, "id" | "r2_key" | "r2_upload_id">>();
  if (results.length === 0) return;
  for (const r of results) await resume(ctx, r).abort().catch(() => {});
  await ctx.db.prepare("DELETE FROM media_uploads WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(results.map((r) => r.id))).run();
}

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
 * Starts a multipart upload of `size` bytes: a new item, a new version of `replace` (editor or admin), or the file of
 * `importId` for femtocms import (admin, empty site only; no row is written, POST /api/import writes it).
 */
export async function startUpload(
  ctx: Ctx, input: { filename: string; mimeType?: string; size: number; alt?: string; replace?: string; importId?: string },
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
  await cleanExpired(ctx);

  const mp = await ctx.bucket.createMultipartUpload(key, { httpMetadata: { contentType: mimeType } });
  const now = ctx.now();
  try {
    await ctx.db
      .prepare(
        "INSERT INTO media_uploads (id, r2_key, r2_upload_id, media_id, purpose, filename, mime_type, size, part_size, parts, alt, created_by, created_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)",
      )
      .bind(
        uploadId, key, mp.uploadId, mediaId, purpose, filename, mimeType, size, UPLOAD_PART_SIZE, input.alt ?? "",
        ctx.user?.id ?? null, now.toISOString(), new Date(now.getTime() + UPLOAD_TTL_MS).toISOString(),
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
  const sized = exactly(body, length);
  let part: R2UploadedPart;
  try {
    part = await resume(ctx, row).uploadPart(n, sized.stream);
  } catch (e) {
    throw new FemtoError("bad_request", `Part ${n} was not stored: ${message(e)}`, { hint: "Send the part again." });
  }
  if (sized.tooLong()) throw longerThanDeclared(`Part ${n}`, length); // not recorded, so complete never uses it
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
 * or the rows the first one wrote. A failure after the claim aborts the R2 upload, since no row is left to abort it later.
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
  // Checked again, as at the start: the caller's role, or the site's emptiness, may have changed since.
  if (row.purpose === "replace") assertCanChangeMedia(ctx);
  if (row.purpose === "import") {
    requireAdmin(ctx);
    await assertEmptySite(ctx);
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

  const head = row.mime_type.startsWith("image/")
    ? new Uint8Array(await (await ctx.bucket.get(row.r2_key, { range: { offset: 0, length: HEAD_BYTES } }))!.arrayBuffer())
    : new Uint8Array();
  const p: Prepared = { id: row.media_id, key: row.r2_key, filename: row.filename, mimeType: row.mime_type, replace: row.purpose === "replace" };
  if (row.purpose === "import") {
    return {
      media: {
        id: p.id, filename: p.filename, mimeType: p.mimeType, size: row.size, ...dimensions(head, p.mimeType), alt: row.alt,
        version: 1, createdAt: ctx.now().toISOString(),
      },
    };
  }
  return finish(ctx, p, { size: row.size, head }, row.alt, row.created_by);
}

export async function abortUpload(ctx: Ctx, uploadId: string): Promise<void> {
  const row = await loadSession(ctx, uploadId);
  await resume(ctx, row).abort().catch(() => {});
  await ctx.db.prepare("DELETE FROM media_uploads WHERE id = ?").bind(uploadId).run();
}
