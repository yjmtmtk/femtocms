import { assertCanChangeMedia, assertStaff } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid, type Issue } from "./errors";
import { newId } from "./ids";
import { imageSize } from "./image-size";
import { etagMatches, PUBLIC_CACHE_CONTROL } from "../http/cache";
import type { MediaRecord } from "./types";
import { DEFAULT_LIMIT, runPage } from "./query";

/** The media list's own maximum page size (entry lists go up to 1,000). */
export const MAX_MEDIA_LIMIT = 100;

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 200;
const GENERIC_MIME = "application/octet-stream";
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/** The R2 key of version 1 of an item. Later versions have their own key (`versionKey`). */
export const r2Key = (id: string) => `media/${id}`;
/** The R2 key of a later version: `tag` is the upload session id or a new id, so a key is never reused. */
export const versionKey = (id: string, tag: string) => `media-v/${id}/${tag}`;

const EXT_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", xml: "application/xml", zip: "application/zip",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4",
};

export interface MediaRow {
  id: string; filename: string; mime_type: string; size: number; width: number | null; height: number | null;
  alt: string; version: number; created_at: string;
}

export const toRecord = (r: MediaRow): MediaRecord => ({
  id: r.id, filename: r.filename, mimeType: r.mime_type, size: r.size, width: r.width, height: r.height,
  alt: r.alt, version: r.version, createdAt: r.created_at,
});

// Path separators and control characters (incl. C1 and Unicode line/paragraph separators) are dropped; Unicode names are kept.
const UNSAFE_FILENAME_CHARS = /[\\\/\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// Lone surrogates (invalid UTF-16) become U+FFFD first: encodeURIComponent throws on them, and D1 would mangle them anyway.
export function sanitizeFilename(name: string): string {
  const cleaned = name.toWellFormed().replace(UNSAFE_FILENAME_CHARS, "").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "file";
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_FILENAME_LENGTH) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 20 ? Array.from(cleaned.slice(dot)) : [];
  return chars.slice(0, MAX_FILENAME_LENGTH - ext.length).concat(ext).join("");
}

// Types that say nothing about a file: the generic one, and the form types a client sends by default (curl --data-binary
// without -H sends application/x-www-form-urlencoded), so `?filename=photo.png` is still stored as image/png.
const UNINFORMATIVE_MIME = new Set([GENERIC_MIME, "application/x-www-form-urlencoded", "multipart/form-data"]);

/** Lower-cased type without parameters, or null when it is empty, malformed, generic or a form type. */
export function normalizeMime(raw: string | null | undefined): string | null {
  const m = (raw ?? "").split(";")[0].trim().toLowerCase();
  return MIME_RE.test(m) && !UNINFORMATIVE_MIME.has(m) ? m : null;
}

/** Whether a file passes a file field's `accept` list: an entry is `type/subtype`, `type/*` or `.ext` (case-insensitive). An empty list accepts everything. */
export function acceptMatches(accept: string[], mimeType: string, filename: string): boolean {
  if (accept.length === 0) return true;
  const mime = mimeType.toLowerCase();
  const name = filename.toLowerCase();
  return accept.some((raw) => {
    const a = raw.toLowerCase();
    if (a.startsWith(".")) return name.endsWith(a);
    return a.endsWith("/*") ? mime.startsWith(a.slice(0, -1)) : mime === a;
  });
}

export function mimeFromFilename(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return (dot >= 0 && EXT_MIME[filename.slice(dot + 1).toLowerCase()]) || GENERIC_MIME;
}

/** The 20 MB cap of the buffered inputs (multipart form, base64). Streamed inputs have none of their own. */
export function checkBufferedSize(bytes: number): void {
  if (bytes > MAX_MEDIA_BYTES) {
    throw new FemtoError("payload_too_large", "File is too large (limit 20MB)", { hint: "Use a file of 20MB or less." });
  }
}

export const mediaNotFound = (id: string) =>
  new FemtoError("not_found", `Media "${id}" not found`, { hint: "Call list_media to see the existing media." });

