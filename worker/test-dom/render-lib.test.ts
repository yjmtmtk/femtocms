// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { renderHtml, renderResponse, restLoader } from "../src/render/lib";
import type * as Published from "../src/render/lib.types";
import { normalizeMarkup, renderFixtures } from "../test/fixtures/render";

// Compile time: the published declarations (dist/render/index.d.ts) and the implementation agree both ways.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const typesMatch: [
  Same<typeof renderHtml, typeof Published.renderHtml>,
  Same<typeof renderResponse, typeof Published.renderResponse>,
  Same<typeof restLoader, typeof Published.restLoader>,
] = [true, true, true];
void typesMatch;

const BASE = "https://cms.test";

/** A femtocms REST API that answers from a fixture's data (keyed by API path + query); unknown paths are 404. */
function apiFetch(data: Record<string, unknown>) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const key = url.pathname + url.search;
    if (!(key in data) || data[key] === null) return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    return Response.json(data[key]);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const page = (title: string, body: string, htmlAttributes: Record<string, string> = {}) =>
  `<!DOCTYPE html><html${Object.entries(htmlAttributes).map(([k, v]) => ` ${k}="${v}"`).join("")}><head><title>${title}</title></head><body>${body}</body></html>`;
const bodyOf = (html: string) => /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? "";

describe("femtocms/render: the shared fixtures over the REST API", () => {
  for (const [file, fx] of renderFixtures) {
    it(`${file}: ${fx.name}`, async () => {
      const api = apiFetch(fx.data);
      const out = await renderHtml(page(fx.title ?? "", fx.html, fx.htmlAttributes), { base: BASE, url: fx.env.pageUrl, route: fx.env.route, timeZone: fx.env.timeZone, fetch: api.fn });
      expect(normalizeMarkup(bodyOf(out.html))).toBe(normalizeMarkup(fx.expected));
      expect(api.calls.every((u) => u.startsWith(`${BASE}/api/`))).toBe(true);
    });
  }
});

describe("restLoader", () => {
  it("asks GET <base>/api/... like embed.js; a missing entry is null; a failing list throws", async () => {
    const api = apiFetch({ "/api/news?limit=5&sort=-publishedAt&fields=title&html=1": { items: [], total: 0 } });
    const load = restLoader("https://cms.test/", { fetch: api.fn });
    expect(await load({ kind: "list", collection: "news", limit: 5, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false })).toEqual({ items: [], total: 0 });
    expect(api.calls[0]).toBe("https://cms.test/api/news?limit=5&sort=-publishedAt&fields=title&html=1");
    expect(await load({ kind: "entry", collection: "news", key: "nope", expand: [] })).toBeNull();
    await expect(load({ kind: "list", collection: "nope", limit: 5, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false })).rejects.toThrow(/404/);
  });

  it("a preview token goes first on keyed entries only", async () => {
    const api = apiFetch({});
    const load = restLoader(BASE, { fetch: api.fn, preview: "tok" });
    await load({ kind: "entry", collection: "news", key: "a", expand: ["author"] });
    await load({ kind: "list", collection: "news", limit: 1, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false }).catch(() => {});
    expect(api.calls).toEqual([`${BASE}/api/news/a?preview=tok&expand=author&html=1`, `${BASE}/api/news?limit=1&sort=-publishedAt&fields=title&html=1`]);
  });

  it("restLoader sends fields and html=1", async () => {
    const api = apiFetch({});
    const load = restLoader(BASE, { fetch: api.fn });
    await load({ kind: "list", collection: "news", limit: 2, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false }).catch(() => {});
    expect(api.calls).toEqual([`${BASE}/api/news?limit=2&sort=-publishedAt&fields=title&html=1`]);
  });
});

