import { assertCanChangeMedia, assertStaff } from "./access";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { newId } from "./ids";
import { imageSize } from "./image-size";
import { etagMatches, PUBLIC_CACHE_CONTROL } from "../http/cache";
import type { MediaRecord } from "./types";
import { DEFAULT_LIMIT, MAX_LIMIT } from "./query";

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

/** Validates the bytes and writes the R2 object; returns the row to store. No D1 access (import batches the rows itself). */
export async function putMediaObject(ctx: Ctx, input: UploadInput, id: string): Promise<MediaRecord> {
  checkBufferedSize(input.bytes.byteLength);
  const filename = sanitizeFilename(input.filename);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(filename);
  const dims = imageSize(input.bytes, mimeType);
  await ctx.bucket.put(r2Key(id), input.bytes, { httpMetadata: { contentType: mimeType } });
  return {
    id, filename, mimeType, size: input.bytes.byteLength, width: dims?.width ?? null, height: dims?.height ?? null,
    alt: input.alt ?? "", version: 1, createdAt: ctx.now().toISOString(),
  };
}

/**
 * Writes the media row and its version-1 row for an object already stored at `media/<id>`. If that fails, the object is
 * deleted: no row points at it, so nothing could ever delete it later (and a non-empty bucket blocks destroy).
 */
export async function insertMediaRows(ctx: Ctx, m: MediaRecord, createdBy: string | null): Promise<MediaRecord> {
  try {
    await ctx.db.batch([
      ctx.db
        .prepare("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)")
        .bind(m.id, m.filename, m.mimeType, m.size, m.width, m.height, m.alt, m.createdAt),
      ctx.db
        .prepare("INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(m.id, r2Key(m.id), m.filename, m.mimeType, m.size, m.width, m.height, m.createdAt, createdBy),
    ]);
  } catch (e) {
    await ctx.bucket.delete(r2Key(m.id)).catch(() => {});
    throw e;
  }
  return toRecord((await findRow(ctx, m.id))!);
}

export async function uploadMedia(ctx: Ctx, input: UploadInput): Promise<MediaRecord> {
  assertStaff(ctx);
  const m = await putMediaObject(ctx, input, newId("m"));
  return insertMediaRows(ctx, m, ctx.user?.id ?? null);
}

export interface Base64Input { base64: string; filename: string; mimeType?: string; alt?: string }

export async function uploadMediaBase64(ctx: Ctx, input: Base64Input): Promise<MediaRecord> {
  assertStaff(ctx);
  return uploadMedia(ctx, decodeBase64(input));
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

export async function listMedia(
  ctx: Ctx, params: { limit?: number; offset?: number },
): Promise<{ items: MediaRecord[]; total: number; limit: number; offset: number }> {
  assertStaff(ctx);
  const clamp = (v: number | undefined, fallback: number, min: number, max: number) =>
    v === undefined || !Number.isFinite(v) ? fallback : Math.min(max, Math.max(min, Math.floor(v)));
  const limit = clamp(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = clamp(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const [page, count] = await ctx.db.batch([
    ctx.db
      .prepare("SELECT * FROM media WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
      .bind(limit, offset),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL"),
  ]);
  return {
    items: (page.results as MediaRow[]).map(toRecord),
    total: (count.results[0] as { n: number }).n,
    limit,
    offset,
  };
}

// Types that cannot run script on the CMS origin. Everything else (SVG, HTML, JS, ...) is forced to download.
const INLINE_SAFE = /^(image\/(?!svg\+xml$)[^/]+|application\/pdf|video\/[^/]+|audio\/[^/]+|text\/plain)$/;

// RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * unescaped, which are not allowed.
const encodeRfc5987 = (s: string) => encodeURIComponent(s.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const notFound = () =>
  Response.json({ error: { code: "not_found", message: "Media not found" } }, { status: 404 });

interface ServeTarget { version: number; key: string; filename: string; mimeType: string; size: number }

/** The version to serve and whether it was asked for by number and exists (so its bytes are immutable). */
async function pickVersion(ctx: Ctx, row: MediaRow, requested: string | null): Promise<{ target: ServeTarget; pinned: boolean }> {
  const v = requested !== null && /^[1-9][0-9]{0,8}$/.test(requested) ? Number(requested) : null;
  const wanted = v ?? row.version;
  // The wanted version, else the current one: a version that is gone (or never was) serves the latest, so a page that
  // still links it keeps working.
  const found = await ctx.db
    .prepare("SELECT version, r2_key, filename, mime_type, size FROM media_versions WHERE media_id = ? AND version IN (?, ?) ORDER BY version = ? DESC LIMIT 1")
    .bind(row.id, wanted, row.version, wanted).first<{ version: number; r2_key: string; filename: string; mime_type: string; size: number }>();
  if (found) {
    return {
      pinned: v !== null && found.version === v,
      target: { version: found.version, key: found.r2_key, filename: found.filename, mimeType: found.mime_type, size: found.size },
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
  const row = await findRow(ctx, id);
  if (!row) return notFound();
  const { target, pinned } = await pickVersion(ctx, row, req.version);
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
