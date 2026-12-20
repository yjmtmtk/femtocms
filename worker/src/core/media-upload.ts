// Uploads that never hold a whole file in Worker memory: a raw body streamed into R2, multipart sessions (a part per
// request, so files larger than a request body can go up), and URL import (streamed, or cut into parts when the source
// sends no length). The buffered input (base64) stays in media.ts with its 20 MB cap.
import { assertCanCopyPublic, assertStaff } from "./access";
import { requireAdmin } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { findOpenMedia } from "./media-access";
import { MEDIA_ID_RE, newId } from "./ids";
import { imageSize } from "./image-size";
import {
  altOnReplace, changeableMedia, checkBufferedSize, deleteUnwrittenObject, insertMediaRows, md5Hex, mediaNotFound, mimeFromFilename, normalizeMime,
  PRIVATE_SHAPE, r2Key, sanitizeFilename, serveTarget, toRecord, versionKey, type UploadInput, type UploadOptions,
} from "./media";
import { addVersion, assertKeepsImage } from "./media-versions";
import { assertOnce, checkUploadFits, declaredFile, resolveUploadField, uploadCollection, type UploadField } from "./media-forms";
import { sweepOrphanUploads } from "./media-delete";
import { IMPORT_FILE_HINT, noRecord } from "./message";
import { assertInScope } from "./scope";
import { assertEmptySite, refuseChildTransfer } from "./transfer";
import type { MediaRecord } from "./types";

/** Size of every part of a session except the last (R2: ≥ 5 MiB, all equal but the last; well under the 100 MB request body). */
export const UPLOAD_PART_SIZE = 33554432;
export const UPLOAD_TTL_MS = 86400000;
const MAX_PARTS = 10_000;
const MiB = 1024 * 1024;
/** R2's largest part of a multipart upload (5 GiB). */
const R2_MAX_PART = 5 * 1024 * MiB;
/** A copy's most parts: two binding calls each (a ranged get and an uploadPart), well inside 1,000 per request (Free plan). */
const COPY_MAX_PARTS = 400;
/** Bytes read ahead for image dimensions: a JPEG frame header can sit after long EXIF and ICC segments. */
const HEAD_BYTES = 256 * 1024;
/** Expired sessions cleaned per call (session start, usage), so a backlog cannot use up the request's subrequests. */
const CLEANUP_BATCH = 20;

export type StreamInput = { body: ReadableStream<Uint8Array>; size: number; filename: string; mimeType?: string; alt?: string };
type Target = { replace: string };
/**
 * The stored item, or the new version of the replaced one; `warning` names a changed file type on a replace. `existing`:
 * the upload (with `dedupe`) found a live item with the same bytes, and `media` is that item.
 */
export type Stored = { media: MediaRecord; warning?: string; existing?: true };

interface Prepared { id: string; key: string; filename: string; mimeType: string; replace: boolean }

/**
 * Stores `body` through a native FixedLengthStream of `length` bytes, as R2 needs a length up front. The pipe runs in the
 * runtime, not in JS, so a large file costs almost no CPU time (Free plan: 10 ms per request). A body that ends early
 * or runs past `length` fails the store; since R2 may already have kept the first `length` bytes by then (workerd does),
 * `key` (when given) is deleted on any failure. Resolves only when the body was exactly `length` bytes.
 */
async function storeExactly<T>(
  body: ReadableStream<Uint8Array>, length: number, store: (stream: ReadableStream<Uint8Array>) => Promise<T>,
  fail: (e: unknown) => FemtoError, bucket?: R2Bucket, key?: string,
): Promise<T> {
  const fixed = new FixedLengthStream(length);
  const piped = body.pipeTo(fixed.writable).then(() => undefined, (e: unknown) => e ?? new Error("the body failed"));
  let stored: T;
  try {
    stored = await store(fixed.readable);
  } catch (e) {
    if (key) await bucket!.delete(key).catch(() => {});
    throw fail(e);
  }
  // Stored, yet the body did not end cleanly (it ran past `length`): what R2 kept is not the whole file.
  const err = await piped;
  if (err !== undefined) {
    if (key) await bucket!.delete(key).catch(() => {});
    throw fail(err);
  }
  return stored;
}

const notStored = (length: number) => (e: unknown) =>
  new FemtoError("bad_request", `The file was not stored: ${message(e)}`, {
    hint: `The body must be exactly ${length} bytes, as its Content-Length says.`,
  });

const emptyStream = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The first bytes of a stored image, for its dimensions (nothing for other types). Read back from R2 after the store,
 * so the upload itself never passes through JS.
 */
