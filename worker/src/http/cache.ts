import type { Context } from "hono";
import type { Ctx } from "../core/context";
import type { AuthEnv } from "./auth";

const PUBLIC_CACHE_CONTROL = "public, max-age=60";
const PRIVATE_CACHE_CONTROL = "private, no-store";

async function weakEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `W/"${hex}"`;
}

/** Weak comparison (RFC 9110): `*` matches anything, otherwise any listed tag equal to ours ignoring the `W/` prefix. */
function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
}

function jsonResponse(body: string, headers: Record<string, string>): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json; charset=UTF-8", ...headers } });
}

/**
 * Builds the JSON response for a read.
 * - public caller: `Cache-Control: public, max-age=60` and a weak ETag (304 on a matching If-None-Match).
 * - a caller with a key (any role) or a `?preview=` request: `private, no-store`, no ETag.
 * CORS headers are added by the middleware around the returned response.
 */
export async function withPublicCache(c: Context<AuthEnv>, ctx: Ctx, compute: () => Promise<unknown>): Promise<Response> {
  const url = new URL(c.req.url);
  if (ctx.role !== "public" || url.searchParams.has("preview")) {
    return jsonResponse(JSON.stringify(await compute()), { "Cache-Control": PRIVATE_CACHE_CONTROL });
  }

  const body = JSON.stringify(await compute());
  const etag = await weakEtag(body);
  if (etagMatches(c.req.header("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": PUBLIC_CACHE_CONTROL } });
  }
  return jsonResponse(body, { ETag: etag, "Cache-Control": PUBLIC_CACHE_CONTROL });
}
