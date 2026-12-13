import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, putSingle } from "../src/core/entries";
import { expandHref } from "../src/core/href";
import { renderSitemap, SITEMAP_MAX } from "../src/core/sitemap";
import { xml as xmlText } from "../src/core/xml";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const get = (path: string, headers: Record<string, string> = {}) => SELF.fetch(`https://cms.test${path}`, { headers });
const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
const published = (over: { publishedAt?: string; unpublishAt?: string } = {}) => ({ status: "published" as const, publishedAt: "2026-01-01T00:00:00Z", ...over });

const fields = [{ name: "title", type: "text" }, { name: "category", type: "text" }];

describe("GET /feed/sitemap.xml", () => {
  it("an empty site answers an empty urlset with 200", async () => {
    const res = await get("/feed/sitemap.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(await res.text()).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n');
  });

  describe("with content", () => {
    beforeEach(async () => {
      await createCollection(admin(), { name: "news", href: "https://example.com/news/{slug}?a=1&b=2", fields });
      await createCollection(admin(), { name: "events", href: "https://example.com/e/{category}/{id}", fields });
      await createCollection(admin(), { name: "plain", fields });
      await createCollection(admin(), { name: "secret", public: false, href: "https://example.com/s/{slug}", fields });
      await createCollection(admin(), { name: "about", kind: "single", href: "https://example.com/about", fields });
      await createEntry(admin(), "news", { data: { title: "Old" }, slug: "old", ...published({ publishedAt: "2026-01-01T00:00:00Z" }) });
      await createEntry(admin(), "news", { data: { title: "New" }, slug: "new", ...published({ publishedAt: "2026-02-01T00:00:00Z" }) });
      await createEntry(admin(), "news", { data: { title: "Draft" }, slug: "draft" });
      await createEntry(admin(), "news", { data: { title: "Later" }, slug: "later", ...published({ publishedAt: "2099-01-01T00:00:00Z" }) });
      await createEntry(admin(), "news", { data: { title: "Gone" }, slug: "gone", ...published({ unpublishAt: "2026-01-02T00:00:00Z" }) });
      await createEntry(admin(), "events", { data: { title: "No category" }, ...published() });
      await createEntry(admin(), "plain", { data: { title: "P" }, slug: "p", ...published() });
      await createEntry(admin(), "secret", { data: { title: "S" }, slug: "s", ...published() });
      await putSingle(admin(), "about", { data: { title: "About" }, status: "published" });
    });

    it("lists every public entry of public list collections with href, newest first, with escaped loc and lastmod", async () => {
      const xml = await (await get("/feed/sitemap.xml")).text();
      const all = locs(xml);
      expect(all.filter((l) => l.includes("/news/"))).toEqual(["https://example.com/news/new?a=1&amp;b=2", "https://example.com/news/old?a=1&amp;b=2"]);
      expect(xml).toMatch(/<url><loc>https:\/\/example\.com\/news\/old\?a=1&amp;b=2<\/loc><lastmod>\d{4}-\d{2}-\d{2}T[^<]+<\/lastmod><\/url>/);
    });

    it("leaves out single, private and href-less collections, and drafts, scheduled and expired entries", async () => {
      const all = locs(await (await get("/feed/sitemap.xml")).text());
      expect(all.some((l) => /draft|later|gone|\/s\/|about|\/p$/.test(l))).toBe(false);
      expect(all).toHaveLength(3);
    });

    it("an href field the entry lacks gives an empty segment, not an error", async () => {
      const all = locs(await (await get("/feed/sitemap.xml")).text());
      expect(all.find((l) => l.startsWith("https://example.com/e/"))).toMatch(/^https:\/\/example\.com\/e\/\/e_[0-9a-z]{12}$/);
    });

    it("stops at the cap, newest first", async () => {
      const xml = await renderSitemap(pub(), 2);
      const got = locs(xml);
      expect(got).toHaveLength(2);
      expect(got[0]).toMatch(/^https:\/\/example\.com\/e\/\//);
      expect(got[1]).toBe("https://example.com/news/new?a=1&amp;b=2");
      expect(SITEMAP_MAX).toBe(50_000);
    });

    it("reads only what the urls need: one narrow query per collection with an href, no SELECT *, no COUNT", async () => {
      const ctx = pub();
      const db = ctx.db;
      const seen: string[] = [];
      (ctx as { db: unknown }).db = {
        prepare: (sql: string) => (seen.push(sql), db.prepare(sql)),
        batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
      };
      const xml = await renderSitemap(ctx);
      expect(locs(xml)).toHaveLength(3);
      expect(seen.filter((q) => /SELECT \*|COUNT\(/.test(q))).toEqual(seen.filter((q) => /FROM collections/.test(q)));
      expect(seen.filter((q) => /FROM entries/.test(q))).toHaveLength(2);
      expect(seen.some((q) => /FROM entries/.test(q) && /\bdata\b/.test(q.replace(/json_(extract|type)\(data,/g, "")))).toBe(false);
    });

    it("href fields read in the narrow query expand exactly as from the full entry (text, number, boolean, missing)", async () => {
      await createCollection(admin(), {
        name: "items", href: "https://example.com/i/{title}/{n}/{flag}/{category}/{slug}",
        fields: [...fields, { name: "n", type: "number" }, { name: "flag", type: "boolean" }],
      });
      const e = await createEntry(admin(), "items", { data: { title: "A & b", n: 2.5, flag: true }, ...published() });
      const all = locs(await renderSitemap(pub()));
      expect(all).toContain(xmlText(expandHref("https://example.com/i/{title}/{n}/{flag}/{category}/{slug}", e)));
      expect(all).toContain(`https://example.com/i/A%20%26%20b/2.5///${e.id}`);
    });

    it("/feed/sitemap.xml is the sitemap and /feed/news is still RSS; ETag and 304 work", async () => {
      const res = await get("/feed/sitemap.xml");
      const etag = res.headers.get("ETag")!;
      expect(etag).toMatch(/^W\//);
      expect((await get("/feed/sitemap.xml", { "If-None-Match": etag })).status).toBe(304);
      const rss = await get("/feed/news");
      expect(rss.headers.get("Content-Type")).toBe("application/rss+xml; charset=utf-8");
    });
  });
});
