import { SELF, env } from "cloudflare:test";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, putSingle } from "../src/core/entries";
import { FemtoError, unavailable } from "../src/core/errors";
import { createPreviewUrl } from "../src/core/preview";
import { createRenderer, type RenderRequest } from "../src/render/core.js";
import { renderHtml } from "../src/render/html";
import { coreLoader } from "../src/site/loader";
import { assertAskedFields, normalizeMarkup, renderFixture, renderFixtures } from "./fixtures/render";

const ORIGIN = "https://cms.test";
const admin = () => createCtx(env, ORIGIN, "admin");
const pub = () => createCtx(env, ORIGIN, "public");
const getJson = async (path: string) => (await SELF.fetch(`${ORIGIN}${path}`)).json();

const page = (title: string, body: string, htmlAttributes: Record<string, string> = {}) =>
  `<!DOCTYPE html>\n<html lang="en"${Object.entries(htmlAttributes).map(([k, v]) => ` ${k}="${v}"`).join("")}><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
const bodyOf = (html: string) => /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? "";
const titleOf = (html: string) => /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? "";

// requestKey only reads the request, so any document will do.
const keyOf = (req: RenderRequest) => createRenderer({ document: null }).requestKey(req);

describe("renderHtml: the shared fixtures on the server DOM", () => {
  for (const [file, fx] of renderFixtures) {
    it(`${file}: ${fx.name}`, async () => {
      const out = await renderHtml(page(fx.title ?? "", fx.html, fx.htmlAttributes), {
        pageUrl: fx.env.pageUrl,
        route: fx.env.route,
        timeZone: fx.env.timeZone,
        load: async (req) => {
          const key = keyOf(req);
          if (!(key in fx.data)) throw new Error(`fixture has no data for ${key}`);
          assertAskedFields(key, req, fx.data[key]);
          return structuredClone(fx.data[key]);
        },
      });
      expect(normalizeMarkup(bodyOf(out.html))).toBe(normalizeMarkup(fx.expected));
      if (fx.expectedTitle !== undefined) expect(titleOf(out.html)).toBe(fx.expectedTitle);
    });
  }

  it("keeps the doctype and the rest of the page, and adds the embed style to <head>", async () => {
    const fx = renderFixture("list-default-href.json");
    const out = await renderHtml(page("Home", `<header>H</header>${fx.html}<footer>F</footer>`), {
      pageUrl: fx.env.pageUrl, load: async (req) => structuredClone(fx.data[keyOf(req)]),
    });
    expect(out.html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(out.html).toContain('<html lang="en">');
    expect(out.html).toContain("<header>H</header>");
    expect(out.html).toContain("<footer>F</footer>");
    expect(out.html).toMatch(/<head>.*<style id="fcms-style">/s);
    expect(out.rendered).toBe(1);
  });

  it("a page without embeds comes back unchanged and reports nothing rendered", async () => {
    const html = page("Plain", "<p>no embeds</p>");
    const out = await renderHtml(html, { pageUrl: `${ORIGIN}/`, load: async () => { throw new Error("not called"); } });
    expect(out.rendered).toBe(0);
    expect(out.html).toBe(html);
  });

  it("text the renderer writes into <title> or a <textarea> stays text (linkedom writes those raw)", async () => {
    const evil = "</title></textarea><script>alert(1)</script> & co";
    const out = await renderHtml(page("Site &amp; Co &lt;x&gt;", `<div data-femtocms-entry="news" data-slug="a" data-document-title><template><textarea data-field="title"></textarea><textarea>keep &lt;b&gt; &amp;</textarea></template></div>`), {
      pageUrl: `${ORIGIN}/`,
      load: async () => ({ id: "e_1", slug: "a", status: "published", data: { title: evil }, html: {} }),
    });
    expect(out.html).not.toContain("<script>");
    expect(titleOf(out.html)).toBe("&lt;/title&gt;&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; co | Site &amp; Co &lt;x&gt;");
    expect(out.html).toContain("<textarea data-field=\"title\">&lt;/title&gt;&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; co</textarea>");
    expect(out.html).toContain("<textarea>keep &lt;b&gt; &amp;</textarea>");
  });

  it("entry text in a template's <script> or <style> cannot close the element (linkedom writes those raw too)", async () => {
    const tpl = `<template><script type="application/ld+json" data-field="ld"></script><style data-field="css"></style></template>`;
    const out = await renderHtml(page("P", `<script>var own = "</p>";</script><div data-femtocms-entry="news" data-slug="a">${tpl}</div>`), {
      pageUrl: `${ORIGIN}/`,
      load: async () => ({
        id: "e_1", slug: "a", status: "published", html: {},
        data: { ld: '{"x":"</script><script>alert(1)</script> <!-- </SCRIPT >"}', css: "</style><img src=x onerror=alert(2)> </STYLE" },
      }),
    });
    expect(out.html).not.toContain("<script>alert(1)</script>"); // still text inside the JSON string, never a closed element
    expect(out.html).toContain('<style data-field="css"><\\/style><img src=x onerror=alert(2)> <\\/STYLE</style>'); // inert text
    expect(out.html.match(/<\/script/gi)!.length).toBe(2); // the page's own script and the ld+json one
    expect(out.html.match(/<\/style/gi)!.length).toBe(2); // the embed style in <head> and the template's
    expect(out.html).toContain('<script type="application/ld+json" data-field="ld">{"x":"<\\/script><script>alert(1)<\\/script> <\\u0021-- <\\/SCRIPT >"}</script>');
    expect(out.html).toContain(`<script>var own = "</p>";</script>`); // the page's own scripts are left alone
  });

  it("a page's own title with character references survives a render unchanged", async () => {
    const out = await renderHtml(page("Tom &amp; Jerry &lt;3", `<div data-femtocms="news" data-limit="1"></div>`), {
      pageUrl: `${ORIGIN}/`, load: async () => ({ items: [], hasMore: false }),
    });
    expect(titleOf(out.html)).toBe("Tom &amp; Jerry &lt;3");
  });

  it("dates default to UTC on the server", async () => {
    const out = await renderHtml(page("", `<div data-femtocms="news" data-limit="1" data-locale="ja" data-fields="publishedAt"></div>`), {
      pageUrl: `${ORIGIN}/`,
      load: async () => ({ items: [{ id: "e_1", slug: "a", status: "published", publishedAt: "2026-11-26T20:00:00.000Z", data: {}, html: {} }], hasMore: false }),
    });
    expect(out.html).toContain(">2026/11/26</time>");
  });
});

describe("coreLoader: the same bodies as the public API", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "authors", fields: [{ name: "name", type: "text", required: true }] });
    await createCollection(admin(), {
      name: "news",
      fields: [
        { name: "title", type: "text", required: true },
        { name: "body", type: "markdown" },
        { name: "category", type: "text" },
        { name: "author", type: "reference", collection: "authors" },
      ],
    });
    await createCollection(admin(), { name: "about", kind: "single", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }] });
    const hanako = await createEntry(admin(), "authors", { data: { name: "Hanako" }, slug: "hanako", status: "published" });
    await createEntry(admin(), "news", { data: { title: "Old", category: "x" }, slug: "old", status: "published", publishedAt: "2026-01-01T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "New", body: "**b**", category: "y", author: hanako.id }, slug: "new", status: "published", publishedAt: "2026-02-01T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "Later" }, slug: "later", status: "published", publishedAt: "2099-01-01T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "Gone" }, slug: "gone", status: "published", publishedAt: "2026-01-02T00:00:00Z", unpublishAt: "2026-01-03T00:00:00Z" });
    await createEntry(admin(), "news", { data: { title: "Draft" }, slug: "draft" });
    await putSingle(admin(), "about", { data: { title: "About", body: "We *make*." }, status: "published" });
  });

  const list = (over: Partial<Extract<RenderRequest, { kind: "list" }>> = {}): RenderRequest =>
    ({ kind: "list", collection: "news", limit: 10, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false, ...over });
  const entry = (key: string, over: Partial<Extract<RenderRequest, { kind: "entry" }>> = {}): RenderRequest =>
    ({ kind: "entry", collection: "news", key, expand: [], ...over });

  const requests: [string, RenderRequest][] = [
    ["a list (scheduled and expired entries hidden)", list()],
    ["a list with a filter and a sort", list({ filter: [["filter[category]", "x"]], sort: "title", limit: 5 })],
    ["a list with an expanded reference", list({ fields: ["author", "title"], expand: ["author"] })],
    ["a list asking for built-ins only (names that are not fields are ignored)", list({ fields: ["publishedAt", "slug"] })],
    ["a list asking for no field", list({ fields: [] })],
    ["an entry by slug", entry("new")],
    ["an entry with an expanded reference", entry("new", { expand: ["author"] })],
    ["a single collection without a key", entry("", { collection: "about" })],
    ["a list collection without a key (items: nothing to show)", entry("")],
  ];
  for (const [what, req] of requests) {
    it(what, async () => {
      const body = await coreLoader(pub())(req);
      expect(body).toEqual(await getJson(keyOf(req)));
    });
  }

  it("the list really hides the scheduled, expired and draft entries", async () => {
    const body = (await coreLoader(pub())(list())) as { items: { slug: string }[] };
    expect(body.items.map((e) => e.slug)).toEqual(["new", "old"]);
  });

  it("an entry that is missing, scheduled, expired or a draft is null (the page shows it as empty)", async () => {
    for (const key of ["nope", "later", "gone", "draft"]) expect(await coreLoader(pub())(entry(key))).toBeNull();
    expect(await coreLoader(pub())(entry("x", { collection: "nope" }))).toBeNull();
  });

  it("a list of a collection that does not exist throws, naming the status and the collection (the page falls back to the browser)", async () => {
    const err = await coreLoader(pub())(list({ collection: "nope" })).then(() => { throw new Error("resolved"); }, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/^HTTP 404 for nope: /);
    expect(err.cause).toBeInstanceOf(FemtoError);
    expect(err.cause).toMatchObject({ code: "not_found" });
  });

  it("a failed read throws with the status, the collection and the reason; the cause is the original error", async () => {
    const busy = { ...pub(), db: { prepare: () => { throw unavailable(true); } } } as unknown as ReturnType<typeof pub>;
    const msg = "The database is busy (Cloudflare D1 is overloaded)";
    const fromList = await coreLoader(busy)(list({ collection: "products" })).then(() => { throw new Error("resolved"); }, (e: Error) => e);
    expect(fromList.message).toBe(`HTTP 503 for products: ${msg}`);
    expect(fromList.cause).toBeInstanceOf(FemtoError);
    expect(fromList.cause).toMatchObject({ code: "unavailable" });
    const fromEntry = await coreLoader(busy)(entry("a", { collection: "products" })).then(() => { throw new Error("resolved"); }, (e: Error) => e);
    expect(fromEntry.message).toBe(`HTTP 503 for products/a: ${msg}`);
    expect(fromEntry.cause).toMatchObject({ code: "unavailable" });
    // A thrown value that is not a FemtoError is a 500 with its own text.
    const broken = { ...pub(), db: { prepare: () => { throw new Error("boom"); } } } as unknown as ReturnType<typeof pub>;
    const plain = await coreLoader(broken)(list({ collection: "products" })).then(() => { throw new Error("resolved"); }, (e: Error) => e);
    expect(plain.message).toBe("HTTP 500 for products: boom");
    expect(plain.cause).toMatchObject({ message: "boom" });
  });

  it("a draft shows only with a valid preview token for that entry", async () => {
    const draft = await createEntry(admin(), "news", { data: { title: "Secret" }, slug: "secret" });
    const { token } = await createPreviewUrl(admin(), "news", draft.id);
    const seen = (await coreLoader(pub(), token)(entry("secret"))) as { data: { title: string } };
    expect(seen.data.title).toBe("Secret");
    expect(seen).toEqual(await getJson(`/api/news/secret?preview=${token}&html=1`));
    expect(keyOf(entry("secret"))).toBe("/api/news/secret?html=1");
    expect(await coreLoader(pub())(entry("secret"))).toBeNull();
    // A valid token for another entry does not open this one; a broken token fails the render.
    const other = await createEntry(admin(), "news", { data: { title: "Other" }, slug: "other" });
    expect(await coreLoader(pub(), (await createPreviewUrl(admin(), "news", other.id)).token)(entry("secret"))).toBeNull();
    await expect(coreLoader(pub(), "broken")(entry("secret"))).rejects.toMatchObject({
      message: expect.stringMatching(/^HTTP 401 for news\/secret: /),
      cause: expect.objectContaining({ code: "unauthorized" }),
    });
    // Lists ignore the token: a preview never adds drafts to a list.
    const l = (await coreLoader(pub(), token)(list())) as { items: { slug: string }[] };
    expect(l.items.map((e) => e.slug)).toEqual(["new", "old"]);
  });
});

describe("one request per list", () => {
  it("the server renders a list from one request", async () => {
    const html = page("L", `<div data-femtocms="news" data-limit="5" data-pager="more" data-fields="title"></div>`);
    const asked: string[] = [];
    const out = await renderHtml(html, {
      pageUrl: `${ORIGIN}/`,
      load: async (req) => {
        asked.push(keyOf(req));
        const items = Array.from({ length: 2 }, (_, i) => ({
          id: `e_${String(i).padStart(12, "0")}`, slug: `s${i}`, status: "published", data: { title: `T${i}` },
        }));
        return { items, limit: 5, offset: 0, hasMore: true, nextOffset: 2 };
      },
    });
    expect(asked).toEqual(["/api/news?limit=5&sort=-publishedAt&fields=title&html=1"]);
    const { document } = parseHTML(out.html);
    expect([...document.querySelectorAll(".fcms-title")].map((e) => e.textContent)).toEqual(["T0", "T1"]);
    const el = document.querySelector("[data-femtocms]")!;
    expect(el.getAttribute("data-femtocms-offset")).toBe("2");
    expect(el.getAttribute("data-femtocms-more")).toBe("1");
  });
});

describe("data-femtocms-filter survives serialization", () => {
  it("an entry value with &amp;, &#8217; and &quot; text comes back as the same JSON after an HTML parse", async () => {
    const value = 'Food &amp; Drink, it&#8217;s, say &quot;hi&quot; "x"';
    const html = `<!DOCTYPE html><html><head><title>T</title></head><body><div data-femtocms-entry="news"><template>` +
      `<div data-femtocms="news" data-limit="1" data-pager="more" data-filter="category={category}"><template><li data-field="title"></li></template></div>` +
      `</template></div></body></html>`;
    const item = { id: "e_abc123def456", slug: "a", status: "published", publishedAt: "2026-11-26T00:00:00.000Z", data: { title: "A", category: value }, html: {} };
    const out = await renderHtml(html, {
      pageUrl: "https://lp.test/news.html?slug=a",
      load: async (req) => (req.kind === "entry" ? structuredClone(item) : { items: [structuredClone(item)], hasMore: true }),
    });
    // What a browser does with the served HTML: parse it, then read the attribute.
    const { document } = parseHTML(out.html);
    const raw = document.querySelector("[data-femtocms-filter]")!.getAttribute("data-femtocms-filter")!;
    expect(JSON.parse(raw)).toEqual([["filter[category]", value]]);
  });

  it("every nested list with load more records its filter, placeholders or not", async () => {
    const html = `<html><body><div data-femtocms-entry="news"><template><div data-femtocms="news" data-limit="1" data-pager="more" data-filter="category=x"></div></template></div></body></html>`;
    const item = { id: "e_abc123def456", slug: "a", status: "published", publishedAt: "2026-11-26T00:00:00.000Z", data: { title: "A" }, html: {} };
    const out = await renderHtml(html, {
      pageUrl: "https://lp.test/news.html?slug=a",
      load: async (req) => (req.kind === "entry" ? structuredClone(item) : { items: [structuredClone(item)], hasMore: true }),
    });
    const { document } = parseHTML(out.html);
    expect(JSON.parse(document.querySelector("[data-femtocms-filter]")!.getAttribute("data-femtocms-filter")!)).toEqual([["filter[category]", "x"]]);
  });
});
