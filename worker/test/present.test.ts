import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { renderMarkdown } from "../src/core/markdown";
import { mediaUrl, presentEntries, presentEntry, presentMedia } from "../src/core/present";
import type { Collection, EntryRecord } from "../src/core/types";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => createCtx(env, "https://cms.test", "read");

const news: Collection = {
  id: "c_000000000001", name: "news", label: null, description: null, kind: "list", public: true,
  fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }],
  createdAt: "t", updatedAt: "t",
};
const withCover: Collection = { ...news, fields: [...news.fields, { name: "cover", type: "image" }] };

const rec = (data: Record<string, unknown>, over: Partial<EntryRecord> = {}): EntryRecord => ({
  id: "e_aaaaaaaaaaaa", collectionId: news.id, slug: null, status: "published", data,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", publishedAt: "2026-01-01T00:00:00.000Z",
  createdBy: null, updatedBy: null, reviewRequested: false, ...over,
});

const insertMedia = (id: string, o: { filename?: string; deleted?: boolean } = {}) =>
  env.DB.prepare(
    "INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, ?, 'image/png', 10, 4, 3, '代替', 'now', ?)",
  ).bind(id, o.filename ?? "a.png", o.deleted ? "now" : null).run();

describe("renderMarkdown", () => {
  it("raw HTML (block and inline) is escaped", () => {
    const h = renderMarkdown("<script>x</script>\n\ntext <b onclick=1>b</b>");
    expect(h).not.toContain("<script>");
    expect(h).not.toContain("<b ");
    expect(h).toContain("&lt;script&gt;");
    expect(h).toContain("&lt;b onclick=1&gt;");
  });
  it.each([
    "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x]( javascript:alert(1))", "[x](java\tscript:alert(1))",
    "[x](data:text/html,hi)", "[x](vbscript:x)", "![x](javascript:alert(1))",
    "[x][r]\n\n[r]: javascript:alert(1)",
  ])("a dangerous URL does not become a link: %s", (md) => {
    const h = renderMarkdown(md);
    expect(h).not.toMatch(/href\s*=/i);
    expect(h).not.toMatch(/src\s*=/i);
  });
  it("an entity reference such as javascript&colon; is disabled by escaping &", () => {
    const h = renderMarkdown("[x](javascript&colon;alert(1))");
    expect(h).toContain("javascript&amp;colon;");
    expect(h).not.toMatch(/href="javascript:/i);
  });
  it("a safe URL is kept", () => {
    const h = renderMarkdown("[a](https://e.com/x) [b](/rel) [c](mailto:a@b.c) ![i](https://e.com/i.png)");
    expect(h).toContain('href="https://e.com/x"');
    expect(h).toContain('href="/rel"');
    expect(h).toContain('href="mailto:a@b.c"');
    expect(h).toContain('src="https://e.com/i.png"');
  });
});

describe("presentEntries", () => {
  it("markdown goes into html, and raw HTML is escaped", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: "# 見出し\n<script>x</script>" })], {});
    expect(e.data.body).toBe("# 見出し\n<script>x</script>");
    expect(e.html.body).toContain("<h1>見出し</h1>");
    expect(e.html.body).not.toContain("<script>");
  });
  it("fields removed from the schema are not output", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", removed: 1 })], {});
    expect(e.data).not.toHaveProperty("removed");
  });
  it("an old value of the wrong type does not break it", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: 123 })], {});
    expect(e.data.body).toBe(123);
    expect(e.html).not.toHaveProperty("body");
  });
  it("with fields, only those data keys are output", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: "b" })], { fields: ["title"] });
    expect(Object.keys(e.data)).toEqual(["title"]);
    expect(e.html).toEqual({});
  });
  it("metadata is output as is", async () => {
    const [e] = await presentEntries(admin(), news, [rec({}, { slug: "s" })], {});
    expect(e).toMatchObject({ id: "e_aaaaaaaaaaaa", slug: "s", status: "published", createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z", publishedAt: "2026-01-01T00:00:00.000Z" });
    expect(e).not.toHaveProperty("collectionId");
  });
  it("an image becomes an object with a URL, and a Japanese filename is encoded", async () => {
    await insertMedia("m_aaaaaaaaaaaa", { filename: "お知らせ 画像.png" });
    const [e] = await presentEntries(admin(), withCover, [rec({ title: "t", cover: "m_aaaaaaaaaaaa" })], {});
    expect(e.data.cover).toMatchObject({ id: "m_aaaaaaaaaaaa",
      url: "https://cms.test/media/m_aaaaaaaaaaaa/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B%20%E7%94%BB%E5%83%8F.png",
      width: 4, height: 3, alt: "代替", mimeType: "image/png" });
  });
  it("a trashed or missing image gives null, and an old value that is not an id is kept as is", async () => {
    await insertMedia("m_bbbbbbbbbbbb", { deleted: true });
    const [a, b, c] = await presentEntries(admin(), withCover, [
      rec({ cover: "m_bbbbbbbbbbbb" }), rec({ cover: "m_cccccccccccc" }), rec({ cover: 5 }),
    ], {});
    expect(a.data.cover).toBeNull();
    expect(b.data.cover).toBeNull();
    expect(c.data.cover).toBe(5);
  });
  it("image multiple: trashed or missing elements are dropped from the array, and old values that are not ids are kept as is", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    await insertMedia("m_bbbbbbbbbbbb", { deleted: true });
    const c: Collection = { ...news, fields: [{ name: "gallery", type: "image", multiple: true }] };
    const [a, b] = await presentEntries(admin(), c, [
      rec({ gallery: ["m_bbbbbbbbbbbb", "m_aaaaaaaaaaaa", "m_cccccccccccc"] }), rec({ gallery: ["m_aaaaaaaaaaaa", "legacy"] }),
    ], {});
    expect(a.data.gallery).toEqual([expect.objectContaining({ id: "m_aaaaaaaaaaaa" })]);
    expect(b.data.gallery).toEqual([expect.objectContaining({ id: "m_aaaaaaaaaaaa" }), "legacy"]);
  });
  it("an old image value that does not look like an id is returned as is without querying", async () => {
    const [e] = await presentEntries(admin(), withCover, [rec({ cover: "legacy-string" })], {});
    expect(e.data.cover).toBe("legacy-string");
  });
  it("fields that are not stored, such as constructor / toString, are not output", async () => {
    const c: Collection = { ...news, fields: [
      { name: "constructor", type: "text" }, { name: "toString", type: "markdown" },
      { name: "valueOf", type: "image" }, { name: "hasOwnProperty", type: "text" } ] };
    const [e] = await presentEntries(admin(), c, [rec({ title: "x" })], {});
    expect(e.data).toEqual({});
    expect(e.html).toEqual({});
    const [s] = await presentEntries(admin(), c, [rec({ constructor: "stored" })], {});
    expect(s.data).toEqual({ constructor: "stored" });
  });
  it("image queries are batched into one even for multiple records", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    await insertMedia("m_bbbbbbbbbbbb");
    const ctx = admin();
    let prepared: string[] = [];
    const db = ctx.db;
    const spy = { ...ctx, db: new Proxy(db, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "prepare") return (sql: string) => { prepared.push(sql); return t.prepare(sql); };
      return typeof v === "function" ? v.bind(t) : v;
    } }) } as typeof ctx;
    await presentEntries(spy, withCover, [
      rec({ cover: "m_aaaaaaaaaaaa" }), rec({ cover: "m_bbbbbbbbbbbb" }), rec({ cover: "m_aaaaaaaaaaaa" }),
    ], {});
    expect(prepared.filter(s => /FROM media/i.test(s))).toHaveLength(1);
    prepared = [];
    await presentEntries(spy, news, [rec({ title: "x" })], {});
    expect(prepared).toHaveLength(0);
  });
  it("images inside a list also become ApiMedia (null if the target is missing), and markdown stays raw", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    const c: Collection = { ...news, fields: [{ name: "items", type: "list", fields: [
      { name: "pic", type: "image" }, { name: "t", type: "markdown" } ] }] };
    const [e] = await presentEntries(admin(), c, [rec({ items: [
      { pic: "m_aaaaaaaaaaaa", t: "# x", gone: 1 }, { pic: "m_zzzzzzzzzzzz" },
    ] })], {});
    const [item, missing] = e.data.items as Array<Record<string, unknown>>;
    expect(item.pic).toMatchObject({ id: "m_aaaaaaaaaaaa" });
    expect(item.t).toBe("# x");
    expect(item).not.toHaveProperty("gone");
    expect(missing.pic).toBeNull();
    expect(e.html).toEqual({});
  });
  it("presentEntry is the single-entry version", async () => {
    const e = await presentEntry(admin(), news, rec({ title: "t" }), {});
    expect(e.data).toEqual({ title: "t" });
  });
});

