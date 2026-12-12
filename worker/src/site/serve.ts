// The attached site (`deploy --site`): its files come from the static assets binding, and HTML pages with embeds are
// rendered here before they are sent. Only GET/HEAD requests for paths femtocms does not keep arrive here.
import type { Context } from "hono";
import { createCtx } from "../core/context";
import type { Env } from "../env";
import { etagMatches, PUBLIC_CACHE_CONTROL, weakEtag } from "../http/cache";
import type { RenderedArticle } from "../render/document.js";
import { coreLoader, hasEmbeds, renderHtml } from "./render";
import type { SiteRoutes } from "./routes";

/** The path the static assets serve a page file at (html_handling "auto-trailing-slash"). */
export function assetPathFor(page: string): string {
  if (page === "index.html") return "/";
  if (page.endsWith("/index.html")) return `/${page.slice(0, -"index.html".length)}`;
  return `/${page.replace(/\.html$/, "")}`;
}

/** The canonical URL of an article: the path-style URL when its collection has a route, else the page with ?slug=. */
function canonicalFor(url: URL, routes: SiteRoutes) {
  return (article: RenderedArticle): string => {
    const item = article.item ?? {};
    const route = routes.find((r) => r.collection === article.collection);
    if (route) {
      const value = route.param === "id" ? item.id : item.slug || item.id;
      return `${url.origin}${route.pattern.replace(`{${route.param}}`, encodeURIComponent(String(value ?? article.key)))}`;
    }
    return `${url.origin}${url.pathname}?slug=${encodeURIComponent(item.slug || article.key)}`;
  };
}

/** The response as sent: 304 when the caller already has it, no body for HEAD. */
function finish(req: Request, res: Response): Response {
  const etag = res.headers.get("ETag");
  if (res.status === 200 && etag && etag.startsWith("W/") && etagMatches(req.headers.get("If-None-Match") ?? undefined, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": res.headers.get("Cache-Control") ?? PUBLIC_CACHE_CONTROL } });
  }
  return req.method === "HEAD" ? new Response(null, res) : res;
}

async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches === "undefined" ? null : (caches as unknown as { default: Cache }).default;
  } catch {
    return null;
  }
}

export async function serveSite(c: Context<{ Bindings: Env }>): Promise<Response> {
  const req = c.req.raw;
  const url = new URL(req.url);
  const preview = url.searchParams.get("preview") || undefined;
  const routes = c.env.SITE_ROUTES ?? [];

  // Rendered public pages are kept for 60 s, like public API reads; a preview is never looked up or stored.
  const cache = preview ? null : await openCache();
  const cacheKey = new Request(url.href, { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return finish(req, hit);
  }

  const res = await c.env.ASSETS!.fetch(new Request(url.href, { method: "GET", headers: req.headers }));
  const isHtml = /^text\/html\b/i.test(res.headers.get("Content-Type") ?? "");
  if (!isHtml || (res.status !== 200 && res.status !== 404)) return finish(req, res);
  const bytes = await res.arrayBuffer();
  const text = new TextDecoder().decode(bytes);
  // Pages without embeds go out byte for byte, with the asset's own headers.
  if (!hasEmbeds(text)) return finish(req, new Response(bytes, res));

  let out;
  try {
    out = await renderHtml(text, {
      load: coreLoader(createCtx(c.env, url.origin, "public"), preview),
      pageUrl: url.href,
      canonical: canonicalFor(url, routes),
    });
  } catch (err) {
    // Never a 5xx for a page that exists: send it as it is, and embed.js renders it in the browser.
    console.error(`femtocms: rendering ${url.pathname} failed:`, err);
    const fallback = new Response(bytes, res);
    if (preview) fallback.headers.set("Cache-Control", "private, no-store");
    return finish(req, fallback);
  }

  const headers = new Headers(res.headers);
  for (const h of ["Content-Length", "ETag", "Last-Modified"]) headers.delete(h);
  headers.set("Content-Type", "text/html; charset=utf-8");
  if (preview) {
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex");
  } else {
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
    headers.set("ETag", await weakEtag(out.html));
  }
  // A keyed article that is missing (or not visible) is a 404 page in its empty state.
  const status = out.article && !out.article.item ? 404 : res.status;
  const rendered = new Response(out.html, { status, headers });
  if (cache && status === 200) c.executionCtx.waitUntil(cache.put(cacheKey, rendered.clone()));
  return finish(req, rendered);
}
