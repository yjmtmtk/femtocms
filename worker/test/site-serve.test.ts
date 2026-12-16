import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, updateEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { createPreviewUrl } from "../src/core/preview";
import { app } from "../src/index";
import { weakEtag } from "../src/http/cache";
import { describeEntry, imageOf } from "../src/render/head";
import type { SiteRoutes } from "../src/site/routes";
import { fixtures } from "./fixtures/images";

const ORIGIN = "https://lp.test";
const admin = () => createCtx(env, ORIGIN, "admin");

type Files = Record<string, string>;

const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8" };

/**
 * An in-memory stand-in for the Workers static assets binding: clean URLs as with html_handling "auto-trailing-slash"
 * ("/" → index.html, "/news" → news.html, "/a/" → a/index.html) and the site's 404.html for anything else. Like the
 * real binding it answers 304 to an If-None-Match that names a file's ETag.
 */
function assets(files: Files): Fetcher {
  const respond = (name: string, status = 200) => {
    const ext = name.slice(name.lastIndexOf(".") + 1);
    return new Response(files[name], { status, headers: { "Content-Type": TYPES[ext] ?? "application/octet-stream", ETag: `"asset-${name}"`, "X-Asset": name } });
  };
  return {
    async fetch(input: RequestInfo | URL) {
      const inm = input instanceof Request ? input.headers.get("If-None-Match") : null;
      const path = decodeURIComponent(new URL(input instanceof Request ? input.url : String(input)).pathname);
      const candidates = path.endsWith("/") ? [`${path.slice(1)}index.html`] : [path.slice(1), `${path.slice(1)}.html`];
      const hit = candidates.find((c) => c in files);
      if (hit && inm === `"asset-${hit}"`) return new Response(null, { status: 304, headers: { ETag: inm } });
      if (hit) return respond(hit);
      return "404.html" in files ? respond("404.html", 404) : new Response("", { status: 404 });
    },
    connect() {
      throw new Error("not used");
    },
  } as unknown as Fetcher;
}

