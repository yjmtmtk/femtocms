import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createCollection } from "../src/core/collections";
import { createEntry, listEntryRecords, publishEntry } from "../src/core/entries";
import { mediaIdsIn, renderMarkdown, rewriteMediaLinks } from "../src/core/markdown";
import { mediaStableUrl, mediaUrl, presentEntries, presentEntry, presentMedia, readCollectionEntries } from "../src/core/present";
import { buildListQuery } from "../src/core/query";
import type { Collection, EntryRecord } from "../src/core/types";
import { countingDb } from "./fixtures/count-db";
import { paidEnv } from "./fixtures/plan";
import { rowsDb } from "./fixtures/rows-db";
import { seedUser, userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");

const news: Collection = {
  id: "c_000000000001", name: "news", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
  fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }],
  createdAt: "t", updatedAt: "t",
};
const withCover: Collection = { ...news, fields: [...news.fields, { name: "cover", type: "image" }] };

const rec = (data: Record<string, unknown>, over: Partial<EntryRecord> = {}): EntryRecord => ({
  id: "e_aaaaaaaaaaaa", collectionId: news.id, slug: null, status: "published", data,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", publishedAt: "2026-01-01T00:00:00.000Z", unpublishAt: null,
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
  // Rule "entities decoded before the URL check": &colon; becomes ":", so the URL is javascript: and is dropped.
  it("an entity reference such as javascript&colon; is decoded and the link dropped", () => {
    expect(renderMarkdown("[x](javascript&colon;alert(1))")).toBe("<p>x</p>\n");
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
  it("markdown is its source by default; with html it goes only into html, and raw HTML is escaped", async () => {
    const [plain] = await presentEntries(admin(), news, [rec({ title: "t", body: "# 見出し\n<script>x</script>" })], {});
    expect(plain.data.body).toBe("# 見出し\n<script>x</script>");
    expect(plain).not.toHaveProperty("html");
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: "# 見出し\n<script>x</script>" })], { html: true });
    expect(e.data).not.toHaveProperty("body");
    expect(e.html!.body).toContain("<h1>見出し</h1>");
    expect(e.html!.body).not.toContain("<script>");
  });
  it("fields removed from the schema are not output", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", removed: 1 })], {});
    expect(e.data).not.toHaveProperty("removed");
  });
  it("an old value of the wrong type does not break it", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: 123 })], { html: true });
    expect(e.data.body).toBe(123);
    expect(e.html).not.toHaveProperty("body");
  });
  it("with fields, only those data keys are output", async () => {
    const [e] = await presentEntries(admin(), news, [rec({ title: "t", body: "b" })], { fields: ["title"], html: true });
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
      url: "https://cms.test/media/m_aaaaaaaaaaaa/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B%20%E7%94%BB%E5%83%8F.png?v=1",
      stableUrl: "https://cms.test/media/m_aaaaaaaaaaaa/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B%20%E7%94%BB%E5%83%8F.png", version: 1,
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
      { name: "valueOf", type: "image" }, { name: "hasOwnProperty", type: "reference", collection: "news" } ] };
    const [e] = await presentEntries(admin(), c, [rec({ title: "x" })], { expand: ["hasOwnProperty"], html: true });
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
  it("images inside a list also become ApiMedia, and references stay ids (null if the target is missing)", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    const target = await createEntry(admin(), "news", { data: { title: "t" } });
    const c: Collection = { ...news, fields: [{ name: "items", type: "list", fields: [
      { name: "pic", type: "image" }, { name: "ref", type: "reference", collection: "news" }, { name: "t", type: "markdown" } ] }] };
    const [e] = await presentEntries(admin(), c, [rec({ items: [
      { pic: "m_aaaaaaaaaaaa", ref: target.id, t: "# x", gone: 1 }, { ref: "e_zzzzzzzzzzzz" },
    ] })], {});
    const [item, missing] = e.data.items as Array<Record<string, unknown>>;
    expect(item.pic).toMatchObject({ id: "m_aaaaaaaaaaaa" });
    expect(item.ref).toBe(target.id);
    expect(item.t).toBe("# x");
    expect(item).not.toHaveProperty("gone");
    expect(missing.ref).toBeNull();
    expect(e).not.toHaveProperty("html");
  });
  it("file values read back as media objects", async () => {
    await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, alt, created_at) VALUES ('m_pdfpdfpdf000', 'manual.pdf', 'application/pdf', 99, '', 'now')").run();
    await insertMedia("m_bbbbbbbbbbbb", { deleted: true });
    const c: Collection = { ...news, fields: [
      { name: "doc", type: "file" }, { name: "docs", type: "file", multiple: true },
      { name: "rows", type: "list", fields: [{ name: "f", type: "file" }] },
    ] };
    const [e, t] = await presentEntries(admin(), c, [
      rec({ doc: "m_pdfpdfpdf000", docs: ["m_bbbbbbbbbbbb", "m_pdfpdfpdf000", "m_cccccccccccc"], rows: [{ f: "m_pdfpdfpdf000" }] }),
      rec({ doc: "m_bbbbbbbbbbbb" }),
    ], {});
    expect(e.data.doc).toMatchObject({
      id: "m_pdfpdfpdf000", url: "https://cms.test/media/m_pdfpdfpdf000/manual.pdf?v=1", filename: "manual.pdf", mimeType: "application/pdf", size: 99,
    });
    expect(e.data.docs).toEqual([expect.objectContaining({ id: "m_pdfpdfpdf000" })]);
    expect((e.data.rows as Array<Record<string, unknown>>)[0]!.f).toMatchObject({ id: "m_pdfpdfpdf000" });
    expect(t.data.doc).toBeNull();
  });
  it("presentEntry is the single-entry version", async () => {
    const e = await presentEntry(admin(), news, rec({ title: "t" }), {});
    expect(e.data).toEqual({ title: "t" });
  });
});

