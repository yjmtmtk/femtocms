// Uploads that never hold a whole file in Worker memory: a raw body streamed into R2, URL import (streamed, or cut into
// parts when the source sends no length) and copies, and the rows for a stored object (finish). Multipart sessions (a part
// per request, so files larger than a request body can go up) are media-sessions.ts. The buffered input (base64) stays in
// media.ts with its 20 MB cap.
import { assertCanCopyPublic, assertStaff, requireAdmin } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { findOpenMedia } from "./media-access";
import { MEDIA_ID_RE, newId } from "./ids";
import { imageSize } from "./image-size";
import {
  changeableMedia, checkBufferedSize, deleteUnwrittenObject, insertMediaRows, md5Hex, mediaNotFound, mimeFromFilename, normalizeMime,
  PRIVATE_SHAPE, r2Key, sanitizeFilename, serveTarget, toRecord, versionKey, type UploadInput, type UploadOptions,
} from "./media";
import { addVersion, assertKeepsImage } from "./media-versions";
import { assertOnce, checkUploadFits, declaredFile, resolveUploadField, uploadCollection } from "./media-forms";
import { sweepOrphanUploads } from "./media-delete";
import { assertEmptySite, refuseChildTransfer } from "./transfer";
import type { MediaRecord } from "./types";

/** Size of every part of a session except the last (R2: ≥ 5 MiB, all equal but the last; well under the 100 MB request body). */
export const UPLOAD_PART_SIZE = 33554432;
const MiB = 1024 * 1024;
/** R2's largest part of a multipart upload (5 GiB). */
const R2_MAX_PART = 5 * 1024 * MiB;
/** A copy's most parts: two binding calls each (a ranged get and an uploadPart), well inside 1,000 per request (Free plan). */
const COPY_MAX_PARTS = 400;
/** Bytes read ahead for image dimensions: a JPEG frame header can sit after long EXIF and ICC segments. */
const HEAD_BYTES = 256 * 1024;

export type StreamInput = { body: ReadableStream<Uint8Array>; size: number; filename: string; mimeType?: string; alt?: string };
type Target = { replace: string };
/**
 * The stored item, or the new version of the replaced one; `warning` names a changed file type on a replace. `existing`:
 * the upload (with `dedupe`) found a live item with the same bytes, and `media` is that item.
 */
export type Stored = { media: MediaRecord; warning?: string; existing?: true };

export interface Prepared { id: string; key: string; filename: string; mimeType: string; replace: boolean }

/**
 * Stores `body` through a native FixedLengthStream of `length` bytes, as R2 needs a length up front. The pipe runs in the
 * runtime, not in JS, so a large file costs almost no CPU time (Free plan: 10 ms per request). A body that ends early
 * or runs past `length` fails the store; since R2 may already have kept the first `length` bytes by then (workerd does),
 * `key` (when given) is deleted on any failure. Resolves only when the body was exactly `length` bytes.
 */
export async function storeExactly<T>(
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
  new FemtoError("bad_request", `The file was not stored: ${errorMessage(e)}`, {
    hint: `The body must be exactly ${length} bytes, as its Content-Length says.`,
  });

const emptyStream = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The first bytes of a stored image, for its dimensions (nothing for other types). Read back from R2 after the store,
 * so the upload itself never passes through JS.
 */
export async function readHead(bucket: R2Bucket, key: string, size: number, mimeType: string): Promise<Uint8Array> {
  if (!mimeType.startsWith("image/") || size === 0) return new Uint8Array();
  const obj = await bucket.get(key, { range: { offset: 0, length: Math.min(HEAD_BYTES, size) } });
  if (!obj) throw new Error(`The stored file ${key} is missing`);
  return new Uint8Array(await obj.arrayBuffer());
}

/** The item a replace goes to: it must exist now, and the caller have an editor's rights on it. Checked before any byte is read or fetched. */
export async function replaceTarget(ctx: Ctx, target: Target): Promise<MediaRecord> {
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

export const dimensions = (head: Uint8Array, mimeType: string) => {
  const d = imageSize(head, mimeType);
  return { width: d?.width ?? null, height: d?.height ?? null };
};

/**
 * Writes the rows for a stored object: a new item (version 1), or the next version of the target. On a failure the
 * object is deleted unless its row may have been written (see deleteUnwrittenObject). `md5` is R2's (null for a multipart object); `dedupe` and
 * `private` apply to a new item only (see insertMediaRows): a replace keeps the item's collection.
 */
export async function finish(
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
export const refusePrivateOn = (what: string, value: unknown) => {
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
    throw badUrl(rawUrl, `Fetching failed: ${errorMessage(e)}`);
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
    throw badUrl(input.url, `Reading the file failed: ${errorMessage(e)}`);
  }
  return finish(ctx, p, stored.size, input.alt ?? "", ctx.user?.id ?? null, stored.md5, opts);
}

// --- copy ----------------------------------------------------------------------------------------

/** The part size of a copy of `size` bytes: UPLOAD_PART_SIZE, or whole MiB large enough for COPY_MAX_PARTS parts. */
export const copyPartSize = (size: number): number => Math.max(UPLOAD_PART_SIZE, Math.ceil(size / COPY_MAX_PARTS / MiB) * MiB);

const notCopied = (e: unknown) =>
  e instanceof FemtoError ? e : new FemtoError("unavailable", `The file was not copied: ${errorMessage(e)}`, {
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