describe("presentMedia / mediaUrl", () => {
  it("a name with an unpaired surrogate does not throw and is encoded as U+FFFD", () => {
    expect(mediaUrl("https://o", { id: "m_1", filename: "a\udc00b.png" })).toBe("https://o/media/m_1/a%EF%BF%BDb.png");
    expect(mediaUrl("https://o", { id: "m_1", filename: "\ud800" })).toBe("https://o/media/m_1/%EF%BF%BD");
  });
  it("URL and fields", () => {
    expect(mediaUrl("https://o", { id: "m_1", filename: "a b.png" })).toBe("https://o/media/m_1/a%20b.png");
    expect(presentMedia(admin(), { id: "m_1", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "", createdAt: "t" }))
      .toEqual({ id: "m_1", url: "https://cms.test/media/m_1/a.png", filename: "a.png", mimeType: "image/png", size: 1,
        width: null, height: null, alt: "", createdAt: "t" });
  });
});

describe("no reference expansion", () => {
  it("an id left in a field the schema no longer has (such as a removed reference) is not output, and nothing is expanded", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", author: "e_bbbbbbbbbbbb" })], {});
    expect(e.data).toEqual({ title: "t" });
    expect(e).not.toHaveProperty("expanded");
    expect(Object.keys(e)).not.toContain("expanded");
  });
  it("the presenter takes no expand option: the extra option changes nothing", async () => {
    const [plain] = await presentEntries(admin(), news, [rec({ title: "t" })], {});
    const [extra] = await presentEntries(admin(), news, [rec({ title: "t" })], { expand: ["title"] } as never);
    expect(extra).toEqual(plain);
  });
});

describe("review and owner fields", () => {
  const member = () => createCtx(env, "https://cms.test", "member", { name: "hanako", permissions: [] });
  const flagged = rec({ title: "t" }, { status: "draft", createdBy: "hanako", reviewRequested: true });

  it("admin and member see reviewRequested and createdBy", async () => {
    for (const ctx of [admin(), member()]) {
      expect(await presentEntry(ctx, news, flagged, {})).toMatchObject({ reviewRequested: true, createdBy: "hanako" });
    }
    expect(await presentEntry(admin(), news, rec({}), {})).toMatchObject({ reviewRequested: false, createdBy: null });
  });

  it("read keys and the public never see them, in lists either", async () => {
    for (const ctx of [reader(), pub()]) {
      const one = await presentEntry(ctx, news, flagged, {});
      expect(one).not.toHaveProperty("reviewRequested");
      expect(one).not.toHaveProperty("createdBy");
      const [many] = await presentEntries(ctx, news, [flagged], {});
      expect(many).not.toHaveProperty("reviewRequested");
      expect(many).not.toHaveProperty("createdBy");
    }
  });
});
