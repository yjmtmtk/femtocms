// The attached site (`deploy --site`): its files come from the static assets binding, and HTML pages with embeds are
// rendered here before they are sent. Only GET/HEAD requests for paths femtocms does not keep arrive here.
import type { Context } from "hono";
import { listCollections } from "../core/collections";
import { createCtx } from "../core/context";
import type { Env } from "../env";
import { etagMatches, PUBLIC_CACHE_CONTROL, weakEtag } from "../http/cache";
import type { RenderedArticle } from "../render/document.js";
import { hasEmbeds, renderHtml } from "../render/html";
import { coreLoader } from "./loader";
import { assetPathFor, matchRoute, type SiteRoutes } from "./routes";

/** The origin of each collection's absolute href, from the collections as they are now (as the sitemap and feeds read them). */
export function hrefOrigins(collections: { name: string; href?: string | null }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of collections) {
    try {
      if (c.href) out.set(c.name, new URL(c.href).origin);
    } catch { /* not an absolute URL: no origin */ }
  }
  return out;
}

/**
 * The canonical URL of an article: the path-style URL on its href's origin when its collection has a route (so the
 * workers.dev address and the custom domain name one URL, and a changed href shows at once), else the page with ?slug=
 * on the host that was asked. `origins` comes from hrefOrigins; without an origin there, the host that was asked.
 */
export function canonicalFor(url: URL, routes: SiteRoutes, origins: Map<string, string>) {
  return (article: RenderedArticle): string => {
    const item = article.item ?? {};
    const route = routes.find((r) => r.collection === article.collection);
    if (route) {
      const value = route.param === "id" ? item.id : item.slug || item.id;
      return `${origins.get(route.collection) ?? url.origin}${route.pattern.replace(`{${route.param}}`, encodeURIComponent(String(value ?? article.key)))}`;
    }
    return `${url.origin}${url.pathname}?slug=${encodeURIComponent(item.slug || item.id || article.key)}`;
  };
}

/**
 * The response as sent: 304 when the caller already has it (the rendered page's weak ETag, or a file's own ETag when it
 * goes out as it is), no body for HEAD. Conditional requests are answered here only, never by the assets binding.
 */
function finish(req: Request, res: Response): Response {
  const etag = res.headers.get("ETag");
  if (res.status === 200 && etag && etagMatches(req.headers.get("If-None-Match") ?? undefined, etag)) {
    const headers = new Headers({ ETag: etag });
    const cacheControl = res.headers.get("Cache-Control");
    if (cacheControl) headers.set("Cache-Control", cacheControl);
    return new Response(null, { status: 304, headers });
  }
  return req.method === "HEAD" ? new Response(null, res) : res;
}

/** The caller's headers for the asset request, without the conditional ones: an asset 304 must never stand in for a
 *  page that is rendered (its ETag is the rendered body's), so the full file is always fetched and finish() decides. */
function assetHeaders(req: Request): Headers {
  const headers = new Headers(req.headers);
  for (const h of ["If-None-Match", "If-Modified-Since"]) headers.delete(h);
  return headers;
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

  const assets = c.env.ASSETS!;
  let res = await assets.fetch(new Request(url.href, { method: "GET", headers: assetHeaders(req) }));
  // A real file wins; otherwise a path-style article URL renders its collection's article page with the key from the path.
  let route: { collection: string; key: string } | undefined;
  if (res.status === 404) {
    const hit = matchRoute(routes, url.pathname);
    if (hit) {
      const pageRes = await assets.fetch(new Request(new URL(assetPathFor(hit.route.page), url.origin).href, { method: "GET" }));
      if (pageRes.ok) {
        res = pageRes;
        route = { collection: hit.route.collection, key: hit.key };
      }
    }
  }
  const isHtml = /^text\/html\b/i.test(res.headers.get("Content-Type") ?? "");
  if (!isHtml || (res.status !== 200 && res.status !== 404)) return finish(req, res);
  const bytes = await res.arrayBuffer();
  const text = new TextDecoder().decode(bytes);
  // Pages without embeds go out byte for byte, with the asset's own headers.
  if (!hasEmbeds(text)) return finish(req, new Response(bytes, res));

  let out;
  try {
    const ctx = createCtx(c.env, url.origin, "public");
    out = await renderHtml(text, {
      load: coreLoader(ctx, preview),
      pageUrl: url.href,
      route,
      canonical: canonicalFor(url, routes, routes.length ? hrefOrigins(await listCollections(ctx)) : new Map()),
    });
  } catch (err) {
    // Never a 5xx for a page that exists: send it as it is, and embed.js renders it in the browser.
    console.error(`femtocms: rendering ${url.pathname} failed:`, err);
    const fallback = new Response(bytes, res);
    // Not the file's own validators: they describe the file, not what the page becomes once it renders again.
    for (const h of ["ETag", "Last-Modified"]) fallback.headers.delete(h);
    if (preview) fallback.headers.set("Cache-Control", "private, no-store");
    return finish(req, fallback);
  }

  // An article asked for by a former slug: one permanent hop to its current URL.
  if (out.redirect) {
    return finish(req, new Response(null, { status: 301, headers: { Location: out.redirect, "Cache-Control": PUBLIC_CACHE_CONTROL } }));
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
  // A keyed article that is missing (or not visible) is a 404 page in its empty state. So is a route's article page at
  // its own path with no key (no route key, no ?slug=) when the article embed is all it renders: it is the template of
  // the article URLs, not a page of its own. A page that also shows a list of its own keeps its 200.
  const template = !route && !url.searchParams.get("slug") && out.rendered === 1
    && routes.some((r) => new URL(assetPathFor(r.page), url.origin).pathname === url.pathname);
  const status = (out.article && !out.article.item) || template ? 404 : res.status;
  const rendered = new Response(out.html, { status, headers });
  if (cache && status === 200) c.executionCtx.waitUntil(cache.put(cacheKey, rendered.clone()));
  return finish(req, rendered);
}