async function site(path: string, files: Files, opts: { init?: RequestInit; routes?: SiteRoutes } = {}) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, opts.init), { ...env, ASSETS: assets(files), SITE_ROUTES: opts.routes ?? [] }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const page = (body: string, head = "<title>News</title>") =>
  `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

/** The attributes of every tag with this name, in any order. */
function tags(html: string, name: string): Record<string, string>[] {
  return [...html.matchAll(new RegExp(`<${name}\\b((?:[^>"]|"[^"]*")*)>`, "g"))].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
}
const metas = (html: string, attr: "name" | "property", key: string) => tags(html, "meta").filter((t) => t[attr] === key).map((t) => t.content);
const canonicals = (html: string) => tags(html, "link").filter((t) => t.rel === "canonical").map((t) => t.href);

const LIST = page(`<h1>Site</h1><div data-femtocms="news" data-limit="5" data-fields="title"></div>`, "<title>Home</title>");
const ARTICLE = page(`<div data-femtocms-entry="news" data-document-title data-empty="Not found"></div>`);
const PLAIN = page("<p>no embeds here</p>");

beforeEach(async () => {
  await createCollection(admin(), {
    name: "news",
    fields: [
      { name: "title", type: "text", required: true },
      { name: "description", type: "text" },
      { name: "cover", type: "image" },
      { name: "body", type: "markdown" },
    ],
  });
});

describe("serving an attached site", () => {
  it("GET / is the site's index, rendered; GET /api still answers JSON and says a site is served", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const res = await site("/", { "index.html": LIST });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<h1>Site</h1>");
    expect(html).toContain("data-femtocms-rendered");
    expect(html).toMatch(/<span[^>]*class="fcms-title"[^>]*>Hello<\/span>/);
    const info = await site("/api", { "index.html": LIST });
    expect(((await info.json()) as { siteServing: boolean }).siteServing).toBe(true);
    const list = await site("/api/news", { "index.html": LIST });
    expect(((await list.json()) as { items: unknown[] }).items.length).toBe(1);
  });

  it("a public render is cacheable for 60 s with an ETag, and a matching If-None-Match gives 304", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const files = { "list.html": LIST };
    const res = await site("/list", files);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^W\/"/);
    expect(res.headers.get("X-Asset")).toBe("list.html"); // the asset's own headers are kept
    const again = await site("/list", files, { init: { headers: { "If-None-Match": etag } } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
  });

  it("an HTML page without embeds and a CSS file pass through byte for byte, with the asset's headers", async () => {
    const files = { "plain.html": PLAIN, "site.css": "h1 { color: red }" };
    const html = await site("/plain", files);
    expect(await html.text()).toBe(PLAIN);
    expect(html.headers.get("ETag")).toBe(`"asset-plain.html"`);
    expect(html.headers.get("Cache-Control")).toBeNull();
    const css = await site("/site.css", files);
    expect(await css.text()).toBe("h1 { color: red }");
    expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
  });

  it("an unknown site path is the site's 404 page", async () => {
    const res = await site("/nope", { "index.html": LIST, "404.html": page("<p>Lost</p>") });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("<p>Lost</p>");
  });

  it("HEAD gets the same status and headers without a body", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const res = await site("/list", { "list.html": LIST }, { init: { method: "HEAD" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("ETag")).toMatch(/^W\/"/);
    expect(await res.text()).toBe("");
  });

  it("a cached render keeps its ETag, and a matching If-None-Match gets 304 from the cache too", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const files = { "etag.html": LIST };
    const first = await site("/etag", files);
    const etag = first.headers.get("ETag")!;
    expect(etag).toBe(await weakEtag(await first.text()));
    const hit = await site("/etag", files);
    expect(hit.headers.get("ETag")).toBe(etag);
    const revalidated = await site("/etag", files, { init: { headers: { "If-None-Match": etag } } });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("ETag")).toBe(etag);
    expect(revalidated.headers.get("Cache-Control")).toBe("public, max-age=60");
  });

  it("the asset's own ETag never skips rendering: a page with embeds is rendered even when the caller names it", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const res = await site("/fresh", { "fresh.html": LIST }, { init: { headers: { "If-None-Match": `"asset-fresh.html"` } } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(">Hello<");
  });

  it("a page without embeds still answers 304 to its own ETag", async () => {
    const res = await site("/plain", { "plain.html": PLAIN }, { init: { headers: { "If-None-Match": `"asset-plain.html"` } } });
    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe(`"asset-plain.html"`);
  });

  it("the second request comes from the cache: an edit shows only after the cache entry expires", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "Before" }, slug: "c", status: "published" });
    const files = { "cached.html": LIST };
    expect(await (await site("/cached", files)).text()).toContain(">Before<");
    await updateEntry(admin(), "news", e.id, { data: { title: "After" } });
    expect(await (await site("/cached", files)).text()).toContain(">Before<");
    // The cache key is the whole URL: another query string is rendered afresh.
    expect(await (await site("/cached?x=1", files)).text()).toContain(">After<");
  });

  it("?preview=<token> renders the draft, never cached and never indexed", async () => {
    const draft = await createEntry(admin(), "news", { data: { title: "Secret" }, slug: "secret" });
    const { token } = await createPreviewUrl(admin(), "news", draft.id);
    const files = { "news.html": ARTICLE };
    const res = await site(`/news?slug=secret&preview=${token}`, files);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("ETag")).toBeNull();
    expect(await res.text()).toContain(">Secret<");
    // Without the token the draft does not exist, and the preview render was not cached under the public URL.
    const pub = await site("/news?slug=secret", files);
    expect(pub.status).toBe(404);
    expect(await pub.text()).not.toContain("Secret");
  });

  it("a render error serves the page as it is (status 200), so embed.js renders it in the browser", async () => {
    const broken = page(`<div data-femtocms="nope">Loading…</div>`);
    const res = await site("/broken", { "broken.html": broken });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(broken);
    expect(res.headers.get("Cache-Control")).toBeNull();
    // Not the asset's ETag: a client holding it would get the asset's 304 later and never see the rendered page.
    expect(res.headers.get("ETag")).toBeNull();
    // A broken preview token also falls back instead of failing.
    const draft = await site("/news?slug=a&preview=broken", { "news.html": ARTICLE });
    expect(draft.status).toBe(200);
    expect(await draft.text()).toBe(ARTICLE);
    expect(draft.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("an article that is missing gives 404 with the page in its empty state, and no article head tags", async () => {
    const res = await site("/news?slug=nope", { "news.html": ARTICLE });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain(`<p class="fcms-empty">Not found</p>`);
    expect(html).not.toContain("og:title");
    expect(html).toContain("<title>News</title>");
  });
});

describe("head tags on article pages", () => {
  it("title, canonical, og:* and description from the entry (a description field wins)", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", alt: "A" });
    await createEntry(admin(), "news", {
      data: { title: "Spring <sale>", description: "Big \"discounts\" all week", cover: m.id, body: "# Hi\n\nBody text." },
      slug: "spring", status: "published",
    });
    const res = await site("/news?slug=spring&utm_source=x", { "news.html": ARTICLE });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Spring &lt;sale&gt; | News</title>");
    expect(canonicals(html)).toEqual([`${ORIGIN}/news?slug=spring`]);
    expect(metas(html, "property", "og:title")).toEqual(["Spring <sale>"]); // valid in a quoted attribute
    expect(metas(html, "property", "og:type")).toEqual(["article"]);
    expect(metas(html, "property", "og:url")).toEqual([`${ORIGIN}/news?slug=spring`]);
    expect(metas(html, "property", "og:image")).toEqual([`${ORIGIN}/media/${m.id}/a.png?v=1`]);
    expect(metas(html, "property", "og:description")).toEqual(["Big &quot;discounts&quot; all week"]);
    expect(metas(html, "name", "description")).toEqual(["Big &quot;discounts&quot; all week"]);
    // The served markup reads in the usual attribute order.
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/news?slug=spring">`);
    expect(html).toContain(`<meta property="og:type" content="article">`);
  });

  it("og:image is the first image: a file that is not an image is skipped", () => {
    const file = { url: "https://cms.test/media/m_1/a.pdf?v=1", mimeType: "application/pdf" };
    const image = { url: "https://cms.test/media/m_2/a.png?v=1", mimeType: "image/png" };
    expect(imageOf({ data: { menu: file, cover: image } })).toBe(image.url);
    expect(imageOf({ data: { menu: file } })).toBe("");
    expect(imageOf({ data: { cover: { url: image.url } } })).toBe(image.url);
  });

  it("without a description field: a plain-text excerpt of the first Markdown field, about 120 characters", async () => {
    const long = "Lorem **ipsum** dolor sit amet, [consectetur](https://x.test) adipiscing elit. ".repeat(5);
    await createEntry(admin(), "news", { data: { title: "Long", body: long }, slug: "long", status: "published" });
    const html = await (await site("/news?slug=long", { "news.html": ARTICLE })).text();
    const [desc] = metas(html, "name", "description");
    expect(desc.startsWith("Lorem ipsum dolor sit amet, consectetur adipiscing elit.")).toBe(true);
    expect(desc).not.toContain("<");
    expect(desc).not.toContain("**");
    expect(desc.length).toBeLessThanOrEqual(121);
    expect(desc.endsWith("…")).toBe(true);
    expect(html).not.toContain("og:image");
  });

  it("describeEntry reads a <br> as a space", () => {
    const { document } = parseHTML("<!DOCTYPE html><html><head></head><body></body></html>");
    expect(describeEntry(document, { html: { body: "<p>line one<br>line two</p>\n" } })).toBe("line one line two");
    expect(describeEntry(document, { html: { body: "<p>line one<br/>line two</p>\n" } })).toBe("line one line two");
  });

  it("a body with a single newline gives a description with a space at the break", async () => {
    await createEntry(admin(), "news", { data: { title: "Break", body: "line one\nline two" }, slug: "break", status: "published" });
    const html = await (await site("/news?slug=break", { "news.html": ARTICLE })).text();
    expect(metas(html, "name", "description")).toEqual(["line one line two"]);
  });

  it("tags the page already has are kept and not duplicated", async () => {
    await createEntry(admin(), "news", { data: { title: "T", description: "D" }, slug: "t", status: "published" });
    const own = page(`<div data-femtocms-entry="news"></div>`,
      `<title>Mine</title><link rel="canonical" href="https://elsewhere.test/x"><meta property="og:title" content="Own"><meta name="description" content="Own desc">`);
    const html = await (await site("/news?slug=t", { "news.html": own })).text();
    expect(canonicals(html)).toEqual(["https://elsewhere.test/x"]);
    expect(metas(html, "property", "og:title")).toEqual(["Own"]);
    expect(metas(html, "name", "description")).toEqual(["Own desc"]);
    expect(metas(html, "property", "og:description")).toEqual(["D"]);
    expect(html).toContain("<title>Mine</title>"); // no data-document-title: the page title stays
  });

  it("a list page gets no article head tags", async () => {
    await createEntry(admin(), "news", { data: { title: "Hello" }, slug: "hello", status: "published" });
    const html = await (await site("/list", { "list.html": LIST })).text();
    expect(html).not.toContain("og:");
    expect(html).not.toContain("canonical");
  });
});