describe("Markdown media links", () => {
  const ID = "m_aaaaaaaaaaaa";
  const body = [`[pdf](https://cms.test/media/${ID}/a.pdf)`, `![img](/media/${ID}/old-name.png?v=1#top)`].join("\n\n");

  it("Markdown media links are rewritten to the current versioned URL", async () => {
    await insertMedia(ID, { filename: "a.png" });
    const [e1] = await presentEntries(admin(), news, [rec({ body })], { html: true });
    expect(e1.html!.body).toContain(`href="https://cms.test/media/${ID}/a.png?v=1"`);
    expect(e1.html!.body).toContain(`src="https://cms.test/media/${ID}/a.png?v=1#top"`);
    // After a replace the row carries the new version and filename; the stored Markdown is untouched.
    await env.DB.prepare("UPDATE media SET version = 2, filename = 'b c.png' WHERE id = ?").bind(ID).run();
    const [e2] = await presentEntries(admin(), news, [rec({ body })], { html: true });
    expect(e2.html!.body).toContain(`href="https://cms.test/media/${ID}/b%20c.png?v=2"`);
    expect(e2.html!.body).toContain(`src="https://cms.test/media/${ID}/b%20c.png?v=2#top"`);
    expect((await presentEntries(admin(), news, [rec({ body })], {}))[0].data.body).toBe(body);
  });

  it("a filename with quotes and an ampersand keeps the href well-formed and escaped", async () => {
    await insertMedia(ID, { filename: `a"b&c'.png` });
    const [e] = await presentEntries(admin(), news, [rec({ body: `[x](/media/${ID}/a.png) ![y](/media/${ID})` })], { html: true });
    const expected = `https://cms.test/media/${ID}/a%22b%26c&#39;.png?v=1`;
    expect(e.html!.body).toContain(`<a href="${expected}">x</a>`);
    expect(e.html!.body).toContain(`<img src="${expected}" alt="y">`);
    const urls = new Map([[ID, `https://cms.test/media/${ID}/a"b&c'.png?v=1`]]);
    expect(rewriteMediaLinks(`<a href="/media/${ID}">x</a>`, urls, "https://cms.test"))
      .toBe(`<a href="https://cms.test/media/${ID}/a&quot;b&amp;c&#39;.png?v=1">x</a>`);
  });

  it("looks the media of every Markdown field and entry up in one query", async () => {
    await insertMedia(ID);
    const ctx = admin();
    const prepared: string[] = [];
    const spy = { ...ctx, db: new Proxy(ctx.db, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "prepare") return (sql: string) => { prepared.push(sql); return t.prepare(sql); };
      return typeof v === "function" ? v.bind(t) : v;
    } }) } as typeof ctx;
    const out = await presentEntries(spy, news, [rec({ body }), rec({ body: `![](/media/${ID})` }, { id: "e_bbbbbbbbbbbb" })], { html: true });
    expect(prepared.filter((q) => /FROM media/i.test(q))).toHaveLength(1);
    expect(out[1].html!.body).toContain(`src="https://cms.test/media/${ID}/a.png?v=1"`);
  });

  it("media links in tables, quotes and autolinks are rewritten", async () => {
    await insertMedia(ID, { filename: "a.png" });
    const body = `| ![x](/media/${ID} "t") |\n|---|\n\n> [a](/media/${ID}?x=1&y=2)\n\n<https://cms.test/media/${ID}>`;
    const [e] = await presentEntries(admin(), news, [rec({ body })], { html: true });
    expect(e.html!.body).toContain(`<img src="https://cms.test/media/${ID}/a.png?v=1" alt="x" title="t">`);
    expect(e.html!.body).toContain(`<a href="https://cms.test/media/${ID}/a.png?v=1">a</a>`);
    expect(e.html!.body).toContain(`<a href="https://cms.test/media/${ID}/a.png?v=1">https://cms.test/media/${ID}</a>`);
    expect(mediaIdsIn(renderMarkdown(body), "https://cms.test")).toEqual(new Set([ID]));
  });

  it("rewriteMediaLinks leaves foreign, unknown and text URLs alone", () => {
    const urls = new Map([[ID, "https://cms.test/media/m_aaaaaaaaaaaa/a.png?v=3"]]);
    const html = [
      `<a href="https://other.test/media/${ID}/a.png">foreign</a>`,
      `<a href="/media/m_bbbbbbbbbbbb/x.png">unknown</a>`,
      `<a href="/media/${ID}x/a.png">not an id</a>`,
      `<a href="/mediax/${ID}">prefix</a>`,
      `<p>text /media/${ID}/a.png and href=&quot;/media/${ID}&quot;</p>`,
    ].join("");
    expect(rewriteMediaLinks(html, urls, "https://cms.test")).toBe(html);
    expect(mediaIdsIn(html, "https://cms.test").size).toBe(1);
    expect(mediaIdsIn(html, "https://cms.test").has("m_bbbbbbbbbbbb")).toBe(true);
    expect(rewriteMediaLinks(`<a href="/media/${ID}">x</a>`, urls, "https://cms.test")).toBe(`<a href="https://cms.test/media/${ID}/a.png?v=3">x</a>`);
  });
});

