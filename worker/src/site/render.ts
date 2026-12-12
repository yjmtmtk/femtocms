// Server rendering of embed markup: the page is parsed with linkedom, filled by the same renderer embed.js uses, and
// serialized again. Data comes from the public-API core functions, so the server shows exactly what the API would.
import { parseHTML } from "linkedom";
import type { Ctx } from "../core/context";
import { getCollection } from "../core/collections";
import { getEntryRecord } from "../core/entries";
import { FemtoError } from "../core/errors";
import { presentEntry, readCollectionEntries } from "../core/present";
import { readEntryWithPreview } from "../core/preview";
import { parseListParams } from "../core/query";
import { createRenderer, type RenderRequest } from "../render/core.js";
import { renderDocument, type RenderedArticle } from "../render/document.js";

export type Loader = (req: RenderRequest) => Promise<unknown>;

export interface RenderHtmlOptions {
  load: Loader;
  /** The URL the page is served at; its ?slug= is the article key, as in the browser. */
  pageUrl: string;
  /** A path-style article page: the key taken from the path, for the entry element of that collection. */
  route?: { collection: string; key: string };
  /** The default zone for dates (an element's or <html>'s data-time-zone wins). Default: UTC. */
  timeZone?: string;
}

export interface RenderHtmlResult {
  html: string;
  rendered: number;
  article: RenderedArticle | null;
}

/** True when the page has an embed element; a cheap test before parsing. */
export function hasEmbeds(html: string): boolean {
  return html.includes("data-femtocms");
}

/** Renders every embed element of a page. A page without embeds comes back as it was. Errors propagate. */
export async function renderHtml(html: string, opts: RenderHtmlOptions): Promise<RenderHtmlResult> {
  if (!hasEmbeds(html)) return { html, rendered: 0, article: null };
  const { document } = parseHTML(html);
  const result = await renderDocument(document, {
    load: opts.load,
    pageUrl: opts.pageUrl,
    route: opts.route,
    timeZone: opts.timeZone ?? "UTC",
  });
  if (!result.rendered) return { html, rendered: 0, article: null };
  return { html: document.toString(), rendered: result.rendered, article: result.article };
}

// requestSearch only reads the request; it never touches the document.
const requests = createRenderer({ document: null });

/**
 * Answers renderer requests like `GET /api/...` answers the browser, through the same core functions.
 * An entry that is missing (or not visible) is null; anything else that fails throws.
 * preview: the page's ?preview= token, used for keyed entries only (as embed.js does).
 */
export function coreLoader(ctx: Ctx, preview?: string): Loader {
  return async (req) => {
    const params = parseListParams(requests.requestSearch(req));
    if (req.kind === "list") return readCollectionEntries(ctx, req.collection, params);
    const opts = { fields: params.fields, expand: params.expand };
    try {
      if (!req.key) return await readCollectionEntries(ctx, req.collection, params);
      if (preview) return await readEntryWithPreview(ctx, req.collection, req.key, preview, opts);
      const record = await getEntryRecord(ctx, req.collection, req.key);
      return await presentEntry(ctx, await getCollection(ctx, req.collection), record, opts);
    } catch (err) {
      if (err instanceof FemtoError && err.code === "not_found") return null;
      throw err;
    }
  };
}
