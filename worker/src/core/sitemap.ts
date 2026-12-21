import { listCollections } from "./collections";
import type { Ctx } from "./context";
import { expandHref, hrefFields } from "./href";
import { DEFAULT_ORDER_SQL, visibleWhere } from "./query";
import type { Collection } from "./types";
import { xml } from "./xml";

/** The most URLs one sitemap may hold (sitemaps.org). */
export const SITEMAP_MAX = 50_000;

interface UrlRow {
  id: string; slug: string | null; status: string; published_at: string | null; unpublish_at: string | null;
  created_at: string; updated_at: string; [field: `f${number}`]: unknown;
}

/**
 * One query for the newest `limit` entries the public sees in `c`: the entry properties and only the fields its href uses.
 * A field that is not a string or a number reads as null (expandHref writes it empty either way); the body is never read.
 */
async function urlRows(ctx: Ctx, c: Collection, fields: string[], limit: number, now: string): Promise<UrlRow[]> {
  const { where, binds } = visibleWhere(c, { role: "public", userId: null }, "published", now);
  const paths = fields.map(f => `$.${f}`); // field names are [A-Za-z][A-Za-z0-9_]*; bound anyway
  const picks = fields.map((_, i) => `, CASE WHEN json_type(data, ?) IN ('text', 'integer', 'real') THEN json_extract(data, ?) END AS f${i}`);
  const sql = `SELECT id, slug, status, published_at, unpublish_at, created_at, updated_at${picks.join("")} FROM entries`
    + ` WHERE ${where.join(" AND ")} ORDER BY ${DEFAULT_ORDER_SQL} LIMIT ${limit}`;
  const { results } = await ctx.db.prepare(sql).bind(...paths.flatMap(p => [p, p]), ...binds).all<UrlRow>();
  return results;
}

/**
 * A sitemaps.org urlset of every entry the public can see in a public `list` collection with an `href`: one <url> per entry
 * with its page (`expandHref`) and `updatedAt`. Collections in name order, entries newest first, at most `max` URLs. ctx is
 * a public caller. Static pages are not listed: the site's own sitemap names them.
 */
export async function renderSitemap(ctx: Ctx, max = SITEMAP_MAX): Promise<string> {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
  const now = ctx.now().toISOString();
  let left = max;
  for (const c of await listCollections(ctx)) {
    if (left <= 0) break;
    if (c.kind !== "list" || !c.href) continue;
    const fields = hrefFields(c.href);
    const rows = await urlRows(ctx, c, fields, left, now);
    for (const r of rows) {
      const data = Object.fromEntries(fields.map((f, i) => [f, r[`f${i}`]]));
      const loc = expandHref(c.href, {
        id: r.id, slug: r.slug, status: r.status, publishedAt: r.published_at, unpublishAt: r.unpublish_at,
        createdAt: r.created_at, updatedAt: r.updated_at, data,
      });
      lines.push(`<url><loc>${xml(loc)}</loc><lastmod>${xml(r.updated_at)}</lastmod></url>`);
    }
    left -= rows.length;
  }
  lines.push("</urlset>", "");
  return lines.join("\n");
}