async function findRow(ctx: Ctx, id: string): Promise<MediaRow | null> {
  return ctx.db.prepare("SELECT * FROM media WHERE id = ? AND deleted_at IS NULL").bind(id).first<MediaRow>();
}

export interface UploadInput { bytes: Uint8Array; filename: string; mimeType?: string; alt?: string }
/** `dedupe`: bytes a live item already holds as its current version return that item (`existing: true`) instead of a new one. */
export interface UploadOptions { dedupe?: boolean }
export type UploadedMedia = MediaRecord & { existing?: true };

const MD5_RE = /^[0-9a-f]{32}$/;

/**
 * The hex MD5 that R2 computed for a stored object, or null when it has none (a multipart object). R2 hashes the bytes
 * itself, so the Worker spends no CPU on it and a client cannot forge it.
 */
export function md5Hex(obj: R2Object | null): string | null {
  const md5 = obj?.checksums?.md5;
  return md5 ? [...new Uint8Array(md5)].map((b) => b.toString(16).padStart(2, "0")).join("") : null;
}

/** Validates the bytes and writes the R2 object; returns the row to store and R2's MD5 of the object. No D1 access. */
async function putMediaObject(ctx: Ctx, input: UploadInput, id: string): Promise<{ media: MediaRecord; md5: string | null }> {
  checkBufferedSize(input.bytes.byteLength);
  const filename = sanitizeFilename(input.filename);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(filename);
  const dims = imageSize(input.bytes, mimeType);
  const stored = await ctx.bucket.put(r2Key(id), input.bytes, { httpMetadata: { contentType: mimeType } });
  return {
    media: {
      id, filename, mimeType, size: input.bytes.byteLength, width: dims?.width ?? null, height: dims?.height ?? null,
      alt: input.alt ?? "", version: 1, createdAt: ctx.now().toISOString(),
    },
    md5: md5Hex(stored),
  };
}

/** Live media whose current version has these bytes (MD5 and size), for the SQL of a lookup. */
const SAME_BYTES =
  "FROM media m JOIN media_versions v ON v.media_id = m.id AND v.version = m.version " +
  "WHERE m.deleted_at IS NULL AND v.md5 = ? AND v.size = ?";

/**
 * Deletes the object at `key` after the write of the row that would point at it failed: no row points at it, so nothing
 * could ever delete it later (and a non-empty bucket blocks destroy). A busy-database error that may have come after the
 * write committed (`unavailable`, not retrySafe) is checked first by reading the row (`rowSql` with `id`): the object is
 * deleted only when the row is confirmed absent, and kept if that read fails too. An object no row points at is
 * harmless; a row without its object is not.
 */
export async function deleteUnwrittenObject(ctx: Ctx, err: unknown, key: string, rowSql: string, id: string): Promise<void> {
  if (err instanceof FemtoError && err.code === "unavailable" && err.retrySafe === false) {
    let absent = false;
    try {
      absent = (await ctx.db.prepare(rowSql).bind(id).first()) === null;
    } catch {
      // Unknown: keep the object.
    }
    if (!absent) return;
  }
  await ctx.bucket.delete(key).catch(() => {});
}

/**
 * Writes the media row and its version-1 row for an object already stored at `media/<id>`, in one batch. If that fails,
 * the object is deleted (see deleteUnwrittenObject).
 *
 * With `dedupe` and an MD5, the rows are written only when no live item's current version has the same bytes; the check
 * and the insert run in the batch's one transaction, so two concurrent uploads of the same bytes make one item. On a
 * match the object just stored is deleted and the oldest match is returned with `existing: true` (its own alt and
 * filename kept).
 */