describe("renderResponse", () => {
  const data = { "/api/news/a?html=1": { id: "e_1", slug: "a", status: "published", data: { title: "Hello" }, html: {} } };
  const article = page("News", `<div data-femtocms-entry="news" data-document-title data-empty="Gone"></div>`);
  const html = (body: string, init: ResponseInit = {}) =>
    new Response(body, { ...init, headers: { "content-type": "text/html; charset=utf-8", "content-length": String(body.length), etag: '"x"', "x-own": "1", ...(init.headers as object) } });

  it("renders an HTML response with embeds, keeps its status and other headers, and drops the length and ETag", async () => {
    const res = await renderResponse(html(article), { base: BASE, url: "https://lp.test/news?slug=a", fetch: apiFetch(data).fn });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-own")).toBe("1");
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
    const text = await res.text();
    expect(text).toContain("<title>Hello | News</title>");
    expect(text).toContain("data-femtocms-rendered");
    expect(text).toContain('<link rel="canonical" href="https://lp.test/news?slug=a">');
  });

  it("a missing article is a 404 in its empty state", async () => {
    const res = await renderResponse(html(article), { base: BASE, url: "https://lp.test/news?slug=b", fetch: apiFetch(data).fn });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("Gone");
  });

  it("non-HTML, HTML without embeds, and a failed render come back as they were", async () => {
    const css = new Response("a{}", { headers: { "content-type": "text/css" } });
    expect(await renderResponse(css, { base: BASE, url: "https://lp.test/a.css" })).toBe(css);
    const plain = html("<p>plain</p>");
    expect(await (await renderResponse(plain, { base: BASE, url: "https://lp.test/" })).text()).toBe("<p>plain</p>");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = page("x", `<div data-femtocms="nope"></div>`);
    const res = await renderResponse(html(broken), { base: BASE, url: "https://lp.test/", fetch: apiFetch({}).fn });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(broken);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("with ?preview= the draft is rendered and the response is private and noindex", async () => {
    const api = apiFetch({ "/api/news/a?preview=tok&html=1": { id: "e_1", slug: "a", status: "draft", data: { title: "Draft" }, html: {} } });
    const res = await renderResponse(html(article), { base: BASE, url: "https://lp.test/news?slug=a&preview=tok", fetch: api.fn });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(await res.text()).toContain(">Draft<");
  });
});

describe("former slugs", () => {
  const ARTICLE = page("News", `<div data-femtocms-entry="news"></div>`);
  const moved = { id: "e_1", slug: "fresh", status: "published", data: { title: "Moved" }, publishedAt: "2026-01-01T00:00:00.000Z" };
  const api = () => apiFetch({ "/api/news/old?html=1": moved, "/api/news/fresh?html=1": moved });

  it("renderHtml gives redirect for ?slug= and for a route whose last segment is the key; none for the current slug", async () => {
    const q = await renderHtml(ARTICLE, { base: BASE, url: "https://lp.test/news.html?slug=old&utm=1", fetch: api().fn });
    expect(q.redirect).toBe("https://lp.test/news.html?slug=fresh&utm=1");
    const r = await renderHtml(ARTICLE, { base: BASE, url: "https://lp.test/news/old", route: { collection: "news", key: "old" }, fetch: api().fn });
    expect(r.redirect).toBe("https://lp.test/news/fresh");
    expect(r.html).toContain('href="https://lp.test/news/fresh"'); // the canonical names the current URL too
    const odd = await renderHtml(ARTICLE, { base: BASE, url: "https://lp.test/p", route: { collection: "news", key: "old" }, fetch: api().fn });
    expect(odd.redirect).toBeNull();
    const same = await renderHtml(ARTICLE, { base: BASE, url: "https://lp.test/news.html?slug=fresh", fetch: api().fn });
    expect(same.redirect).toBeNull();
  });

  it("a cleared slug: ?slug= redirects to the id (the default canonical names the id, not the former slug)", async () => {
    const cleared = { ...moved, slug: null };
    const out = await renderHtml(ARTICLE, { base: BASE, url: "https://lp.test/news.html?slug=old", fetch: apiFetch({ "/api/news/old?html=1": cleared }).fn });
    expect(out.redirect).toBe("https://lp.test/news.html?slug=e_1");
  });

  it("renderResponse answers 301 with Location", async () => {
    const res = await renderResponse(new Response(ARTICLE, { headers: { "Content-Type": "text/html" } }), {
      base: BASE, url: "https://lp.test/news.html?slug=old", fetch: api().fn,
    });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("https://lp.test/news.html?slug=fresh");
    // Not kept forever: another entry may take the old slug, and then it wins.
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
  });
});