describe("presentMedia / mediaUrl", () => {
  it("a name with an unpaired surrogate does not throw and is encoded as U+FFFD", () => {
    expect(mediaUrl("https://o", { id: "m_1", filename: "a\udc00b.png", version: 1 })).toBe("https://o/media/m_1/a%EF%BF%BDb.png?v=1");
    expect(mediaUrl("https://o", { id: "m_1", filename: "\ud800", version: 1 })).toBe("https://o/media/m_1/%EF%BF%BD?v=1")
    expect(mediaStableUrl("https://o", { id: "m_1", filename: "\ud800" })).toBe("https://o/media/m_1/%EF%BF%BD");
  });
  it("media objects carry url with ?v=, stableUrl and version", async () => {
    expect(mediaUrl("https://o", { id: "m_1", filename: "a b.png", version: 3 })).toBe("https://o/media/m_1/a%20b.png?v=3");
    expect(mediaStableUrl("https://o", { id: "m_1", filename: "a b.png" })).toBe("https://o/media/m_1/a%20b.png");
    expect(await presentMedia(admin(), { id: "m_1", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "", version: 1, createdAt: "t", private: false }))
      .toEqual({ id: "m_1", url: "https://cms.test/media/m_1/a.png?v=1", stableUrl: "https://cms.test/media/m_1/a.png", version: 1,
        filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "", createdAt: "t", private: false });
  });
});

