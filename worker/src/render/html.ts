// Server rendering of embed markup: the page is parsed with linkedom, filled by the same renderer embed.js uses, and
// serialized again. Where the data comes from is the caller's: the Worker reads its core functions (site/loader.ts), the
// library reads a femtocms site's HTTP API (lib.ts).
import { parseHTML } from "linkedom";
import type { RenderRequest } from "./core.js";
import { RENDERED_ATTR, renderDocument, type RenderedArticle } from "./document.js";
import { addHeadTags } from "./head";

export type Loader = (req: RenderRequest) => Promise<unknown>;

export interface RenderHtmlOptions {
  load: Loader;
  /** The URL the page is served at; its ?slug= is the article key, as in the browser. */
  pageUrl: string;
  /** A path-style article page: the key taken from the path, for the entry element of that collection. */
  route?: { collection: string; key: string };
  /** The default zone for dates (an element's or <html>'s data-time-zone wins). Default: UTC. */
  timeZone?: string;
  /** The canonical URL of a found article; default: the page URL with ?slug= as its only query. */
  canonical?: (article: RenderedArticle) => string;
}

export interface RenderHtmlResult {
  html: string;
  rendered: number;
  article: RenderedArticle | null;
  /** Where to send the visitor (301) when the page asked for an article by a former slug, on the page's own origin; null otherwise. */
  redirect: string | null;
}

/** True when the page has an embed element; a cheap test before parsing. */
export function hasEmbeds(html: string): boolean {
  return html.includes("data-femtocms");
}

/** Renders every embed element of a page. A page without embeds comes back as it was. Errors propagate. */
export async function renderHtml(html: string, opts: RenderHtmlOptions): Promise<RenderHtmlResult> {
  if (!hasEmbeds(html)) return { html, rendered: 0, article: null, redirect: null };
  const { document } = parseHTML(html);
  const result = await renderDocument(document, {
    load: opts.load,
    pageUrl: opts.pageUrl,
    route: opts.route,
    timeZone: opts.timeZone ?? "UTC",
  });
  if (!result.rendered) return { html, rendered: 0, article: null, redirect: null };
  const article = result.article;
  const canonical = article?.item ? (opts.canonical ?? defaultCanonical(opts.pageUrl))(article) : null;
  if (article?.item) addHeadTags(document, article.item, canonical!);
  return { html: serialize(document), rendered: result.rendered, article, redirect: redirectFor(article, canonical, opts.pageUrl) };
}

/**
 * A keyed article found by a former slug (the key is neither its id nor its slug) moves to its canonical URL's path and
 * query, with the visitor's other query parameters (utm_*) kept. It stays on the host that was asked: the canonical may
 * name production (the href's origin), and a 301 from a local `dev --site` or a staging host must not send the visitor
 * there (browsers keep a 301). Never for a preview, and never to the page itself.
 */
function redirectFor(article: RenderedArticle | null, canonical: string | null, pageUrl: string): string | null {
  const item = article?.item;
  if (!item || !canonical || article.key === item.id || article.key === item.slug) return null;
  const page = new URL(pageUrl);
  if (page.searchParams.has("preview")) return null;
  const { pathname, search } = new URL(canonical);
  const target = new URL(`${pathname}${search}`, page.origin);
  page.searchParams.forEach((value, name) => {
    if (name !== "slug" && !target.searchParams.has(name)) target.searchParams.append(name, value);
  });
  return target.href === page.href ? null : target.href;
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * document.toString(), except that linkedom writes the text of <title>, <textarea>, <script> and <style>, and "&" in attribute values, out raw. <title> text is decoded
 * by the parser, so every <title> is escaped; <textarea> text is kept as in the source, so only the ones the renderer
 * filled (data-field inside a rendered embed) are. The document is not used after this.
 */
function serialize(document: any): string {
  for (const el of document.querySelectorAll("title")) {
    if (!el.closest("svg")) el.textContent = escapeText(el.textContent ?? "");
  }
  for (const el of document.querySelectorAll(`[${RENDERED_ATTR}] textarea[data-field]`)) {
    el.textContent = escapeText(el.textContent ?? "");
  }
  // <script> and <style> text cannot be escaped as HTML, so entry text written into them must not be able to end the
  // element: "</script" becomes "<\/script" (and "<!--" "<\u0021--"), "</style" "<\/style". Both stay valid inside
  // JSON and JavaScript strings and CSS. The page's own scripts and styles (outside rendered embeds) are left alone.
  for (const el of document.querySelectorAll(`[${RENDERED_ATTR}] script, [${RENDERED_ATTR}] style`)) {
    const text = String(el.textContent ?? "");
    el.textContent = el.localName === "script"
      ? text.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\u0021--")
      : text.replace(/<\/(style)/gi, "<\\/$1");
  }
  // linkedom writes "&" in attribute values raw, and the visitor's browser decodes "&#106;avascript:" or "&colon;" there
  // into a scheme. Inside rendered embeds (their values come from entries) "&" is written "&amp;"; the page's own markup
  // outside them is left as it was.
  for (const el of document.querySelectorAll(`[${RENDERED_ATTR}], [${RENDERED_ATTR}] *`)) {
    for (const attr of el.attributes) {
      if (attr.value.includes("&")) attr.value = attr.value.replace(/&/g, "&amp;"); // in place: the attribute order is kept
    }
  }
  return document.toString();
}

/** The page URL without its query, except ?slug= (the article key), so tracking parameters do not make new URLs. */
export function defaultCanonical(pageUrl: string) {
  return (article: RenderedArticle): string => {
    const url = new URL(pageUrl);
    const keyed = url.searchParams.has("slug");
    const key = article.item?.slug || article.item?.id || article.key;
    return `${url.origin}${url.pathname}${keyed ? `?slug=${encodeURIComponent(key)}` : ""}`;
  };
}
