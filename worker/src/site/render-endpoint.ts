// POST /api/render: renders a page posted by femtocms.php on a PHP host, with the same renderer and data an attached
// site's pages get (serve.ts). Any key may call it; the data is always the public view, drafts only with a preview token.
import type { Context } from "hono";
import { listCollections } from "../core/collections";
import { createCtx } from "../core/context";
import { FemtoError, invalid, unknownKeyIssues } from "../core/errors";
import { isObject } from "../core/ids";
import { ctxOf, type AuthEnv } from "../http/auth";
import { renderHtml } from "../render/html";
import { coreLoader } from "./loader";
import { hrefPattern, matchRoute, type SiteRoutes } from "./routes";
import { canonicalFor, hrefOrigins } from "./serve";

export const MAX_RENDER_HTML_BYTES = 1024 * 1024;

interface RenderBody { html: string; url: URL; route?: { collection?: string; key: string }; preview?: string }

const bad = (message: string, hint: string) => new FemtoError("bad_request", message, { hint });

// Every released femtocms.php sends only these (route as {key} or {collection, key}); anything else is refused, never dropped.
const RENDER_KEYS = ["html", "url", "route", "preview"];
const ROUTE_KEYS = ["collection", "key"];

function parseBody(body: Record<string, unknown>): RenderBody {
  const { html, url, route, preview } = body;
  const unknown = [
    ...unknownKeyIssues(body, RENDER_KEYS),
    ...(isObject(route) ? unknownKeyIssues(route, ROUTE_KEYS).map((i) => ({ ...i, path: `route.${i.path}` })) : []),
  ];
  if (unknown.length) throw invalid(unknown);
  if (typeof html !== "string") throw bad("html must be a string", "Send the page's HTML as html.");
  if (new TextEncoder().encode(html).length > MAX_RENDER_HTML_BYTES) {
    throw new FemtoError("payload_too_large", "html is too large (limit 1MB)", { hint: "Send a page of 1MB or less." });
  }
  let pageUrl: URL | null = null;
  try {
    if (typeof url === "string") pageUrl = new URL(url);
  } catch { /* checked below */ }
  if (!pageUrl || !/^https?:$/.test(pageUrl.protocol)) {
    throw bad("url must be an absolute http(s) URL", "Send the public URL the page is served at, e.g. https://example.com/news/hello.");
  }
  if (route !== undefined && !(isObject(route) && typeof route.key === "string" && route.key !== ""
    && (route.collection === undefined || (typeof route.collection === "string" && route.collection !== "")))) {
    throw bad("route must be {key} or {collection, key} with non-empty strings", 'Example: {"key":"hello"}.');
  }
  if (preview !== undefined && typeof preview !== "string") throw bad("preview must be a string", "Send the page's ?preview= token.");
  return {
    html, url: pageUrl, preview: preview || undefined,
    route: route ? { collection: route.collection as string | undefined, key: route.key as string } : undefined,
  };
}

export async function renderEndpoint(c: Context<AuthEnv>, body: Record<string, unknown>): Promise<Response> {
  const caller = await ctxOf(c);
  if (caller.role === "public") {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  const { html, url, route, preview } = parseBody(body);
  const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" };
  try {
    const ctx = createCtx(c.env, caller.origin, "public");
    // The route table an attached site would get from the CLI's scan, here from the collections' href.
    const collections = await listCollections(ctx);
    const routes: SiteRoutes = collections.flatMap((col) => {
      const p = hrefPattern(col.href);
      return p ? [{ ...p, collection: col.name, page: "" }] : [];
    });
    const collection = route && (route.collection ?? matchRoute(routes, url.pathname)?.route.collection);
    const out = await renderHtml(html, {
      load: coreLoader(ctx, preview),
      pageUrl: url.href,
      route: route && collection ? { collection, key: route.key } : undefined,
      canonical: canonicalFor(url, routes, hrefOrigins(collections)),
    });
    // A former slug: femtocms.php passes the 301 on (and does not store it). The preview token comes in the body, not
    // in the URL, so a preview is checked here: it renders, so the draft link keeps working.
    // X-Femtocms-Redirect marks it as the render's own, so femtocms.php never passes on a redirect from something in front
    // of the Worker (an http:// URL that Cloudflare sends to https://).
    if (out.redirect && !preview) {
      return new Response(null, { status: 301, headers: { Location: out.redirect, "X-Femtocms-Redirect": "1", "Cache-Control": "private, no-store" } });
    }
    const status = out.article && !out.article.item ? 404 : 200;
    return new Response(out.html, { status, headers: { ...headers, "X-Femtocms-Rendered": out.rendered ? "1" : "0" } });
  } catch (err) {
    // Never a 5xx: the page as it is, and embed.js renders it in the browser.
    console.error(`femtocms: rendering ${url.pathname} for femtocms.php failed:`, err);
    return new Response(html, { status: 200, headers: { ...headers, "X-Femtocms-Rendered": "0" } });
  }
}
