import { listCollections } from "./collections";
import type { Ctx } from "./context";
import { listEntryRecords } from "./entries";
import { expandHref } from "./href";
import { xml } from "./xml";

/** The most URLs one sitemap may hold (sitemaps.org). */
export const SITEMAP_MAX = 50_000;

/**
 * A sitemaps.org urlset of every entry the public can see in a public `list` collection with an `href`: one <url> per entry
 * with its page (`expandHref`) and `updatedAt`. Collections in name order, entries newest first, at most `max` URLs. ctx is
 * a public caller. Static pages are not listed: the site's own sitemap names them.
 */
export async function renderSitemap(ctx: Ctx, max = SITEMAP_MAX): Promise<string> {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
  let left = max;
  for (const c of await listCollections(ctx)) {
    if (left <= 0) break;
    if (c.kind !== "list" || !c.href) continue;
    const { items } = await listEntryRecords(ctx, c.name, { limit: left }, { maxLimit: left });
    for (const e of items) lines.push(`<url><loc>${xml(expandHref(c.href, e))}</loc><lastmod>${xml(e.updatedAt)}</lastmod></url>`);
    left -= items.length;
  }
  lines.push("</urlset>", "");
  return lines.join("\n");
}