export async function insertMediaRows(
  ctx: Ctx, m: MediaRecord, createdBy: string | null, md5: string | null, opts: UploadOptions = {},
): Promise<UploadedMedia> {
  const dedupe = opts.dedupe === true && md5 !== null;
  const values = [m.id, m.filename, m.mimeType, m.size, m.width, m.height, m.alt, m.createdAt];
  let row: MediaRow | undefined;
  try {
    const results = await ctx.db.batch([
      dedupe
        ? ctx.db
          .prepare(`INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL WHERE NOT EXISTS (SELECT 1 ${SAME_BYTES})`)
          .bind(...values, md5, m.size)
        : ctx.db
          .prepare("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)")
          .bind(...values),
      // Only when the item was written (with dedupe it may not be).
      ctx.db
        .prepare(
          "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by, md5) " +
            "SELECT ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM media WHERE id = ?)",
        )
        .bind(m.id, r2Key(m.id), m.filename, m.mimeType, m.size, m.width, m.height, m.createdAt, createdBy, md5, m.id),
      // The item just written, or (dedupe) the oldest live item with the same bytes: the new one if it was written.
      dedupe
        ? ctx.db.prepare(`SELECT m.* ${SAME_BYTES} ORDER BY m.created_at, m.rowid LIMIT 1`).bind(md5, m.size)
        : ctx.db.prepare("SELECT * FROM media WHERE id = ?").bind(m.id),
    ]);
    row = results[2].results[0] as MediaRow | undefined;
    if (!row) throw new Error(`Media "${m.id}" was not written`);
  } catch (e) {
    await deleteUnwrittenObject(ctx, e, r2Key(m.id), "SELECT 1 FROM media WHERE id = ?", m.id);
    throw e;
  }
  if (row.id === m.id) return toRecord(row);
  // Best effort: the answer is the existing item either way, and a failed delete leaves only an object no row points at.
  await ctx.bucket.delete(r2Key(m.id)).catch(() => {});
  return { ...toRecord(row), existing: true };
}

export async function uploadMedia(ctx: Ctx, input: UploadInput, opts?: UploadOptions): Promise<UploadedMedia> {
  assertStaff(ctx);
  const { media, md5 } = await putMediaObject(ctx, input, newId("m"));
  return insertMediaRows(ctx, media, ctx.user?.id ?? null, md5, opts);
}

export interface Base64Input { base64: string; filename: string; mimeType?: string; alt?: string }

export async function uploadMediaBase64(ctx: Ctx, input: Base64Input, opts?: UploadOptions): Promise<UploadedMedia> {
  assertStaff(ctx);
  return uploadMedia(ctx, decodeBase64(input), opts);
}