describe("path-style article pages (the route table)", () => {
  const routes: SiteRoutes = [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }];
  const files = { "news.html": ARTICLE, "news/about.html": page("<p>About the news</p>"), "404.html": page("<p>Lost</p>") };

  it("/news/<slug> renders news.html with that slug, canonical to itself", async () => {
    await createEntry(admin(), "news", { data: { title: "Spring sale" }, slug: "spring-sale", status: "published" });
    const res = await site("/news/spring-sale", files, { routes });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    const html = await res.text();
    expect(html).toContain(">Spring sale<");
    expect(html).toContain("<title>Spring sale | News</title>");
    expect(canonicals(html)).toEqual([`${ORIGIN}/news/spring-sale`]);
  });

  it("an entry without a slug is reached by its id ({slug} falls back to the id), canonical by id", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "No slug" }, status: "published" });
    const html = await (await site(`/news/${e.id}`, files, { routes })).text();
    expect(html).toContain(">No slug<");
    expect(canonicals(html)).toEqual([`${ORIGIN}/news/${e.id}`]);
  });

  it("a non-ASCII route (stored percent-encoded) matches, and the canonical keeps it encoded", async () => {
    await createEntry(admin(), "news", { data: { title: "Spring sale" }, slug: "spring-sale", status: "published" });
    const jp: SiteRoutes = [{ pattern: "/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B/{slug}", collection: "news", param: "slug", page: "news.html" }];
    const res = await site("/お知らせ/spring-sale", files, { routes: jp });
    expect(res.status).toBe(200);
    expect(canonicals(await res.text())).toEqual([`${ORIGIN}/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B/spring-sale`]);
  });

  it("a real file wins: /news/about serves news/about.html", async () => {
    await createEntry(admin(), "news", { data: { title: "About" }, slug: "about", status: "published" });
    const res = await site("/news/about", files, { routes });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<p>About the news</p>");
  });

  it("an unknown slug gives 404 with the article page in its empty state", async () => {
    const res = await site("/news/nope", files, { routes });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain(`<p class="fcms-empty">Not found</p>`);
    expect(html).not.toContain("Lost");
  });

  it("the query-style URL renders the same page, canonical to the path-style URL", async () => {
    await createEntry(admin(), "news", { data: { title: "Spring sale" }, slug: "spring-sale", status: "published" });
    const html = await (await site("/news?slug=spring-sale", files, { routes })).text();
    expect(html).toContain(">Spring sale<");
    expect(canonicals(html)).toEqual([`${ORIGIN}/news/spring-sale`]);
  });

  it("canonical and og:url come from the href's origin, whatever host was asked (workers.dev, the custom domain)", async () => {
    // Its own slugs: the 60 s cache keeps other tests' renders of the same URL.
    await createEntry(admin(), "news", { data: { title: "Summer" }, slug: "summer", status: "published" });
    await createEntry(admin(), "news", { data: { title: "Later" }, slug: "later", status: "published" });
    await updateCollection(admin(), "news", { href: "https://www.cafe.test/news/{slug}" });
    for (const path of ["/news/summer", "/news?slug=summer"]) {
      const html = await (await site(path, files, { routes })).text();
      expect(canonicals(html), path).toEqual(["https://www.cafe.test/news/summer"]);
      expect(metas(html, "property", "og:url"), path).toEqual(["https://www.cafe.test/news/summer"]);
    }
    // The href is read when the page renders: a new host shows without a deploy (the route table is unchanged).
    await updateCollection(admin(), "news", { href: "https://cafe.example/news/{slug}" });
    expect(canonicals(await (await site("/news/later", files, { routes })).text())).toEqual(["https://cafe.example/news/later"]);
  });

  it("the article page at its own path with no key is a 404 in its empty state, not a 200 duplicate", async () => {
    await createEntry(admin(), "news", { data: { title: "Autumn" }, slug: "autumn", status: "published" });
    const inFolder: SiteRoutes = [{ ...routes[0], page: "_article/news.html" }];
    const tpl = { "_article/news.html": ARTICLE, "404.html": page("<p>Lost</p>") };
    for (const path of ["/_article/news", "/_article/news?slug=", "/_article/news?utm_source=x"]) {
      const res = await site(path, tpl, { routes: inFolder });
      expect(res.status, path).toBe(404);
      const html = await res.text();
      expect(html, path).toContain(`<p class="fcms-empty">Not found</p>`);
      expect(html, path).not.toContain("canonical");
    }
    // With a key it is the article, as before: ?slug= on the page and the path-style URL.
    expect((await site("/_article/news?slug=autumn", tpl, { routes: inFolder })).status).toBe(200);
    expect((await site("/news/autumn", tpl, { routes: inFolder })).status).toBe(200);
  });

  it("the home page as an article page is never a 404 at /, even when the article embed is all it renders", async () => {
    const home: SiteRoutes = [{ ...routes[0], page: "index.html" }];
    // A query of its own: the 60 s cache keeps other tests' renders of /.
    const res = await site("/?utm_source=home-template", { "index.html": ARTICLE }, { routes: home });
    expect(res.status).toBe(200);
  });

  it("an article page that also shows a list of its own keeps its 200 without a key (a list and article on one page)", async () => {
    const both = page(`<div data-femtocms="news" data-limit="5" data-href="/news/{slug}"></div><div data-femtocms-entry="news" data-empty=""></div>`);
    await createEntry(admin(), "news", { data: { title: "Winter" }, slug: "winter", status: "published" });
    const res = await site("/news", { "news.html": both }, { routes });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(">Winter<");
  });

  it("a page that is no route's target keeps its 200 without a key (embed.js behavior, single collections)", async () => {
    const res = await site("/article", { "article.html": ARTICLE }); // another URL: the cache keeps /news from the test above
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`<p class="fcms-empty">Not found</p>`);
  });

  it("a path matching no route is the site's 404", async () => {
    const res = await site("/blog/x", files, { routes });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("<p>Lost</p>");
  });

  it("a draft opens at its path-style URL with a preview token", async () => {
    const draft = await createEntry(admin(), "news", { data: { title: "Draft" }, slug: "d" });
    const { token } = await createPreviewUrl(admin(), "news", draft.id);
    const res = await site(`/news/d?preview=${token}`, files, { routes });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.text()).toContain(">Draft<");
  });
});

