// femtocms/render: server rendering of embed markup for your own project (an Astro middleware, your own Worker, any
// server with fetch). It reads a femtocms site's public REST API, the same requests embed.js makes in the browser, and
// writes the markup embed.js would write, so search engines, AI crawlers and link previews see the content.
import { createRenderer, type RenderRequest } from "./core.js";
import type { RenderedArticle } from "./document.js";
import { hasEmbeds, renderHtml as renderWith, type Loader } from "./html";

export type { RenderRequest, RenderedArticle, Loader };

export interface RenderOptions {
  /** The femtocms site, e.g. "https://cms.example.com" (its /api serves the data). */
  base: string;
  /** The URL the page is served at: its ?slug= is the article key and its ?preview= opens a draft, as in the browser. */
  url: string | URL;
  /** A path-style article page in your own router: the key for the entry embed of that collection. */
  route?: { collection: string; key: string };
  /** The default zone for dates; an element's or <html>'s data-time-zone wins. Default: UTC. */
  timeZone?: string;
  /** Default: the global fetch. */
  fetch?: typeof fetch;
}

export interface RenderResult {
  html: string;
  /** How many embed elements were rendered (0: the page came back as it was). */
  rendered: number;
  /** The keyed article the page showed (from the route or ?slug=), with item null when it was not found. */
  article: RenderedArticle | null;
  /** True when a keyed article was not found: serve the page as a 404. */
  notFound: boolean;
  /**
   * The URL to redirect to (301) when the page asked for the article by a former slug: for ?slug= pages the page URL
   * with the current slug, for route pages the page URL with its last path segment (the key) replaced; else null.
   */
  redirect: string | null;
}

// requestSearch and requestPath only read the request; they never touch a document.
const requests = createRenderer({ document: null });

/**
 * A loader over `<base>/api`. A keyed entry carries the preview token first, as embed.js sends it. A missing entry (404) is
 * null; any other failure throws.
 */
export function restLoader(base: string, opts: { fetch?: typeof fetch; preview?: string } = {}): Loader {
  const root = base.replace(/\/+$/, "");
  const fetchImpl = opts.fetch ?? fetch;
  return async (req, offset) => {
    let params = requests.requestSearch(req, offset);
    if (req.kind === "entry" && req.key && opts.preview) {
      const withPreview = new URLSearchParams({ preview: opts.preview });
      params.forEach((v, k) => withPreview.set(k, v));
      params = withPreview;
    }
    const q = params.toString();
    const res = await fetchImpl(`${root}${requests.requestPath(req)}${q ? `?${q}` : ""}`, { headers: { Accept: "application/json" } });
    if (req.kind === "entry" && res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${req.collection}${req.kind === "entry" && req.key ? `/${req.key}` : ""}`);
    return res.json();
  };
}

/** Renders every embed element of a page from the femtocms site at `base`. Errors propagate (renderResponse catches them). */
export async function renderHtml(html: string, opts: RenderOptions): Promise<RenderResult> {
  const pageUrl = String(opts.url);
  const preview = new URL(pageUrl).searchParams.get("preview") || undefined;
  const out = await renderWith(html, {
    load: restLoader(opts.base, { fetch: opts.fetch, preview }),
    pageUrl,
    route: opts.route,
    timeZone: opts.timeZone,
    canonical: canonicalFor(pageUrl, opts.route),
  });
  return { ...out, notFound: Boolean(out.article && !out.article.item) };
}

/**
 * The canonical URL of a found article. A route page whose last path segment is the key gets the current slug (or id)
 * there; anything else is the page URL without its query, except ?slug= with the current slug.
 */
function canonicalFor(pageUrl: string, route: RenderOptions["route"]) {
  return (article: RenderedArticle): string => {
    const url = new URL(pageUrl);
    const current = String(article.item?.slug || article.item?.id || article.key);
    if (route && route.collection === article.collection) {
      const parts = url.pathname.split("/");
      if (parts[parts.length - 1] === encodeURIComponent(article.key)) parts[parts.length - 1] = encodeURIComponent(current);
      return `${url.origin}${parts.join("/")}`;
    }
    return `${url.origin}${url.pathname}${url.searchParams.has("slug") ? `?slug=${encodeURIComponent(current)}` : ""}`;
  };
}

/**
 * Renders an HTML response with embeds and returns a new one; anything else comes back as it was. A missing article
 * becomes a 404. A failed render returns the page unrendered (embed.js then renders it in the browser) and logs the error.
 * With ?preview= the response is marked private, no-store and noindex.
 */
export async function renderResponse(res: Response, opts: RenderOptions): Promise<Response> {
  if (!/^text\/html\b/i.test(res.headers.get("Content-Type") ?? "")) return res;
  const text = await res.text();
  const headers = new Headers(res.headers);
  for (const h of ["Content-Length", "ETag", "Content-Encoding"]) headers.delete(h);
  const keep = () => new Response(text, { status: res.status, statusText: res.statusText, headers });
  if (!hasEmbeds(text)) return keep();
  let out: RenderResult;
  try {
    out = await renderHtml(text, opts);
  } catch (err) {
    console.error("femtocms/render: rendering failed:", err);
    return keep();
  }
  if (new URL(String(opts.url)).searchParams.get("preview")) {
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Robots-Tag", "noindex");
  }
  // Kept a minute, like the Worker's own: another entry may take the old slug, and then it wins.
  if (out.redirect) return new Response(null, { status: 301, headers: { Location: out.redirect, "Cache-Control": "public, max-age=60" } });
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(out.html, { status: out.notFound ? 404 : res.status, headers });
}
