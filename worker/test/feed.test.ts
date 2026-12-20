import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { expandHref } from "../src/core/href";

const admin = () => createCtx(env, "https://cms.test", "admin");
const feed = (name: string, headers: Record<string, string> = {}) => SELF.fetch(`https://cms.test/feed/${name}`, { headers });
const PAST = "2026-01-01T00:00:00.000Z";

beforeEach(async () => {
  await createCollection(admin(), {
    name: "news", label: "News & notes", description: "What's new <here>", href: "https://example.com/news/{slug}",
    fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }, { name: "kicker", type: "text" }],
  });
});

describe("expandHref", () => {
  const entry = { id: "e_aaaaaaaaaaaa", slug: null, status: "published", publishedAt: PAST, data: { title: "a b/c", n: 3, tags: ["x"] } };
  it("fills {slug} (falling back to the id), {id} and field names, URL-encoded; other values are empty", () => {
    expect(expandHref("https://x.test/n/{slug}?t={title}&n={n}&g={tags}&m={missing}", entry))
      .toBe("https://x.test/n/e_aaaaaaaaaaaa?t=a%20b%2Fc&n=3&g=&m=");
    expect(expandHref("https://x.test/{slug}/{id}", { ...entry, slug: "winter" })).toBe("https://x.test/winter/e_aaaaaaaaaaaa");
    expect(expandHref("https://x.test/{unpublishAt}", { ...entry, unpublishAt: "2030-01-01T00:00:00.000Z" })).toBe("https://x.test/2030-01-01T00%3A00%3A00.000Z");
  });
});

