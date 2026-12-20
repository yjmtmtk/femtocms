import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { RESERVED_COLLECTION_NAMES } from "../src/core/ids";
import * as presentModule from "../src/core/present";
import { createPreviewUrl } from "../src/core/preview";
import { app } from "../src/index";
import type { SiteRoutes } from "../src/site/routes";
import { userKey } from "./fixtures/users";

// POST /api/render: what femtocms.php on a PHP host calls. The same renderer as an attached site's pages.
const ORIGIN = "https://cms.test";
const PAGE_ORIGIN = "https://lp.test";
const admin = () => createCtx(env, ORIGIN, "admin");

const page = (body: string, head = "<title>News</title>") =>
  `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const LIST = page(`<h1>Site</h1><div data-femtocms="news" data-limit="5" data-fields="title"></div>`, "<title>Home</title>");
const ARTICLE = page(`<div data-femtocms-entry="news" data-document-title data-empty="Not found"></div>`);
const PLAIN = page("<p>no embeds here</p>");
const ROUTES: SiteRoutes = [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }];

async function call(body: unknown, key?: string | null) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${ORIGIN}/api/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** The same page served by an attached site (deploy --site), for comparison. */
async function served(path: string, files: Record<string, string>) {
  const assets = {
    async fetch(input: RequestInfo | URL) {
      const p = new URL(input instanceof Request ? input.url : String(input)).pathname.slice(1);
      const name = [p || "index.html", `${p}.html`].find((n) => n in files);
      return name ? new Response(files[name], { headers: { "Content-Type": "text/html; charset=utf-8" } }) : new Response("", { status: 404 });
    },
  } as unknown as Fetcher;
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${PAGE_ORIGIN}${path}`), { ...env, ASSETS: assets, SITE_ROUTES: ROUTES }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let reader: string;
beforeEach(async () => {
  await createCollection(admin(), {
    name: "news",
    href: `${PAGE_ORIGIN}/news/{slug}`,
    fields: [{ name: "title", type: "text", required: true }, { name: "description", type: "text" }],
  });
  reader = await userKey("reader", "site-render");
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/render", () => {
  it("needs a key; a reader key is enough", async () => {
    expect((await call({ html: LIST, url: `${PAGE_ORIGIN}/` })).status).toBe(401);
    const res = await call({ html: LIST, url: `${PAGE_ORIGIN}/` }, reader);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("1");
  });

  it("checks the body: html is a string of at most 1 MB, url an absolute http(s) URL", async () => {
    for (const body of [
      {}, { html: 1, url: `${PAGE_ORIGIN}/` }, { html: LIST }, { html: LIST, url: "/news" }, { html: LIST, url: "ftp://x/" },
      { html: LIST, url: `${PAGE_ORIGIN}/`, route: "x" }, { html: LIST, url: `${PAGE_ORIGIN}/`, route: { key: "" } },
      { html: LIST, url: `${PAGE_ORIGIN}/`, preview: 3 },
    ]) {
      const res = await call(body, reader);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
    }
    const big = await call({ html: LIST + " ".repeat(1024 * 1024), url: `${PAGE_ORIGIN}/` }, reader);
    expect(big.status).toBe(413);
    expect((await call("not json", reader)).status).toBe(400);
  });

  it("refuses a property it does not take, at the top and inside route (422 naming it); every key femtocms.php ever sent passes", async () => {
    const issuesOf = async (body: unknown) => {
      const res = await call(body, reader);
      expect(res.status, JSON.stringify(body)).toBe(422);
      const { error } = (await res.json()) as { error: { code: string; issues: { path: string; message: string }[] } };
      expect(error.code).toBe("validation_failed");
      return error.issues.map((i) => [i.path, i.message]);
    };
    expect(await issuesOf({ html: LIST, url: `${PAGE_ORIGIN}/`, preveiw: "t" })).toEqual([["preveiw", "unknown property"]]);
    expect(await issuesOf({ html: LIST, url: `${PAGE_ORIGIN}/news/a`, route: { key: "a", slug: "a" } })).toEqual([["route.slug", "unknown property"]]);
    // The shapes every released femtocms.php sends: html and url, route as {key} or {collection, key}, preview.
    for (const extra of [{}, { route: { key: "a" } }, { route: { collection: "news", key: "a" } }, { preview: "x" }]) {
      expect((await call({ html: PLAIN, url: `${PAGE_ORIGIN}/news/a`, ...extra }, reader)).status, JSON.stringify(extra)).not.toBe(422);
    }
  });

  it("a page without embeds comes back as it is, not rendered", async () => {
    const res = await call({ html: PLAIN, url: `${PAGE_ORIGIN}/plain.html` }, reader);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PLAIN);
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("0");
  });

  it("renders exactly what an attached site serves: a list page and a path-style article", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello", description: "Hi" }, slug: "hello", status: "published" });
    const list = await call({ html: LIST, url: `${PAGE_ORIGIN}/` }, reader);
    expect(await list.text()).toBe(await (await served("/", { "index.html": LIST })).text());
    const article = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news/hello`, route: { key: "hello" } }, reader);
    const html = await article.text();
    expect(html).toBe(await (await served("/news/hello", { "news.html": ARTICLE })).text());
    expect(html).toContain(`<link rel="canonical" href="${PAGE_ORIGIN}/news/hello">`);
    expect(html).toContain("<title>Hello | News</title>");
  });

  it("a data-href that is one placeholder links to the value itself (the path femtocms.php renders through)", async () => {
    await createEntry(admin(), "news", { data: { title: "Out", description: "https://example.com/a?b=1" }, slug: "out", status: "published" });
    await createEntry(admin(), "news", { data: { title: "Bad", description: "javascript:alert(1)" }, slug: "bad", status: "published" });
    const html = page(`<div data-femtocms="news" data-sort="title"><template><a class="t" data-href="{description}"></a></template></div>`);
    const out = await (await call({ html, url: `${PAGE_ORIGIN}/` }, reader)).text();
    // Sorted by title: "Bad" (javascript:, no href) then "Out".
    const hrefs = [...out.matchAll(/<a [^>]*class="t"[^>]*>/g)].map((m) => /href="([^"]*)"/.exec(m[0].replace(/data-href="[^"]*"/, ""))?.[1] ?? null);
    expect(hrefs).toEqual([null, "https://example.com/a?b=1"]);
  });

  it("a whole-value data-href cannot become javascript: through Unicode spaces or character references; the page outside embeds is untouched", async () => {
    await createEntry(admin(), "news", { data: { title: "A", description: "\u00a0javascript:alert(1)" }, status: "published" });
    await createEntry(admin(), "news", { data: { title: "B", description: "&#106;avascript:alert(1)" }, status: "published" });
    const html = page(`<a class="own" href="?a=1&amp;b=2">own</a><div data-femtocms="news" data-sort="title"><template><a class="t" data-href="{description}"></a></template></div>`);
    const out = await (await call({ html, url: `${PAGE_ORIGIN}/` }, reader)).text();
    expect(out).not.toMatch(/href="\s*javascript/i);
    expect(out).toContain(`href="&amp;#106;avascript:alert(1)"`);
    expect(out).toContain(`<a class="own" href="?a=1&b=2">own</a>`); // as linkedom always wrote the page's own markup
  });

  it("a tag page lists the posts that hold the tag: a multiple reference filtered with contains (embed and femtocms.php)", async () => {
    await createCollection(admin(), { name: "tag", fields: [{ name: "title", type: "text" }] });
    await createCollection(admin(), { name: "post", fields: [
      { name: "title", type: "text" }, { name: "tags", type: "reference", collection: "tag", multiple: true }] });
    const red = await createEntry(admin(), "tag", { data: { title: "Red" }, slug: "red", status: "published" });
    await createEntry(admin(), "post", { data: { title: "Tagged", tags: [red.id] }, status: "published" });
    await createEntry(admin(), "post", { data: { title: "Plain", tags: [] }, status: "published" });
    const html = page(`<div data-femtocms-entry="tag"><template><h1 data-field="title"></h1>` +
      `<div data-femtocms="post" data-filter="tags[contains]={id}"><template><p class="p" data-field="title"></p></template></div></template></div>`);
    const out = await (await call({ html, url: `${PAGE_ORIGIN}/tag.html?slug=red` }, reader)).text();
    expect([...out.matchAll(/<p class="p"[^>]*>([^<]*)<\/p>/g)].map((m) => m[1])).toEqual(["Tagged"]);
  });

  it("an upcoming-events list filters its date with now (embed and femtocms.php)", async () => {
    await createCollection(admin(), { name: "event", fields: [{ name: "title", type: "text" }, { name: "date", type: "datetime" }] });
    await createEntry(admin(), "event", { data: { title: "Past", date: "2020-01-01T00:00:00Z" }, status: "published" });
    await createEntry(admin(), "event", { data: { title: "Future", date: "2099-01-01T00:00:00Z" }, status: "published" });
    const html = page(`<div data-femtocms="event" data-sort="date" data-filter="date[gte]=now"><template><p class="p" data-field="title"></p></template></div>`);
    const out = await (await call({ html, url: `${PAGE_ORIGIN}/events.html` }, reader)).text();
    expect([...out.matchAll(/<p class="p"[^>]*>([^<]*)<\/p>/g)].map((m) => m[1])).toEqual(["Future"]);
  });

  it("route.collection names the collection; without it the collection's href decides", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const res = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/posts/hello`, route: { collection: "news", key: "hello" } }, reader);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Hello | News</title>");
  });

  it("an article page with ?slug= in its url renders that article, canonical to the path-style URL", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const html = await (await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news.html?slug=hello` }, reader)).text();
    expect(html).toContain("<title>Hello | News</title>");
    expect(html).toContain(`<link rel="canonical" href="${PAGE_ORIGIN}/news/hello">`);
  });

  it("the canonical comes from the collection's href, whatever host the page is on; a former slug's 301 stays on that host", async () => {
    const { updateEntry } = await import("../src/core/entries");
    const e = await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "old", status: "published" });
    await updateEntry(admin(), "news", e.id, { slug: "hello" });
    const staging = "https://staging.lp.test";
    const html = await (await call({ html: ARTICLE, url: `${staging}/news/hello`, route: { key: "hello" } }, reader)).text();
    expect(html).toContain(`<link rel="canonical" href="${PAGE_ORIGIN}/news/hello">`);
    const moved = await call({ html: ARTICLE, url: `${staging}/news/old`, route: { key: "old" } }, reader);
    expect(moved.status).toBe(301);
    expect(moved.headers.get("Location")).toBe(`${staging}/news/hello`);
  });

  it("a missing article is 404 with the page in its empty state", async () => {
    const res = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news/nope`, route: { key: "nope" } }, reader);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("1");
    expect(await res.text()).toContain("Not found");
  });

  it("a draft is not shown to a reader key (or even an admin key) without a preview token; with one it is", async () => {
    const draft = await createEntry(admin(), "news", { data: { title: "Secret" }, slug: "secret" });
    const body = { html: ARTICLE, url: `${PAGE_ORIGIN}/news/secret`, route: { key: "secret" } };
    for (const key of [reader, await userKey("admin", "boss")]) {
      const res = await call(body, key);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("Secret");
    }
    const { token } = await createPreviewUrl(admin(), "news", draft.id);
    const res = await call({ ...body, preview: token }, reader);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Secret | News</title>");
  });

  it("a render error answers the original page, not rendered, with 200: never a 5xx", async () => {
    vi.spyOn(presentModule, "readCollectionEntries").mockRejectedValue(new Error("boom"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call({ html: LIST, url: `${PAGE_ORIGIN}/` }, reader);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("0");
    expect(await res.text()).toBe(LIST);
    expect(spy).toHaveBeenCalled();
  });

  it("render is a reserved collection name", () => {
    expect(RESERVED_COLLECTION_NAMES).toContain("render");
  });
});

describe("POST /api/render: former slugs", () => {
  it("a former slug answers 301 with the current URL as Location and no body", async () => {
    const { updateEntry } = await import("../src/core/entries");
    const e = await createEntry(admin(), "news", { data: { title: "Moved" }, slug: "old", status: "published" });
    await updateEntry(admin(), "news", e.id, { slug: "fresh" });
    const res = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news/old`, route: { key: "old" } }, reader);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${PAGE_ORIGIN}/news/fresh`);
    expect(res.headers.get("X-Femtocms-Redirect")).toBe("1"); // femtocms.php passes on only a redirect the render sent
    expect(await res.text()).toBe("");
    // femtocms.php sends the preview token in the body, not in the URL: a preview renders, it never redirects.
    const { token } = await createPreviewUrl(admin(), "news", e.id);
    const preview = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news/old`, route: { key: "old" }, preview: token }, reader);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain(">Moved<");
    const q = await call({ html: ARTICLE, url: `${PAGE_ORIGIN}/news.html?slug=old` }, reader);
    expect(q.status).toBe(301);
    expect(q.headers.get("Location")).toBe(`${PAGE_ORIGIN}/news/fresh`);
  });
});