/** The bytes of a base64 upload (a data: URL is accepted; its type is used when mimeType is not given). */
export function decodeBase64(input: Base64Input): UploadInput {
  let b64 = input.base64.replace(/\s+/g, "");
  let mimeType = input.mimeType;
  const data = /^data:([^;,]*)(?:;[^,]*)?;base64,/i.exec(b64);
  if (data) {
    mimeType ??= data[1];
    b64 = b64.slice(data[0].length);
  }
  const invalid = () =>
    new FemtoError("bad_request", "Invalid base64", { hint: "Use standard base64 (A-Z a-z 0-9 + /)." });
  // Cheap character check first; atob below is the authority on padding and length (it throws on "AA=", "A==", ...).
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw invalid();
  checkBufferedSize((b64.length * 3) / 4 - 3); // before decoding, so a huge string is not expanded
  let raw: string;
  try {
    raw = atob(b64);
  } catch {
    throw invalid();
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return { bytes, filename: input.filename, mimeType, alt: input.alt };
}

export async function getMediaRecord(ctx: Ctx, id: string): Promise<MediaRecord> {
  assertStaff(ctx);
  const row = await findRow(ctx, id);
  if (!row) throw mediaNotFound(id);
  return toRecord(row);
}

export async function updateMedia(ctx: Ctx, id: string, patch: { alt?: string }): Promise<MediaRecord> {
  assertCanChangeMedia(ctx);
  const current = await getMediaRecord(ctx, id); // checks existence
  if (patch.alt === undefined) return current;
  await ctx.db.prepare("UPDATE media SET alt = ? WHERE id = ? AND deleted_at IS NULL").bind(patch.alt, id).run();
  return { ...current, alt: patch.alt };
}

/**
 * Live media, newest first. With `md5` and `size` (both or neither), only the items whose current version has those
 * bytes: a client asks this before sending a file the site may already hold. The answer then echoes `md5` and `size`.
 * `hasMore`: a next page exists. `total` (every match counted) only when `params.total` asks for it.
 */
export async function listMedia(
  ctx: Ctx, params: { limit?: number; offset?: number; md5?: string; size?: number; total?: boolean },
): Promise<{ items: MediaRecord[]; limit: number; offset: number; hasMore: boolean; total?: number; md5?: string; size?: number }> {
  assertStaff(ctx);
  const clamp = (v: number | undefined, fallback: number, min: number, max: number) =>
    v === undefined || !Number.isFinite(v) ? fallback : Math.min(max, Math.max(min, Math.floor(v)));
  const limit = clamp(params.limit, DEFAULT_LIMIT, 1, MAX_MEDIA_LIMIT);
  const offset = clamp(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const match = sameBytesFilter(params);
  // Oldest first for a same-bytes match, like the match a duplicate upload returns (insertMediaRows), so a client that checks first gets the same item.
  const [page, count] = match
    ? [
      ctx.db.prepare(`SELECT m.* ${SAME_BYTES} ORDER BY m.created_at, m.rowid LIMIT ? OFFSET ?`).bind(match.md5, match.size, limit + 1, offset),
      () => ctx.db.prepare(`SELECT COUNT(*) AS n ${SAME_BYTES}`).bind(match.md5, match.size),
    ]
    : [
      ctx.db
        .prepare("SELECT * FROM media WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
        .bind(limit + 1, offset),
      () => ctx.db.prepare("SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL"),
    ];
  const { rows, ...rest } = await runPage<MediaRow>(ctx.db, page, limit, params.total ? count : undefined);
  return {
    items: rows.map(toRecord),
    limit,
    offset,
    ...rest,
    // The filter that was applied, so a client can tell this answer from a server that ignores md5 and size.
    ...(match && { md5: match.md5, size: match.size }),
  };
}

/** The md5 + size filter of listMedia (lower-cased md5), null when neither is given; validation_failed otherwise. */
function sameBytesFilter(params: { md5?: string; size?: number }): { md5: string; size: number } | null {
  if (params.md5 === undefined && params.size === undefined) return null;
  const issues: Issue[] = [];
  const md5 = params.md5?.toLowerCase();
  if (md5 === undefined || !MD5_RE.test(md5)) {
    issues.push({ path: "md5", message: "md5 must be the MD5 of the file as 32 hex digits, given together with size", expected: "32 hex digits", received: params.md5 });
  }
  if (params.size === undefined || !Number.isSafeInteger(params.size) || params.size < 0) {
    issues.push({ path: "size", message: "size must be the file size in bytes, given together with md5", expected: "integer >= 0", received: params.size });
  }
  if (issues.length) throw invalid(issues);
  return { md5: md5!, size: params.size! };
}

// Types that cannot run script on the CMS origin. Everything else (SVG, HTML, JS, ...) is forced to download.
const INLINE_SAFE = /^(image\/(?!svg\+xml$)[^/]+|application\/pdf|video\/[^/]+|audio\/[^/]+|text\/plain)$/;

// RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * unescaped, which are not allowed.
const encodeRfc5987 = (s: string) => encodeURIComponent(s.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const notFound = () =>
  Response.json({ error: { code: "not_found", message: "Media not found" } }, { status: 404 });

interface ServeTarget { version: number; key: string; filename: string; mimeType: string; size: number }

interface ServeRow {
  id: string; filename: string; mime_type: string; size: number; version: number;
  v_version: number | null; v_key: string | null; v_filename: string | null; v_mime_type: string | null; v_size: number | null;
}

/**
 * The version to serve and whether it was asked for by number and exists (so its bytes are immutable), or null when the
 * item is missing or trashed. One statement: the live row joined to the requested version, else to the current one, so a
 * version that is gone (or never was) serves the latest and a page that still links it keeps working.
 */
async function serveTarget(ctx: Ctx, id: string, requested: string | null): Promise<{ target: ServeTarget; pinned: boolean } | null> {
  const v = requested !== null && /^[1-9][0-9]{0,8}$/.test(requested) ? Number(requested) : null;
  const row = await ctx.db
    .prepare(
      `SELECT m.id, m.filename, m.mime_type, m.size, m.version, v.version AS v_version, v.r2_key AS v_key,
        v.filename AS v_filename, v.mime_type AS v_mime_type, v.size AS v_size
      FROM media m LEFT JOIN media_versions v ON v.media_id = m.id
        AND v.version = COALESCE((SELECT version FROM media_versions WHERE media_id = m.id AND version = ?), m.version)
      WHERE m.id = ? AND m.deleted_at IS NULL`,
    )
    .bind(v, id).first<ServeRow>();
  if (!row) return null;
  if (row.v_version !== null) {
    return {
      pinned: v !== null && row.v_version === v,
      target: { version: row.v_version, key: row.v_key!, filename: row.v_filename!, mimeType: row.v_mime_type!, size: row.v_size! },
    };
  }
  // An old Worker wrote this row without a version row (upgrade window): the current version is the row itself at media/<id>.
  return {
    pinned: v !== null && v === row.version,
    target: { version: row.version, key: r2Key(row.id), filename: row.filename, mimeType: row.mime_type, size: row.size },
  };
}

type ByteRange = { start: number; end: number } | "unsatisfiable" | null;

/** One `bytes=` range. null = serve the whole file (no header, another unit, malformed, or several ranges). */
function parseRange(header: string | null, size: number): ByteRange {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Number(m[2]);
  if (m[2] !== "" && end < start) return null;
  return start >= size ? "unsatisfiable" : { start, end: Math.min(end, size - 1) };
}

/**
 * Public delivery (no role check). Trashed or missing media is a 404.
 * `?v=<n>` of an existing version is immutable (a year); the stable URL, or a version that is gone, is the latest (60 s).
 */
export async function serveMedia(
  ctx: Ctx, id: string, req: { version: string | null; range: string | null; ifRange: string | null; ifNoneMatch: string | null; head?: boolean },
): Promise<Response> {
  const served = await serveTarget(ctx, id, req.version);
  if (!served) return notFound();
  const { target, pinned } = served;
  const etag = `"${id}-v${target.version}"`;
  const cache = pinned ? "public, max-age=31536000, immutable" : PUBLIC_CACHE_CONTROL;
  if (etagMatches(req.ifNoneMatch ?? undefined, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cache } });
  }

  // If-Range (RFC 9110): the range holds only while the file is still the one the client has. A weak tag or a date never
  // matches our strong ETag, and a mismatch means the full body, so a resumed download cannot splice two versions.
  const range = req.ifRange !== null && req.ifRange.trim() !== etag ? null : parseRange(req.range, target.size);
  const headers: Record<string, string> = {
    "Cache-Control": cache,
    ETag: etag,
    "Accept-Ranges": "bytes",
  };
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${target.size}` } });
  }
  const object = req.head
    ? await ctx.bucket.head(target.key)
    : await ctx.bucket.get(target.key, range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined);
  if (!object) return notFound();
  const inline = INLINE_SAFE.test(target.mimeType);
  Object.assign(headers, {
    "Content-Type": inline ? target.mimeType : GENERIC_MIME,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeRfc5987(target.filename)}`,
    "X-Content-Type-Options": "nosniff",
  });
  if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${target.size}`;
  headers["Content-Length"] = String(range ? range.end - range.start + 1 : object.size);
  return new Response("body" in object ? (object.body as ReadableStream) : null, { status: range ? 206 : 200, headers });
}