async function readHead(bucket: R2Bucket, key: string, size: number, mimeType: string): Promise<Uint8Array> {
  if (!mimeType.startsWith("image/") || size === 0) return new Uint8Array();
  const obj = await bucket.get(key, { range: { offset: 0, length: Math.min(HEAD_BYTES, size) } });
  if (!obj) throw new Error(`The stored file ${key} is missing`);
  return new Uint8Array(await obj.arrayBuffer());
}

/** The item a replace goes to: it must exist now, and the caller have an editor's rights on it. Checked before any byte is read or fetched. */
async function replaceTarget(ctx: Ctx, target: Target): Promise<MediaRecord> {
  return toRecord(await changeableMedia(ctx, target.replace));
}

/**
 * Who may stream a file in: staff, and a submitter only for a form field (`opts.field`, private, a new item). A submitter
 * never reaches a replace, an import, a URL, base64 or a session (those check assertStaff themselves).
 */
function assertCanStream(ctx: Ctx, target: Target | undefined, opts: UploadOptions | undefined): void {
  if (ctx.role === "submitter" && !target && opts?.field !== undefined && typeof opts.private === "string") return;
  assertStaff(ctx);
}

/** The cleaned name and type, the target check and the R2 key the file goes to (the caller has checked who may upload). */
async function prepare(ctx: Ctx, input: { filename: string; mimeType?: string }, target?: Target): Promise<Prepared> {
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

/**
 * Writes the rows for a stored object: a new item (version 1), or the next version of the target. On a failure the
 * object is deleted unless its row may have been written (see deleteUnwrittenObject). `md5` is R2's (null for a multipart object); `dedupe` and
 * `private` apply to a new item only (see insertMediaRows): a replace keeps the item's collection.
 */
async function finish(
  ctx: Ctx, p: Prepared, size: number, alt: string, createdBy: string | null, md5: string | null, opts?: UploadOptions,
): Promise<Stored> {
  try {
    const { width, height } = dimensions(await readHead(ctx.bucket, p.key, size, p.mimeType), p.mimeType);
    if (p.replace) {
      return await addVersion(ctx, p.id, { r2Key: p.key, filename: p.filename, mimeType: p.mimeType, size, width, height, md5 });
    }
    const { existing, ...media } = await insertMediaRows(ctx, {
      id: p.id, filename: p.filename, mimeType: p.mimeType, size, width, height, alt, version: 1,
      createdAt: ctx.now().toISOString(), private: opts?.private ?? false,
    }, createdBy, md5, opts);
    return existing ? { media, existing } : { media };
  } catch (e) {
    await (p.replace
      ? deleteUnwrittenObject(ctx, e, p.key, "SELECT 1 FROM media_versions WHERE r2_key = ?", p.key)
      : deleteUnwrittenObject(ctx, e, p.key, "SELECT 1 FROM media WHERE id = ?", p.id));
    throw e;
  }
}

/** A replace keeps the item's collection, and an import session writes no row: `private` there is refused, never ignored. */
const refusePrivateOn = (what: string, value: unknown) => {
  if (value !== undefined) {
    throw new FemtoError("bad_request", `private cannot be set on ${what}`, {
      hint: what === "an import"
        ? "An import sets each file's collection from the export's media list. Leave private out."
        : "The collection is set when a file is first uploaded; a replace keeps the item's collection. Leave private out.",
    });
  }
};

const checkSize = (size: number) => {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw invalid([{ path: "size", message: "size must be a whole number of bytes", expected: "integer >= 0", received: size }]);
  }
};

/** Streams a body of known length into R2 (no cap of our own); a new item, or a new version with `target.replace`. */
export async function streamUpload(ctx: Ctx, input: StreamInput, target?: Target, opts?: UploadOptions): Promise<Stored> {
  assertCanStream(ctx, target, opts); // first: the role decides before any other check can answer
  if (target) refusePrivateOn("a replace", opts?.private);
  checkSize(input.size);
  const p = await prepare(ctx, input, target);
  const stored = await storeExactly(
    input.body, input.size, (s) => ctx.bucket.put(p.key, s, { httpMetadata: { contentType: p.mimeType } }), notStored(input.size), ctx.bucket, p.key,
  );
  return finish(ctx, p, input.size, input.alt ?? "", ctx.user?.id ?? null, md5Hex(stored), opts);
}

/**
 * The file of an imported item, streamed into R2 at `media/<id>` (no cap of our own, no row: POST /api/import writes
 * it, taking the size from R2). Admin and an empty site only, like import itself, so no file a row points at can be overwritten.
 */