describe("reference expansion", () => {
  let author: EntryRecord;
  let post: Collection;
  beforeEach(async () => {
    await createCollection(admin(), { name: "authors", fields: [{ name: "name", type: "text" }, { name: "bio", type: "markdown" }, { name: "avatar", type: "image" }] });
    await createCollection(admin(), { name: "secret", public: false, fields: [{ name: "name", type: "text" }] });
    post = await createCollection(admin(), { name: "posts", fields: [
      { name: "title", type: "text" },
      { name: "author", type: "reference", collection: "authors" },
      { name: "hidden", type: "reference", collection: "secret" } ] });
    author = await createEntry(admin(), "authors", { data: { name: "山田", bio: "# hi" }, status: "published" });
  });
  const postRec = (data: Record<string, unknown>): EntryRecord => rec(data, { collectionId: post.id });

  it("by default an id string; with expand an ApiEntry (with html, not expanded further)", async () => {
    const [plain] = await presentEntries(pub(), post, [postRec({ author: author.id })], {});
    expect(plain.data.author).toBe(author.id);
    const [exp] = await presentEntries(pub(), post, [postRec({ author: author.id })], { expand: ["author"], html: true });
    expect(exp.data.author).toMatchObject({ id: author.id, data: { name: "山田" } });
    expect((exp.data.author as { html: Record<string, string> }).html.bio).toContain("<h1>hi</h1>");
  });
  it("expanded lists the names of fields replaced by their targets with expand (expanded is omitted when nothing is replaced)", async () => {
    const [plain] = await presentEntries(pub(), post, [postRec({ author: author.id })], {});
    expect(plain).not.toHaveProperty("expanded");
    const [exp] = await presentEntries(pub(), post, [postRec({ author: author.id })], { expand: ["author", "nope"] });
    expect(exp.expanded).toEqual(["author"]);
    expect(exp.data.author).toMatchObject({ id: author.id });
    expect(exp.data.author).not.toHaveProperty("expanded");
    const [none] = await presentEntries(pub(), post, [postRec({})], { expand: ["author"] });
    expect(none).not.toHaveProperty("expanded");
    const multi: Collection = { ...post, fields: [{ name: "authors", type: "reference", collection: "authors", multiple: true }] };
    const [m] = await presentEntries(pub(), multi, [postRec({ authors: [author.id] })], { expand: ["authors"] });
    expect(m.expanded).toEqual(["authors"]);
  });
  it("if the expanded target is a draft, public gets null and admin sees it", async () => {
    const draft = await createEntry(admin(), "authors", { data: { name: "下書き" } });
    const r = postRec({ author: draft.id });
    expect((await presentEntries(pub(), post, [r], { expand: ["author"] }))[0].data.author).toBeNull();
    expect((await presentEntries(reader(), post, [r], { expand: ["author"] }))[0].data.author).toBeNull();
    expect((await presentEntries(admin(), post, [r], { expand: ["author"] }))[0].data.author).toMatchObject({ id: draft.id });
  });
  it("reference multiple: by default an array of ids (missing elements are dropped); with expand, elements that cannot be read (such as drafts) are also dropped", async () => {
    const multi: Collection = { ...post, fields: [{ name: "authors", type: "reference", collection: "authors", multiple: true }] };
    const draft = await createEntry(admin(), "authors", { data: { name: "下書き" } });
    const r = postRec({ authors: [draft.id, author.id, "e_nonexistent0"] });
    expect((await presentEntries(pub(), multi, [r], {}))[0].data.authors).toEqual([draft.id, author.id]);
    expect((await presentEntries(pub(), multi, [r], { expand: ["authors"] }))[0].data.authors)
      .toEqual([expect.objectContaining({ id: author.id, data: expect.objectContaining({ name: "山田" }) })]);
    expect((await presentEntries(admin(), multi, [r], { expand: ["authors"] }))[0].data.authors)
      .toEqual([expect.objectContaining({ id: draft.id }), expect.objectContaining({ id: author.id })]);
  });
  it("a trashed or missing target gives null", async () => {
    await env.DB.prepare("UPDATE entries SET deleted_at = 'now' WHERE id = ?").bind(author.id).run();
    expect((await presentEntries(admin(), post, [postRec({ author: author.id })], { expand: ["author"] }))[0].data.author).toBeNull();
    expect((await presentEntries(admin(), post, [postRec({ author: "e_nonexistent0" })], { expand: ["author"] }))[0].data.author).toBeNull();
  });
  it("a target in a private collection gives null for public and is visible to read", async () => {
    const s = await createEntry(admin(), "secret", { data: { name: "x" }, status: "published" });
    const r = postRec({ hidden: s.id });
    expect((await presentEntries(pub(), post, [r], { expand: ["hidden"] }))[0].data.hidden).toBeNull();
    expect((await presentEntries(reader(), post, [r], { expand: ["hidden"] }))[0].data.hidden).toMatchObject({ id: s.id });
  });
  it("a target that is an entry of another collection gives null", async () => {
    const s = await createEntry(admin(), "secret", { data: { name: "x" }, status: "published" });
    expect((await presentEntries(admin(), post, [postRec({ author: s.id })], { expand: ["author"] }))[0].data.author).toBeNull();
  });
  describe("even without expand, a missing target, a trashed target, a target in a trashed collection or in another collection gives null (dropped for multiple)", () => {
    let gone: { trashed: string; inTrashedCollection: string; other: string };
    beforeEach(async () => {
      const t = await createEntry(admin(), "authors", { data: { name: "捨てた" }, status: "published" });
      await env.DB.prepare("UPDATE entries SET deleted_at = 'now' WHERE id = ?").bind(t.id).run();
      await createCollection(admin(), { name: "old", fields: [{ name: "name", type: "text" }] });
      const o = await createEntry(admin(), "old", { data: { name: "x" }, status: "published" });
      await env.DB.prepare("UPDATE collections SET deleted_at = 'now' WHERE name = 'old'").run();
      const s = await createEntry(admin(), "secret", { data: { name: "x" }, status: "published" });
      gone = { trashed: t.id, inTrashedCollection: o.id, other: s.id };
    });

    it("a single reference (top level)", async () => {
      const out = await presentEntries(pub(), post, [
        postRec({ author: author.id }), postRec({ author: gone.trashed }), postRec({ author: gone.other }),
        postRec({ author: "e_nonexistent0" }), postRec({ author: "legacy" }),
      ], {});
      expect(out.map((e) => e.data.author)).toEqual([author.id, null, null, null, "legacy"]);
      // the collection itself being trashed
      const oldRef: Collection = { ...post, fields: [{ name: "o", type: "reference", collection: "old" }] };
      expect((await presentEntries(admin(), oldRef, [postRec({ o: gone.inTrashedCollection })], {}))[0].data.o).toBeNull();
    });

    it("multiple and inside a list", async () => {
      const c: Collection = { ...post, fields: [
        { name: "many", type: "reference", collection: "authors", multiple: true },
        { name: "rows", type: "list", fields: [{ name: "who", type: "reference", collection: "authors" }, { name: "all", type: "reference", collection: "authors", multiple: true }] },
      ] };
      const [e] = await presentEntries(admin(), c, [postRec({
        many: [gone.trashed, author.id, gone.other, "e_nonexistent0"],
        rows: [{ who: gone.trashed, all: [author.id, gone.trashed] }, { who: author.id }],
      })], {});
      expect(e.data.many).toEqual([author.id]);
      expect(e.data.rows).toEqual([{ who: null, all: [author.id] }, { who: author.id }]);
    });

    it("references inside an expanded entry are handled the same way", async () => {
      await createCollection(admin(), { name: "people", fields: [
        { name: "name", type: "text" }, { name: "friend", type: "reference", collection: "authors" },
      ] });
      const p = await createEntry(admin(), "people", { data: { name: "p", friend: author.id }, status: "published" });
      await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind(JSON.stringify({ name: "p", friend: gone.trashed }), p.id).run();
      const c = await createCollection(admin(), { name: "notes", fields: [{ name: "by", type: "reference", collection: "people" }] });
      const [e] = await presentEntries(admin(), c, [rec({ by: p.id }, { collectionId: c.id })], { expand: ["by"] });
      expect((e.data.by as { data: Record<string, unknown> }).data.friend).toBeNull();
    });

    it("the existence check of references needs one query to entries, however many there are", async () => {
      const ctx = admin();
      const prepared: string[] = [];
      const spy = { ...ctx, db: new Proxy(ctx.db, { get(t, p) {
        const v = Reflect.get(t, p) as unknown;
        if (p === "prepare") return (sql: string) => { prepared.push(sql); return t.prepare(sql); };
        return typeof v === "function" ? v.bind(t) : v;
      } }) } as typeof ctx;
      const records = Array.from({ length: 30 }, (_, i) => postRec({ author: i % 2 ? author.id : gone.trashed }));
      const out = await presentEntries(spy, post, records, {});
      expect(out[0].data.author).toBeNull();
      expect(out[1].data.author).toBe(author.id);
      expect(prepared.filter(s => /FROM entries/i.test(s))).toHaveLength(1);
    });
  });

  it("images of expanded targets are also resolved, with 1 media query and 1 entries query", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    const a2 = await createEntry(admin(), "authors", { data: { name: "b", avatar: "m_aaaaaaaaaaaa" }, status: "published" });
    await publishEntry(admin(), "authors", a2.id);
    const ctx = pub();
    const prepared: string[] = [];
    const spy = { ...ctx, db: new Proxy(ctx.db, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "prepare") return (sql: string) => { prepared.push(sql); return t.prepare(sql); };
      return typeof v === "function" ? v.bind(t) : v;
    } }) } as typeof ctx;
    const out = await presentEntries(spy, post, [postRec({ author: author.id }), postRec({ author: a2.id })], { expand: ["author"] });
    expect((out[1].data.author as { data: { avatar: unknown } }).data.avatar).toMatchObject({ id: "m_aaaaaaaaaaaa" });
    expect(prepared.filter(s => /FROM media/i.test(s))).toHaveLength(1);
    expect(prepared.filter(s => /^SELECT e\.\*, c\.id AS c_id/.test(s))).toHaveLength(1); // the expanded targets with their collections
    expect(prepared.filter(s => /FROM collections WHERE/i.test(s))).toHaveLength(0); // no collection read of its own
    expect(prepared.filter(s => /^SELECT e\.id, c\.name AS cname/.test(s))).toHaveLength(0); // nothing to check: no lookup of entries is sent
  });
});

