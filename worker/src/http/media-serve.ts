import type { Ctx } from "../core/context";
import { GENERIC_MIME, serveTarget } from "../core/media";
import { findOpenMedia } from "../core/media-access";
import { verifyMediaLink } from "../core/media-links";
import { etagMatches, PUBLIC_CACHE_CONTROL } from "./cache";

// Types that cannot run script on the CMS origin. Everything else (SVG, HTML, JS, ...) is forced to download.
const INLINE_SAFE = /^(image\/(?!svg\+xml$)[^/]+|application\/pdf|video\/[^/]+|audio\/[^/]+|text\/plain)$/;

// RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * unescaped, which are not allowed.
const encodeRfc5987 = (s: string) => encodeURIComponent(s.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const notFound = () =>
  Response.json({ error: { code: "not_found", message: "Media not found" } }, { status: 404 });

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

/** What serveMedia needs of a request: `exp` and `sig` are the link's query parts; `head` answers HEAD (headers only). */
export interface ServeRequest {
  version: string | null; range: string | null; ifRange: string | null; ifNoneMatch: string | null; head?: boolean;
  exp: string | null; sig: string | null;
}

/**
 * Delivery. Trashed or missing media is a 404. Public media needs no credential (`caller` is never asked).
 * `?v=<n>` of an existing version is immutable (a year); the stable URL, or a version that is gone, is the latest (60 s).
 * A private item opens in two ways, each answer `private` (never kept by a shared cache): a signed link that verifies and
 * names a kept version (its seconds left; never the latest in place of a dropped version), or a key (`caller()`, null for
 * no usable key) of a user who may open it (`findOpenMedia`; `no-store`). Anything else is the answer of a missing file, and
 * the 304 comes only after access passed.
 */
export async function serveMedia(ctx: Ctx, id: string, req: ServeRequest, caller: () => Promise<Ctx | null>): Promise<Response> {
  const served = await serveTarget(ctx, id, req.version);
  if (!served) return notFound();
  const { target, pinned } = served;
  let cache = pinned ? "public, max-age=31536000, immutable" : PUBLIC_CACHE_CONTROL;
  if (served.private) {
    const left = pinned ? await verifyMediaLink(ctx, id, req.version, req.exp, req.sig) : null;
    if (left !== null) {
      cache = `private, max-age=${left}`;
    } else {
      const keyCtx = await caller();
      if (!keyCtx || !(await findOpenMedia(keyCtx, id))) return notFound();
      cache = "private, no-store";
    }
  }
  const etag = `"${id}-v${target.version}"`;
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