export async function putImportFile(ctx: Ctx, id: string, input: StreamInput): Promise<void> {
  requireAdmin(ctx);
  refuseChildTransfer(ctx);
  if (!MEDIA_ID_RE.test(id)) {
    throw new FemtoError("bad_request", `Invalid media id format: "${id}"`, { hint: "Use m_ followed by 12 lowercase letters or digits (example: m_0123456789ab)." });
  }
  checkSize(input.size);
  await assertEmptySite(ctx);
  const mimeType = normalizeMime(input.mimeType) ?? mimeFromFilename(sanitizeFilename(input.filename));
  await storeExactly(
    input.body, input.size, (s) => ctx.bucket.put(r2Key(id), s, { httpMetadata: { contentType: mimeType } }), notStored(input.size), ctx.bucket, r2Key(id),
  );
}

/**
 * Writes chunks the caller already holds into `store` through a FixedLengthStream of their total length: R2 reads the
 * chunks themselves, so no byte is copied in JS.
 */
async function storeChunks<T>(chunks: Uint8Array[], length: number, store: (stream: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const fixed = new FixedLengthStream(length);
  const writer = fixed.writable.getWriter();
  const stored = store(fixed.readable);
  const writing = (async () => {
    for (const c of chunks) await writer.write(c);
    await writer.close();
  })();
  try {
    return (await Promise.all([stored, writing]))[0];
  } catch (e) {
    await writer.abort(e).catch(() => {});
    stored.catch(() => {});
    writing.catch(() => {});
    throw e;
  }
}

/**
 * Stores a body of unknown length without holding more than one part: the chunks are kept as they arrived (never
 * copied) until more than UPLOAD_PART_SIZE is held, and only then does it become a multipart upload whose parts are
 * cut from those chunks (so a small file is one plain put). Returns the size, and R2's MD5 of a file that went up in one
 * put (null for a multipart one, which R2 gives no MD5).
 */
async function putUnknownLength(
  bucket: R2Bucket, key: string, source: ReadableStream<Uint8Array>, contentType: string,
): Promise<{ size: number; md5: string | null }> {
  const reader = source.getReader();
  const parts: R2UploadedPart[] = [];
  let mp: R2MultipartUpload | null = null;
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  let done = false;
  /** The first `n` held bytes as chunk views; a chunk that straddles the cut is split with subarray (no copy). */
  const take = (n: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    let i = 0;
    for (; n > 0; i++) {
      const c = held[i];
      if (c.byteLength <= n) {
        out.push(c);
        n -= c.byteLength;
      } else {
        out.push(c.subarray(0, n));
        held[i] = c.subarray(n);
        n = 0;
        break;
      }
    }
    held = held.slice(i);
    return out;
  };
  try {
    while (!done) {
      // A part is sent only once more bytes are held than it takes, so the last part is never empty.
      while (!done && heldBytes <= UPLOAD_PART_SIZE) {
        const r = await reader.read();
        if (r.done) done = true;
        else if (r.value.byteLength > 0) {
          held.push(r.value);
          heldBytes += r.value.byteLength;
        }
      }
      while (heldBytes > UPLOAD_PART_SIZE) {
        mp ??= await bucket.createMultipartUpload(key, { httpMetadata: { contentType } });
        const upload = mp;
        const chunks = take(UPLOAD_PART_SIZE);
        heldBytes -= UPLOAD_PART_SIZE;
        parts.push(await storeChunks(chunks, UPLOAD_PART_SIZE, (s) => upload.uploadPart(parts.length + 1, s)));
      }
    }
    const size = parts.length * UPLOAD_PART_SIZE + heldBytes;
    if (!mp) {
      const stored = await (heldBytes === 0
        ? bucket.put(key, new Uint8Array(), { httpMetadata: { contentType } })
        : storeChunks(held, heldBytes, (s) => bucket.put(key, s, { httpMetadata: { contentType } })));
      return { size, md5: md5Hex(stored) };
    }
    const upload = mp;
    parts.push(await storeChunks(held, heldBytes, (s) => upload.uploadPart(parts.length + 1, s)));
    await mp.complete(parts);
    return { size, md5: null };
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
  ctx: Ctx, input: { url: string; filename?: string; alt?: string }, target?: Target, opts?: UploadOptions,
): Promise<Stored> {
  assertStaff(ctx);
  if (target) refusePrivateOn("a replace", opts?.private);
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
    return streamUpload(ctx, { body, size: Number(declared), filename, mimeType, alt: input.alt }, target, opts);
  }
  let p: Prepared;
  try {
    p = await prepare(ctx, { filename, mimeType }, target);
  } catch (e) {
    await body.cancel().catch(() => {});
    throw e;
  }
  let stored: { size: number; md5: string | null };
  try {
    stored = await putUnknownLength(ctx.bucket, p.key, body, p.mimeType);
  } catch (e) {
    throw badUrl(input.url, `Reading the file failed: ${message(e)}`);
  }
  return finish(ctx, p, stored.size, input.alt ?? "", ctx.user?.id ?? null, stored.md5, opts);
}

// --- copy ----------------------------------------------------------------------------------------

/** The part size of a copy of `size` bytes: UPLOAD_PART_SIZE, or whole MiB large enough for COPY_MAX_PARTS parts. */
export const copyPartSize = (size: number): number => Math.max(UPLOAD_PART_SIZE, Math.ceil(size / COPY_MAX_PARTS / MiB) * MiB);

const notCopied = (e: unknown) =>
  e instanceof FemtoError ? e : new FemtoError("unavailable", `The file was not copied: ${message(e)}`, {
    hint: "Nothing was stored. Try again.", retrySafe: true,
  });

/**
 * Copies the object at `from` (`size` bytes) to `to` inside R2: the bytes are piped from a get into a put, never read by
 * JS. Up to UPLOAD_PART_SIZE one put (R2's MD5 kept); larger, a multipart upload of ranged gets (no MD5), aborted on any
 * failure. A missing source object is `missing()`, with nothing stored.
 */
async function copyObject(
  bucket: R2Bucket, from: string, to: string, size: number, contentType: string, missing: () => FemtoError,
): Promise<{ size: number; md5: string | null }> {
  if (size <= UPLOAD_PART_SIZE) {
    const obj = await bucket.get(from);
    if (!obj) throw missing();
    const stored = await storeExactly(obj.body, obj.size, (s) => bucket.put(to, s, { httpMetadata: { contentType } }), notCopied, bucket, to);
    return { size: obj.size, md5: md5Hex(stored) };
  }
  const partSize = copyPartSize(size);
  const parts: R2UploadedPart[] = [];
  let mp: R2MultipartUpload | null = null;
  try {
    for (let offset = 0; offset < size; offset += partSize) {
      const length = Math.min(partSize, size - offset);
      const obj = await bucket.get(from, { range: { offset, length } });
      if (!obj) throw missing();
      mp ??= await bucket.createMultipartUpload(to, { httpMetadata: { contentType } });
      const upload = mp;
      parts.push(await storeExactly(obj.body, length, (s) => upload.uploadPart(parts.length + 1, s), notCopied));
    }
    await mp!.complete(parts);
  } catch (e) {
    await mp?.abort().catch(() => {});
    throw notCopied(e);
  }
  return { size, md5: null };
}

/**
 * Copies a media file into a new item, inside R2: private to the collection `input.private` names (the upload rule:
 * live, not public, in the caller's scope, guarded insert) or public (`false`). Staff only; the source must be one the
 * caller may open (else the missing-id answer). A private source copied public needs the rights of making it public in
 * place (an editor's rights on it, canChangeMediaOf), else forbidden. The copy holds the source's current version
 * (version 1), its filename, type and alt; the caller is its uploader; never deduplicated. Logged `media.copy` with the insert.
 */
export async function copyMedia(ctx: Ctx, id: string, input: { private?: unknown }): Promise<MediaRecord> {
  assertStaff(ctx);
  // The strings read as in a query: "false" is false (a public copy), and "true" stays a shape error like true.
  const named = input.private === "false" ? false : input.private === "true" ? true : input.private;
  if (named !== false && (typeof named !== "string" || named === "")) {
    throw invalid([{ path: "private", message: PRIVATE_SHAPE, expected: 'false | "<collection>"', received: named }]);
  }
  const source = await findOpenMedia(ctx, id);
  if (!source) throw mediaNotFound(id);
  if (named === false && source.collection !== null) assertCanCopyPublic(ctx, source.collection);
  let collection: string | null = null;
  // A target that cannot own files answers as an upload does: bad_request, the same message and hint (a scope stays a 403).
  if (typeof named === "string") collection = await uploadCollection(ctx, { private: named });
  const served = await serveTarget(ctx, source.id, null);
  if (!served) throw mediaNotFound(id);
  const size = served.target.size;
  if (copyPartSize(size) > R2_MAX_PART) {
    throw new FemtoError("payload_too_large", `File is too large to copy (limit ${COPY_MAX_PARTS} parts of ${R2_MAX_PART} bytes)`, {
      hint: "Upload it again instead (an upload session has no such limit).",
    });
  }
  const newMediaId = newId("m");
  const p: Prepared = { id: newMediaId, key: r2Key(newMediaId), filename: source.filename, mimeType: source.mime_type, replace: false };
  const stored = await copyObject(ctx.bucket, served.target.key, p.key, size, p.mimeType, () => mediaNotFound(id));
  const { media } = await finish(ctx, p, stored.size, source.alt, ctx.user?.id ?? null, stored.md5, {
    private: collection ?? undefined, dedupe: false, copiedFrom: source.id,
  });
  return media;
}

const SUBMITTER_QUERY = ["filename", "for", "private"];

const refuseQuery = (name: string) =>
  new FemtoError("bad_request", `"${name}" cannot be used by a submitter key`, {
    hint: "A submitter key sends only filename and for (private, if sent, names the same collection).",
  });

/**
 * A submitter key's upload: the raw file for a form field (`input` is null for any other body). Always private and the
 * submitter's own, never deduped, and the answer is its id and nothing else. A field without maxSize refuses it, and a file
 * over maxSize is refused by its declared length before a byte is stored. Once stored, it sweeps the form uploads no entry
 * uses (sweepOrphanUploads); the sweep is best effort, so a failure there never fails the upload.
 */
export async function submitterUpload(ctx: Ctx, query: URLSearchParams, input: StreamInput | null): Promise<{ id: string }> {
  if (!input) {
    throw new FemtoError("forbidden", "A submitter key uploads only the file itself as the body", {
      hint: "POST /api/media?filename=<name>&for=<collection>.<field> with the file as the body.",
    });
  }
  const target = query.get("for");
  if (target === null) {
    throw new FemtoError("forbidden", "A submitter key uploads a file only for a field: add for=<collection>.<field>", {
      hint: "POST /api/media?filename=<name>&for=<collection>.<field> with the file as the body.",
    });
  }
  for (const name of new Set(query.keys())) {
    if (name.startsWith("_")) continue;
    if (!SUBMITTER_QUERY.includes(name)) throw refuseQuery(name);
    assertOnce(query, name);
  }
  const f = await resolveUploadField(ctx, target);
  const at = `${f.collection}.${f.field.name}`;
  if (f.public) {
    throw new FemtoError("forbidden", "A form uploads only into a collection that is not public", {
      hint: `Make ${f.collection} private (public: false): a form's files are private.`,
    });
  }
  const collection = await uploadCollection(ctx, { private: query.get("private") ?? undefined, field: f });
  if (f.field.maxSize === undefined) {
    throw new FemtoError("forbidden", `"${at}" has no maxSize, so a form cannot upload into it`, {
      hint: "Set maxSize (bytes) on the field, so a form cannot fill the storage.",
    });
  }
  checkUploadFits(f, declaredFile(input));
  const { media } = await streamUpload(
    ctx, { body: input.body, size: input.size, filename: input.filename, mimeType: input.mimeType }, undefined, { private: collection ?? undefined, field: at },
  );
  try {
    await sweepOrphanUploads(ctx);
  } catch (e) {
    // The next upload or `media prune --apply` sweeps again; the file is stored, so the upload stands.
    console.error("orphan sweep failed", e instanceof Error ? e.message : e);
  }
  return { id: media.id };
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

// --- multipart sessions ----------------------------------------------------------------------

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

type SessionKey = Pick<UploadRow, "id" | "r2_key" | "r2_upload_id">;

/** Aborts the R2 uploads of these sessions (one already gone is fine) and deletes their rows. */
export async function dropSessions(ctx: Ctx, rows: SessionKey[]): Promise<void> {
  if (rows.length === 0) return;
  for (const r of rows) await resume(ctx, r).abort().catch(() => {});
  await ctx.db.prepare("DELETE FROM media_uploads WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(rows.map((r) => r.id))).run();
}

/**
 * Aborts and removes a few sessions past their expiry. There is no cron: this runs whenever a session starts and
 * whenever usage is read, so an abandoned upload does not hold R2 space for long.
 */
export async function cleanExpiredUploads(ctx: Ctx): Promise<void> {
  const { results } = await ctx.db
    .prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads WHERE expires_at < ? ORDER BY expires_at LIMIT ?")
    .bind(ctx.now().toISOString(), CLEANUP_BATCH)
    .all<SessionKey>();
  await dropSessions(ctx, results);
}

/** Aborts and removes every session, finished or not (reset: nothing may complete into the emptied site). */
export async function dropAllUploads(ctx: Ctx): Promise<void> {
  const { results } = await ctx.db.prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads").all<SessionKey>();
  await dropSessions(ctx, results);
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
    new FemtoError("bad_request", `Part ${n} was not stored: ${message(e)}`, {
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