describe("former slugs: a 301 to the current URL", () => {
  const routes: SiteRoutes = [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }];
  const files = { "news.html": ARTICLE, "404.html": page("<p>Lost</p>") };
  async function renamed(status: "published" | "draft" = "published") {
    const e = await createEntry(admin(), "news", { data: { title: "Moved" }, slug: "old", status });
    await updateEntry(admin(), "news", e.id, { slug: "fresh" });
    return e;
  }

  it("a path-style URL with a former slug is a 301 to the current URL, keeping utm parameters", async () => {
    await renamed();
    const res = await site("/news/old?utm_source=x", files, { routes });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/news/fresh?utm_source=x`);
    expect(await res.text()).toBe("");
  });

  it("a ?slug= page with a former slug redirects to the canonical URL, without slug twice", async () => {
    await renamed();
    const res = await site("/news?slug=old&ref=a", files);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/news?slug=fresh&ref=a`);
  });

  it("the 301 stays on the host that was asked when the href names another (dev --site, workers.dev)", async () => {
    await renamed();
    await updateCollection(admin(), "news", { href: "https://www.cafe.test/news/{slug}" });
    for (const path of ["/news/old?utm_source=x", "/news?slug=old&utm_source=x"]) {
      const res = await site(path, files, { routes });
      expect(res.status, path).toBe(301);
      expect(res.headers.get("Location"), path).toBe(`${ORIGIN}/news/fresh?utm_source=x`);
    }
  });

  it("a former slug with ?preview= renders the entry, no redirect", async () => {
    const e = await renamed("draft");
    const { token } = await createPreviewUrl(admin(), "news", e.id);
    const res = await site(`/news/old?preview=${token}`, files, { routes });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(">Moved<");
  });

  it("a cleared slug redirects to the id URL", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "Moved" }, slug: "old", status: "published" });
    await updateEntry(admin(), "news", e.id, { slug: null });
    const res = await site("/news/old", files, { routes });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/news/${e.id}`);
  });

  it("a cleared slug on a ?slug= page redirects to ?slug=<id>, keeping other parameters", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "Moved" }, slug: "old", status: "published" });
    await updateEntry(admin(), "news", e.id, { slug: null });
    const res = await site("/news?utm=1&slug=old", files);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/news?slug=${e.id}&utm=1`);
  });

  it("a former slug of a draft is a 404", async () => {
    await renamed("draft");
    expect((await site("/news/old", files, { routes })).status).toBe(404);
  });
});