describe("GET /feed/<collection>", () => {
  it("leaves the item description out when the markdown field is empty", async () => {
    await createEntry(admin(), "news", { data: { title: "Empty", body: "" }, status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    const xml = await (await feed("news")).text();
    expect(xml).toContain("<title>Empty</title>");
    expect(xml).not.toContain("<description></description>");
  });
  it("feed bodies carry versioned media URLs", async () => {
    await env.DB.prepare(
      "INSERT INTO media (id, filename, mime_type, size, alt, created_at, version) VALUES ('m_aaaaaaaaaaaa', 'menu v2.pdf', 'application/pdf', 5, '', 'now', 2)",
    ).run();
    await createEntry(admin(), "news", {
      data: { title: "Menu", body: "[menu](/media/m_aaaaaaaaaaaa/menu.pdf?v=1) ![](https://cms.test/media/m_aaaaaaaaaaaa)" },
      status: "published", publishedAt: "2026-01-01T00:00:00Z",
    });
    const xml = await (await feed("news")).text();
    expect(xml).toContain("href=&quot;https://cms.test/media/m_aaaaaaaaaaaa/menu%20v2.pdf?v=2&quot;");
    expect(xml).toContain("src=&quot;https://cms.test/media/m_aaaaaaaaaaaa/menu%20v2.pdf?v=2&quot;");
    expect(xml).not.toContain("?v=1");
  });
  it("is RSS 2.0 with the channel from the collection and items newest first, with escaped text", async () => {
    await createEntry(admin(), "news", { data: { title: "Old" }, slug: "old", status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    await createEntry(admin(), "news", {
      data: { title: "Tom & <Jerry> ]]>", body: "Hello **world** & <b>x</b>" }, slug: "new", status: "published", publishedAt: "2026-02-03T04:05:06Z",
    });
    const res = await feed("news");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/rss+xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    const xml = await res.text();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">')).toBe(true);
    expect(xml).toContain("<title>News &amp; notes</title>");
    expect(xml).toContain("<description>What&apos;s new &lt;here&gt;</description>");
    expect(xml).toContain("<link>https://example.com</link>");
    expect(xml).toContain('<atom:link href="https://cms.test/feed/news" rel="self" type="application/rss+xml"/>');
    const items = xml.split("<item>").slice(1);
    expect(items).toHaveLength(2);
    expect(items[0]).toContain("<title>Tom &amp; &lt;Jerry&gt; ]]&gt;</title>");
    expect(items[0]).toContain("<link>https://example.com/news/new</link>");
    expect(items[0]).toContain("<pubDate>Tue, 03 Feb 2026 04:05:06 GMT</pubDate>");
    expect(items[0]).toMatch(/<guid isPermaLink="false">e_[0-9a-z]{12}<\/guid>/);
    expect(items[0]).toContain("<description>&lt;p&gt;Hello &lt;strong&gt;world&lt;/strong&gt; &amp;amp; &amp;lt;b&amp;gt;x&amp;lt;/b&amp;gt;&lt;/p&gt;</description>");
    expect(items[1]).toContain("<title>Old</title>");
    expect(items[1]).not.toContain("<description>");
    expect(xml).not.toContain("lastBuildDate");
  });

  it("drops characters XML cannot carry", async () => {
    await createEntry(admin(), "news", { data: { title: "a\u0001b\uFFFEc" }, status: "published", publishedAt: PAST });
    expect(await (await feed("news")).text()).toContain("<title>abc</title>");
  });

  it("title falls back to the slug, then the id (not another text field); link falls back to the id", async () => {
    await createEntry(admin(), "news", { data: { kicker: "K" }, slug: "k-slug", status: "published", publishedAt: "2026-01-03T00:00:00Z" });
    const s = await createEntry(admin(), "news", { data: {}, slug: "only-slug", status: "published", publishedAt: "2026-01-02T00:00:00Z" });
    const i = await createEntry(admin(), "news", { data: {}, status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    const items = (await (await feed("news")).text()).split("<item>").slice(1);
    expect(items.map((x) => /<title>(.*?)<\/title>/.exec(x)![1])).toEqual(["k-slug", "only-slug", i.id]);
    expect(items[1]).toContain("https://example.com/news/only-slug");
    expect(items[2]).toContain(`https://example.com/news/${i.id}`);
    expect(s.slug).toBe("only-slug");
  });

  it("an empty title falls back to the slug", async () => {
    await createEntry(admin(), "news", { data: { title: "" }, slug: "empty", status: "published", publishedAt: "2026-01-02T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "x" }, slug: "plain", status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    const items = (await (await feed("news")).text()).split("<item>").slice(1);
    expect(items.map((x) => /<title>(.*?)<\/title>/.exec(x)![1])).toEqual(["empty", "x"]);
  });

  it("the item description is the description field as escaped plain text, ahead of the body", async () => {
    await createCollection(admin(), {
      name: "posts", href: "https://example.com/p/{slug}",
      fields: [{ name: "title", type: "text" }, { name: "description", type: "text" }, { name: "body", type: "markdown" }],
    });
    await createEntry(admin(), "posts", {
      data: { title: "T", description: "  Tom & **Jerry** <b>  ", body: "Body **text**" }, slug: "a", status: "published", publishedAt: "2026-01-03T00:00:00Z",
    });
    await createEntry(admin(), "posts", { data: { title: "U", body: "Body **text**" }, slug: "b", status: "published", publishedAt: "2026-01-02T00:00:00Z" });
    await createEntry(admin(), "posts", { data: { title: "V", description: " \n ", body: "Body **text**" }, slug: "c", status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    await createEntry(admin(), "posts", { data: { title: "W", description: "", body: "" }, slug: "d", status: "published", publishedAt: "2025-12-01T00:00:00Z" });
    const items = (await (await feed("posts")).text()).split("<item>").slice(1);
    expect(items[0]).toContain("<description>Tom &amp; **Jerry** &lt;b&gt;</description>");
    expect(items[0]).not.toContain("&lt;strong&gt;");
    const body = "<description>&lt;p&gt;Body &lt;strong&gt;text&lt;/strong&gt;&lt;/p&gt;</description>";
    expect(items[1]).toContain(body);
    expect(items[2]).toContain(body);
    expect(items[3]).not.toContain("<description>");
  });

  it("lists only what the public sees (no drafts, scheduled or expired entries), 20 at most", async () => {
    await createEntry(admin(), "news", { data: { title: "draft" } });
    await createEntry(admin(), "news", { data: { title: "later" }, status: "published", publishedAt: "2999-01-01T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "gone" }, status: "published", publishedAt: PAST, unpublishAt: "2026-01-02T00:00:00Z" });
    for (let n = 0; n < 22; n++) {
      await createEntry(admin(), "news", { data: { title: `t${n}` }, status: "published", publishedAt: `2026-03-${String(n + 1).padStart(2, "0")}T00:00:00Z` });
    }
    const xml = await (await feed("news")).text();
    expect(xml.split("<item>")).toHaveLength(21);
    expect(xml).not.toMatch(/<title>(draft|later|gone)<\/title>/);
    expect(xml).toContain("<title>t21</title>");
    expect(xml).not.toContain("<title>t1</title>");
  });

  it("without href the channel links to the site and items have no link", async () => {
    await createCollection(admin(), { name: "blog", fields: [{ name: "title", type: "text" }] });
    await createEntry(admin(), "blog", { data: { title: "x" }, status: "published", publishedAt: PAST });
    const xml = await (await feed("blog")).text();
    expect(xml).toContain("<link>https://cms.test</link>");
    expect(xml).toContain("<title>blog</title>");
    expect(xml.split("<item>")[1]).not.toContain("<link>");
  });

  it("unknown, private, single and trashed collections are 404 in plain text", async () => {
    const { trashCollection } = await import("../src/core/trash");
    await createCollection(admin(), { name: "secret", public: false, fields: [] });
    await createCollection(admin(), { name: "about", kind: "single", fields: [] });
    await createCollection(admin(), { name: "old", fields: [] });
    await trashCollection(admin(), "old");
    for (const name of ["nope", "secret", "about", "old"]) {
      const res = await feed(name);
      expect(res.status, name).toBe(404);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    }
  });

  it("answers 304 to a matching If-None-Match", async () => {
    await createEntry(admin(), "news", { data: { title: "a" }, status: "published", publishedAt: PAST });
    const first = await feed("news");
    const etag = first.headers.get("ETag")!;
    expect(etag).toMatch(/^W\//);
    const again = await feed("news", { "If-None-Match": etag });
    expect(again.status).toBe(304);
  });
});