describe("review and owner fields", () => {
  const flagged = rec({ title: "t" }, { status: "draft", createdBy: "u_hanako", updatedBy: "u_taro", reviewRequested: true });

  it("staff see reviewRequested, and createdBy / updatedBy as the users' current names", async () => {
    await seedUser("u_hanako", "hanako", "contributor");
    await seedUser("u_taro", "taro", "editor");
    for (const role of ["admin", "editor", "contributor"] as const) {
      expect(await presentEntry(userCtx(role, "u_x", "x"), news, flagged, {}))
        .toMatchObject({ reviewRequested: true, createdBy: "hanako", updatedBy: "taro" });
    }
    await env.DB.prepare("UPDATE users SET name = 'Hanako Y' WHERE id = 'u_hanako'").run();
    expect(await presentEntry(admin(), news, flagged, {})).toMatchObject({ createdBy: "Hanako Y", updatedBy: "taro" });
    expect(await presentEntry(admin(), news, rec({}), {})).toMatchObject({ reviewRequested: false, createdBy: null, updatedBy: null });
    // An id that names no user (an imported entry, say) shows as null.
    expect(await presentEntry(admin(), news, rec({}, { createdBy: "u_gone" }), {})).toMatchObject({ createdBy: null });
  });

  it("readers and the public never see them, in lists either", async () => {
    await seedUser("u_hanako", "hanako", "contributor");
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

describe("D1 round trips", () => {
  it("presenting an entry reads media, references and names in one D1 call", async () => {
    await seedUser("u_hanako", "hanako", "editor");
    const editor = userCtx("editor", "u_hanako", "hanako");
    await insertMedia("m_aaaaaaaaaaa1", { filename: "cover.png" });
    await insertMedia("m_aaaaaaaaaaa2", { filename: "inline.png" });
    await createCollection(admin(), { name: "categories", fields: [{ name: "title", type: "text" }] });
    await createCollection(admin(), { name: "posts", fields: [
      { name: "image", type: "image" }, { name: "category", type: "reference", collection: "categories" }, { name: "body", type: "markdown" },
    ] });
    const cat = await createEntry(admin(), "categories", { data: { title: "c" } });
    const record = await createEntry(editor, "posts", {
      data: { image: "m_aaaaaaaaaaa1", category: cat.id, body: "![x](/media/m_aaaaaaaaaaa2/inline.png)" },
    });
    const { getCollection } = await import("../src/core/collections");
    const c = await getCollection(admin(), "posts");

    const counted = countingDb(env.DB);
    const ctx = createCtx({ ...env, DB: counted.db }, "https://cms.test", "editor", { id: "u_hanako", name: "hanako" });
    const e = await presentEntry(ctx, c, record, { html: true });
    expect(counted.calls).toHaveLength(1);
    expect((e.data.image as { url: string }).url).toBe("https://cms.test/media/m_aaaaaaaaaaa1/cover.png?v=1");
    expect(e.data.category).toBe(cat.id);
    expect(e.html!.body).toContain('src="https://cms.test/media/m_aaaaaaaaaaa2/inline.png?v=1"');
    expect(e.createdBy).toBe("hanako");
  });

  it("expand reads its targets in one statement", async () => {
    const facets = await createCollection(admin(), { name: "facets", fields: [{ name: "name", type: "text" }, { name: "note", type: "markdown" }] });
    const products = await createCollection(admin(), { name: "products", fields: [
      { name: "title", type: "text" }, { name: "category", type: "reference", collection: "facets" },
    ] });
    const f1 = await createEntry(admin(), "facets", { data: { name: "one", note: "*a*" }, status: "published" });
    const f2 = await createEntry(admin(), "facets", { data: { name: "two" }, status: "published" });
    const records = [f1, f2, f1].map((f, i) => rec({ title: `p${i}`, category: f.id }, { id: `e_product00000${i}`, collectionId: products.id }));

    const counted = countingDb(env.DB);
    const ctx = createCtx({ ...env, DB: counted.db }, "https://cms.test", "public");
    const out = await presentEntries(ctx, products, records, { expand: ["category"] });
    expect(counted.calls).toHaveLength(1); // the targets with their collections; nothing else to look up
    expect(counted.calls[0]).toMatch(/^SELECT e\.\*/);
    // The same as presenting each target on its own.
    expect(out.map((e) => e.data.category)).toEqual([
      await presentEntry(pub(), facets, f1, {}), await presentEntry(pub(), facets, f2, {}), await presentEntry(pub(), facets, f1, {}),
    ]);
    expect(out.map((e) => e.expanded)).toEqual([["category"], ["category"], ["category"]]);
  });

  it("a lookup with nothing to look up is not sent", async () => {
    await insertMedia("m_aaaaaaaaaaa1");
    const m = rowsDb(env.DB);
    const ctx = createCtx({ ...env, DB: m.db }, "https://cms.test", "public");
    const e = await presentEntry(ctx, withCover, rec({ title: "t", cover: "m_aaaaaaaaaaa1" }), {});
    expect((e.data.cover as { id: string }).id).toBe("m_aaaaaaaaaaa1");
    expect(m.trips).toHaveLength(1);
    expect(m.trips[0]!.map((s) => s.sql.slice(0, 20))).toEqual(["SELECT m.* FROM medi"]);
  });
});

describe("lists with fields read only the named fields", () => {
  const every = [
    { name: "title", type: "text" }, { name: "summary", type: "textarea" }, { name: "body", type: "markdown" },
    { name: "price", type: "number" }, { name: "onSale", type: "boolean" }, { name: "at", type: "datetime" },
    { name: "kind", type: "select", options: ["a", "b"] }, { name: "kinds", type: "select", options: ["a", "b"], multiple: true },
    { name: "cover", type: "image" }, { name: "photos", type: "image", multiple: true }, { name: "doc", type: "file" },
    { name: "maker", type: "reference", collection: "makers" }, { name: "makers", type: "reference", collection: "makers", multiple: true },
    { name: "gallery", type: "list", fields: [{ name: "img", type: "image" }, { name: "caption", type: "text" }] },
    { name: "extra", type: "json" },
  ];
  let all: Collection;
  beforeEach(async () => {
    await insertMedia("m_000000000001");
    await insertMedia("m_000000000002", { filename: "b.png" });
    await createCollection(admin(), { name: "makers", fields: [{ name: "name", type: "text" }] });
    const maker = await createEntry(admin(), "makers", { data: { name: "M" }, status: "published" });
    all = await createCollection(admin(), { name: "all", fields: every });
    const at = "2026-01-01T00:00:00.000Z";
    await createEntry(admin(), "all", { status: "published", publishedAt: at, data: {
      title: "full", summary: "s\nt", body: "# B [x](/media/m_000000000001/a.png)", price: 1.5, onSale: false, at, kind: "a",
      kinds: ["a", "b"], cover: "m_000000000001", photos: ["m_000000000001", "m_000000000002"], doc: "m_000000000002",
      maker: maker.id, makers: [maker.id, maker.id], gallery: [{ img: "m_000000000002", caption: "c" }, { caption: "only" }],
      extra: { a: null, b: [null], c: { d: [1, "2", true] } },
    } });
    await createEntry(admin(), "all", { status: "published", publishedAt: "2026-01-02T00:00:00.000Z", data: { title: "sparse" } });
    await createEntry(admin(), "all", { status: "published", publishedAt: "2026-01-03T00:00:00.000Z", data: {
      title: "", price: 0, onSale: true, extra: [null, 0, ""], kinds: [], photos: [],
    } });
  });

  it("the projection presents the same page", async () => {
    const names = every.map((f) => f.name);
    for (const fields of [names, ["title", "price", "extra", "makers", "gallery"], ["title", "nope"], ["nope"]]) {
      for (const limit of [10, 1000]) {
        for (const opts of [{}, { html: true }, { html: true, expand: ["maker", "makers"] }]) {
          const ctx = createCtx(paidEnv(), "https://cms.test", "public");
          const projected = await readCollectionEntries(ctx, "all", { fields, limit, ...opts });
          // Full rows: the same page without fields, presented with the same options.
          const full = await listEntryRecords(ctx, "all", { limit, ...opts });
          const items = await presentEntries(ctx, all, full.items, { fields, ...opts });
          const got = (projected as { items: unknown[] }).items;
          expect(got, `${fields} ${limit} ${JSON.stringify(opts)}`).toEqual(items);
          expect(JSON.stringify(got)).toBe(JSON.stringify(items));
        }
      }
    }
  });

  it("projects the named fields that are fields; names that are not fields never reach the SQL", () => {
    const q = buildListQuery(all, { fields: ["title", "x'y", "price"] }, { role: "public", userId: null }, "2026-12-01T00:00:00.000Z", 100);
    expect(q.projected).toBe(true);
    expect(q.sql).toContain("json_object('title', data -> '$.title', 'price', data -> '$.price')");
    expect(q.sql).not.toContain("x'y");
    expect(buildListQuery(all, {}, { role: "public", userId: null }, "2026-12-01T00:00:00.000Z", 100).projected).toBe(false);
  });

  it("more than 63 fields read full rows", () => {
    const many: Collection = { ...news, fields: Array.from({ length: 64 }, (_, i) => ({ name: `f${i}`, type: "text" as const })) };
    const q = buildListQuery(many, { fields: many.fields.map((f) => f.name) }, { role: "public", userId: null }, "2026-12-01T00:00:00.000Z", 100);
    expect(q.projected).toBe(false);
    expect(q.sql).not.toContain("json_object");
    const fewer = buildListQuery(many, { fields: many.fields.slice(0, 63).map((f) => f.name) }, { role: "public", userId: null }, "2026-12-01T00:00:00.000Z", 100);
    expect(fewer.projected).toBe(true);
  });
});
