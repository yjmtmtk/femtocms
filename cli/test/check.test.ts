import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck, type CheckResult } from "../src/commands/check";
import { buildProgram } from "../src/index";

const SITE = "http://127.0.0.1:8787";
const SCRIPT = `<script src="${SITE}/embed.js" defer></script>`;
const NEWS = {
  name: "news",
  fields: [
    { name: "title", type: "text" },
    { name: "photo", type: "image" },
    { name: "body", type: "markdown" },
  ],
};
const NAMES = "title, photo, body, id, slug, status, publishedAt, unpublishAt, createdAt, updatedAt";
const LOCAL_WARN = `embed.js points at the local server (${SITE}); change it to the production URL before publishing`;

let dir: string;
let calls: string[];

/** A fake site: routes map "<path><search>" to a JSON body (or text); null removes a route (404). */
function site(overrides: Record<string, unknown> = {}): typeof fetch {
  const routes: Record<string, unknown> = {
    "/embed.js": "/* embed */",
    "/api/collections/news": NEWS,
    "/api/news?limit=1": { items: [{ id: "e_1", slug: "a" }] },
    ...overrides,
  };
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const body = url.origin === SITE ? routes[url.pathname + url.search] : undefined;
    if (body === undefined || body === null) return new Response('{"error":{"code":"not_found"}}', { status: 404 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

function write(name: string, body: string): string {
  writeFileSync(join(dir, name), `<!doctype html>\n<html><body>\n${body}\n</body></html>\n`);
  return name;
}

const of = (r: CheckResult, level: "ok" | "warn" | "error") => r.checks.filter((c) => c.level === level);
const messages = (r: CheckResult, level: "ok" | "warn" | "error") => of(r, level).map((c) => c.message);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-check-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  calls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("runCheck", () => {
  it("unpublishAt is a built-in field an embed may show", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="unpublishAt,title"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(of(r, "error")).toEqual([]);
  });

  it("a list with a linked article page passes", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="publishedAt,title" data-href="news.html?slug={slug}"></div>\n${SCRIPT}`);
    write("news.html", `<article data-femtocms-entry="news" data-document-title></article>\n${SCRIPT}`);
    const r = await runCheck(["index.html", "news.html"], { fetchImpl: site() });
    expect(r.ok).toBe(true);
    expect(of(r, "error")).toEqual([]);
    expect(r.checks).toContainEqual({ level: "warn", file: "index.html", message: LOCAL_WARN });
    expect(r.checks).toContainEqual({ level: "warn", file: "news.html", message: LOCAL_WARN });
    expect(r.checks).toContainEqual({ level: "ok", file: "index.html", message: 'Collection "news" found' });
    expect(r.checks).toContainEqual({ level: "ok", file: "index.html", message: '"news" has published entries' });
    // news.html is linked and also given: it is checked once.
    const found = r.checks.filter((c) => c.file === "news.html" && c.message === 'Collection "news" found');
    expect(found).toHaveLength(1);
  });

  it("a linked article page is checked even when it is not given", async () => {
    write("index.html", `<div data-femtocms="news" data-href="news.html?slug={slug}"></div>\n${SCRIPT}`);
    write("news.html", `<article data-femtocms-entry="news" data-fields="title,author"></article>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(r.checks).toContainEqual({
      level: "error",
      file: "news.html",
      message: `Unknown field "author" in data-fields (collection "news" has: ${NAMES})`,
    });
  });

  it("a list nested in an article template may use the article's values in data-filter; their names are checked on the article's collection", async () => {
    write("news.html", `<div data-femtocms-entry="news"><template><h1 data-field="title"></h1>` +
      `<div data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}" data-href="news.html?slug={slug}"></div>` +
      `<div data-femtocms="tags" data-filter="name={nope}"></div>` +
      `</template></div>\n${SCRIPT}`);
    const r = await runCheck(["news.html"], { fetchImpl: site({ "/api/collections/tags": { name: "tags", fields: [{ name: "name", type: "text" }] }, "/api/tags?limit=1": { items: [{ id: "e_2" }] } }) });
    expect(messages(r, "error")).toEqual([`Unknown field "nope" in <template> data-filter (collection "news" has: ${NAMES})`]);
    expect(messages(r, "warn").filter((m) => m !== LOCAL_WARN)).toEqual([]);
    expect(calls.some((u) => u.includes("{") || u.includes("%7B"))).toBe(false);
  });

  it("filter placeholders on a list outside an article template are a warning", async () => {
    write("index.html", `<div data-femtocms="news" data-filter="category={category}"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(r, "warn")).toContain("filter placeholders need an entry embed around the list");
  });

  it("a missing collection is an error", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/api/collections/news": null }) });
    expect(r.ok).toBe(false);
    expect(of(r, "error")).toEqual([
      { level: "error", file: "index.html", message: 'Collection "news" does not exist or is not public' },
    ]);
  });

  it("check warns about data-document-title on a collection without title", async () => {
    write("index.html", `<div data-femtocms-entry="products" data-document-title></div>\n${SCRIPT}`);
    const products = { name: "products", fields: [{ name: "name", type: "text" }] };
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/api/collections/products": products }) });
    expect(messages(r, "warn")).toContain(
      'data-document-title uses the "title" field, and collection "products" has none: the page title is left as it is. ' +
      "Rename the headline field to title (collections update with renamedFrom)",
    );
    write("with.html", `<div data-femtocms-entry="news" data-document-title></div>\n${SCRIPT}`);
    const ok = await runCheck(["with.html"], { fetchImpl: site() });
    expect(messages(ok, "warn").filter((m) => m.startsWith("data-document-title"))).toEqual([]);
  });

  it("img bound to a file field warns", async () => {
    const withFile = { name: "news", fields: [...NEWS.fields, { name: "pdf", type: "file" }] };
    write("index.html", `<div data-femtocms="news"><template><img data-field="photo"><img data-field="pdf"><a data-field="pdf"></a></template></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/api/collections/news": withFile }) });
    expect(of(r, "error")).toEqual([]);
    expect(messages(r, "warn").filter((m) => m.startsWith("<img"))).toEqual([
      '<img data-field="pdf"> shows images only, and "pdf" is a file field: a file that is not an image removes the <img>. Use <a data-field="pdf"> to link it',
    ]);
  });

  it("an unknown field in data-fields is an error", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="title, author"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual([`Unknown field "author" in data-fields (collection "news" has: ${NAMES})`]);
  });

  it("unknown fields in data-sort, data-filter and template data-field are errors", async () => {
    write(
      "index.html",
      `<div data-femtocms="news" data-sort="-date,title" data-filter="kind=x&amp;price[gte]=1&amp;slug=a">
  <template><h3 data-field="headline"></h3><p data-field="publishedAt"></p></template>
</div>\n${SCRIPT}`,
    );
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual([
      `Unknown field "date" in data-sort (collection "news" has: ${NAMES})`,
      `Unknown field "kind" in data-filter (collection "news" has: ${NAMES})`,
      `Unknown field "price" in data-filter (collection "news" has: ${NAMES})`,
      `Unknown field "headline" in <template> data-field (collection "news" has: ${NAMES})`,
    ]);
  });

  it("template data-if, data-class and data-href placeholders are checked by the part before the first dot", async () => {
    write(
      "index.html",
      `<div data-femtocms="news">
  <template><a data-href="/n/{slug}?x={ref.id}" data-if="!photo" data-class="kind body"><span data-field="author.name"></span></a></template>
</div>\n${SCRIPT}`,
    );
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(r, "error")).toEqual([
      `Unknown field "kind" in <template> data-class (collection "news" has: ${NAMES})`,
      `Unknown field "ref" in <template> data-href (collection "news" has: ${NAMES})`,
      `Unknown field "author" in <template> data-field (collection "news" has: ${NAMES})`,
    ]);
  });

  it("no published entries is a warning, not an error", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/api/news?limit=1": { items: [] } }) });
    expect(r.ok).toBe(true);
    expect(messages(r, "warn")).toContain('No published entries in "news" yet (drafts are not shown)');
  });

  it("a missing article page is an error", async () => {
    write("index.html", `<div data-femtocms="news" data-href="news.html?slug={slug}"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(of(r, "error")).toEqual([{ level: "error", file: "index.html", message: "Link target news.html does not exist" }]);
  });

  it("an article page for another collection is an error", async () => {
    write("index.html", `<div data-femtocms="news" data-href="news.html?slug={slug}"></div>\n${SCRIPT}`);
    write("news.html", `<article data-femtocms-entry="blog"></article>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(r.checks).toContainEqual({ level: "error", file: "index.html", message: 'news.html has no data-femtocms-entry="news"' });
  });

  it("a param mismatch is an error", async () => {
    write("index.html", `<div data-femtocms="news" data-href="news.html?id={id}"></div>\n${SCRIPT}`);
    write("news.html", `<article data-femtocms-entry="news"></article>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual(["The link passes ?id= but news.html reads ?slug="]);

    // data-param no longer makes ?id= the parameter
    write("news.html", `<article data-femtocms-entry="news" data-param="id"></article>\n${SCRIPT}`);
    const still = await runCheck(["index.html", "news.html"], { fetchImpl: site() });
    expect(messages(still, "error")).toEqual(["The link passes ?id= but news.html reads ?slug="]);
  });

  it("an unreachable site gives one error and no collection errors", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="nope"></div>\n${SCRIPT}`);
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const r = await runCheck(["index.html"], { fetchImpl: down });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual([`Cannot reach ${SITE}. Is femtocms dev running?`]);
  });

  it("a non-2xx embed.js is unreachable too", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/embed.js": null }) });
    expect(messages(r, "error")).toEqual([`Cannot reach ${SITE}. Is femtocms dev running?`]);
    expect(calls).toEqual([`${SITE}/embed.js`]);
  });

  it("no embed.js script is an error", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n<script src="other.js"></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual(['No <script src=".../embed.js"> on this page']);

    write("index.html", `<div data-femtocms="news"></div>\n<script src="embed.js"></script>`);
    const relative = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(relative, "error")).toEqual([
      "embed.js must be loaded from an absolute URL, or from /embed.js on a site served by deploy --site",
    ]);
  });

  it("/embed.js (a site served by deploy --site) is not an error; without --url the API is not asked", async () => {
    write("index.html", `<div data-femtocms="news" data-filter="category={category}"></div>\n<script src="/embed.js" defer></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(true);
    expect(messages(r, "error")).toEqual([]);
    expect(messages(r, "warn")).toEqual([
      "embed.js is loaded from the site's own address (deploy --site); add --url <site URL> to check the API too",
      "filter placeholders need an entry embed around the list",
    ]);
    expect(calls).toEqual([]);
  });

  it("/embed.js with --url checks the API at that address, without the local-server warning", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="title,author"></div>\n<script src="/embed.js?v=2" defer></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site(), url: `${SITE}/` });
    expect(messages(r, "warn")).toEqual([]);
    expect(messages(r, "error")).toEqual([`Unknown field "author" in data-fields (collection "news" has: ${NAMES})`]);
    expect(calls[0]).toBe(`${SITE}/embed.js`);
  });

  it("--url does not change a page that loads embed.js from an absolute URL", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site(), url: "https://other.example" });
    expect(r.ok).toBe(true);
    expect(calls.every((u) => u.startsWith(SITE))).toBe(true);
  });

  it("an entry element without its end tag still holds the lists inside it", async () => {
    write("news.html", `<article data-femtocms-entry="news"><template><h1 data-field="title"></h1>` +
      `<div data-femtocms="news" data-limit="1" data-filter="publishedAt[lt]={publishedAt}"></div>` +
      `<div data-femtocms="news" data-filter="slug[ne]={nope}"></div>` +
      `</template>\n${SCRIPT}`);
    const r = await runCheck(["news.html"], { fetchImpl: site() });
    expect(messages(r, "warn").filter((m) => m !== LOCAL_WARN)).toEqual([]);
    expect(messages(r, "error")).toEqual([`Unknown field "nope" in <template> data-filter (collection "news" has: ${NAMES})`]);
  });

  it("commented-out embeds are ignored", async () => {
    write("index.html", `<!-- <div data-femtocms="blog"></div> -->\n<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(true);
    expect(calls.some((u) => u.includes("blog"))).toBe(false);

    write("only.html", `<!--\n<div data-femtocms="news"></div>\n${SCRIPT}\n-->`);
    const none = await runCheck(["only.html"], { fetchImpl: site() });
    expect(none.checks).toEqual([{ level: "warn", file: "only.html", message: "No femtocms embeds found" }]);
  });

  it("single quotes and a query string on embed.js are read", async () => {
    write("index.html", `<div data-femtocms='news' data-fields='title'></div>\n<script src='${SITE}/embed.js?v=2#x' defer></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(true);
    expect(messages(r, "ok")).toContain('Collection "news" found');
    expect(calls).toContain(`${SITE}/embed.js`);
  });

  it("fields inside template data-each are not checked", async () => {
    write(
      "index.html",
      `<div data-femtocms="news">
  <template>
    <h3 data-field="title"></h3>
    <ul><template data-each="tags"><li data-field="label"><template data-each="deep"></template></li></template></ul>
  </template>
  <template data-each="loose"><p data-field="loose2"></p></template>
</div>\n${SCRIPT}`,
    );
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(r, "error")).toEqual([`Unknown field "tags" in <template> data-each (collection "news" has: ${NAMES})`]);
  });

  it("a <template data-empty> inside a list is read as the item template, and no warning mentions femtocms 0.4.0", async () => {
    write("index.html", `<div data-femtocms="news"><template data-empty><p data-field="nope"></p></template></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(r, "error")).toEqual([`Unknown field "nope" in <template> data-field (collection "news" has: ${NAMES})`]);
    expect(r.checks.some((c) => c.message.includes("removed in femtocms 0.4.0"))).toBe(false);
  });

  it("templates after the embed element's close tag are not its own", async () => {
    write(
      "index.html",
      `<div data-femtocms="news"><div class="inner"><div></div></div>
  <template><p data-field="headline"></p></template>
</div>
<section><template><p data-field="unrelated"></p></template></section>\n${SCRIPT}`,
    );
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(r, "error")).toEqual([`Unknown field "headline" in <template> data-field (collection "news" has: ${NAMES})`]);
  });

  it("absolute data-href is a warning; root-relative missing file is a warning", async () => {
    write(
      "index.html",
      `<div data-femtocms="news" data-href="https://example.com/n?slug={slug}"></div>
<div data-femtocms="news" data-href="/news.html?slug={slug}"></div>\n${SCRIPT}`,
    );
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(true);
    expect(messages(r, "warn")).toEqual(
      expect.arrayContaining([
        "Link target https://example.com/n?slug={slug} not checked (absolute URL)",
        "Link target /news.html not found (root-relative paths are looked up from this file's folder)",
      ]),
    );
  });

  it("the site is the origin of the embed.js URL, as embed.js resolves it", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n<script src="${SITE}/cms/embed.js?v=3" defer></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/cms/embed.js": "/* embed */" }) });
    expect(of(r, "error")).toEqual([]);
    expect(calls).toEqual([`${SITE}/cms/embed.js`, `${SITE}/api/collections/news`, `${SITE}/api/news?limit=1`]);
  });

  it("a protocol-relative embed.js URL is read as https", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n<script src="//cms.example.com/embed.js" defer></script>`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(calls[0]).toBe("https://cms.example.com/embed.js");
    expect(messages(r, "error")).toEqual(["Cannot reach https://cms.example.com. Is femtocms dev running?"]);
  });

  it("a malformed embed.js URL is an error for that file only", async () => {
    write("bad.html", `<div data-femtocms="news"></div>\n<script src="http://exa mple.com/embed.js" defer></script>`);
    write("good.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const r = await runCheck(["bad.html", "good.html"], { fetchImpl: site() });
    expect(of(r, "error")).toEqual([
      { level: "error", file: "bad.html", message: 'embed.js has an invalid URL: "http://exa mple.com/embed.js"' },
    ]);
    expect(r.checks).toContainEqual({ level: "ok", file: "good.html", message: 'Collection "news" found' });
  });

  it("a comment opener inside a script does not hide the embeds after it", async () => {
    write("index.html", `<script>var s = "<!--";</script>\n<div data-femtocms="news" data-fields="author"></div>\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(messages(r, "error")).toEqual([`Unknown field "author" in data-fields (collection "news" has: ${NAMES})`]);

    write("index.html", `<!-- <script> -->\n<div data-femtocms="news"></div>\n${SCRIPT}`);
    const after = await runCheck(["index.html"], { fetchImpl: site() });
    expect(messages(after, "ok")).toContain('Collection "news" found');
  });

  it("a request that does not answer in time counts as unreachable", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    const hang = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const r = await runCheck(["index.html"], { fetchImpl: hang, timeoutMs: 20 });
    expect(messages(r, "error")).toEqual([`Cannot reach ${SITE}. Is femtocms dev running?`]);
  });

  it("control characters in server-supplied field names are removed", async () => {
    write("index.html", `<div data-femtocms="news" data-fields="author"></div>\n${SCRIPT}`);
    const evil = { name: "news", fields: [{ name: "ti\u001b[31mtle\u001b]0;pwn\u0007\u009b2J\u0000", type: "text" }] };
    const r = await runCheck(["index.html"], { fetchImpl: site({ "/api/collections/news": evil }) });
    const [message] = messages(r, "error");
    expect(message).toBe('Unknown field "author" in data-fields (collection "news" has: title, id, slug, status, publishedAt, unpublishAt, createdAt, updatedAt)');
    expect(JSON.stringify(r)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it("a file that cannot be read is an error", async () => {
    const r = await runCheck(["missing.html"], { fetchImpl: site() });
    expect(r.ok).toBe(false);
    expect(of(r, "error")).toHaveLength(1);
    expect(of(r, "error")[0]!.file).toBe("missing.html");
  });
});

describe("entry links and the collection's href", () => {
  const HREF = "https://example.com/news/{slug}";
  const differs = (link: string, href = HREF) =>
    `data-href "${link}" links "news" entries to another address than the collection's href (${href}). Feeds, the sitemap and canonical URLs use href: make them the same`;
  const NO_HREF = `"news" has no href: its feed items have no links, the sitemap leaves it out, and its article pages get no path-style URLs. Set href (collections update) to the address its pages link to`;
  const withHref = (href: string | null) => site({ "/api/collections/news": { ...NEWS, href } });
  const hrefWarnings = async (body: string, href: string | null = HREF) => {
    write("index.html", `${body}\n${SCRIPT}`);
    const r = await runCheck(["index.html"], { fetchImpl: withHref(href) });
    return messages(r, "warn").filter((m) => m.includes("href"));
  };
  const list = (link: string) => `<div data-femtocms="news" data-href="${link}"></div>`;

  it("a root-relative, protocol-relative or absolute link to the same address says nothing (a #fragment is ignored)", async () => {
    expect(await hrefWarnings(list("/news/{slug}"))).toEqual([]);
    expect(await hrefWarnings(list("/news/{slug}#top"))).toEqual([]);
    expect(await hrefWarnings(list("//example.com/news/{slug}"))).toEqual([]);
    expect(await hrefWarnings(list("https://example.com/news/{slug}"))).toEqual([]);
    expect(await hrefWarnings(list("/news/{slug}"), "https://example.com/news/{slug}#main")).toEqual([]);
    expect(await hrefWarnings(list("/{slug}"), "https://example.com/{slug}")).toEqual([]);
  });

  it("a link to another address warns: another path, a trailing slash, {id} for {slug}, another host", async () => {
    for (const link of ["/news.html?slug={slug}", "/news/{slug}/", "/news/{id}", "https://other.test/news/{slug}", "//other.test/news/{slug}"]) {
      expect(await hrefWarnings(list(link)), link).toEqual([differs(link)]);
    }
  });

  it("links that are not entry links, and relative links, are not compared", async () => {
    for (const link of ["/contact/?item={code}", "/news/{category}", "/n/{author.slug}", "/news/", "/news/{slug}/{id}", "news.html?slug={slug}"]) {
      expect(await hrefWarnings(list(link)), link).toEqual([]);
      expect(await hrefWarnings(list(link), null), link).toEqual([]);
    }
  });

  it("an item template's data-href is compared; data-each and nested embeds are not", async () => {
    expect(await hrefWarnings(`<div data-femtocms="news"><template><a data-href="/n/{slug}"></a></template></div>`)).toEqual([differs("/n/{slug}")]);
    expect(await hrefWarnings(`<div data-femtocms="news"><template><ul><template data-each="photo"><a data-href="/n/{slug}"></a></template></ul></template></div>`))
      .toEqual([]);
    expect(await hrefWarnings(`<div data-femtocms="news"><template><a data-href="/news/{slug}"></a></template>
<div data-femtocms="blog"><template><a data-href="/n/{slug}"></a></template></div></div>`)).not.toContain(differs("/n/{slug}"));
  });

  it("a linked list whose collection has no href warns", async () => {
    expect(await hrefWarnings(list("/news/{slug}"), null)).toEqual([NO_HREF]);
    expect(await hrefWarnings(`<div data-femtocms="news"><template><a data-href="https://example.com/n/{id}"></a></template></div>`, null)).toEqual([NO_HREF]);
  });

  it("each message once per file", async () => {
    expect(await hrefWarnings(`${list("/n/{slug}")}${list("/n/{slug}")}<div data-femtocms="news"><template><a data-href="/n/{slug}"></a></template></div>`))
      .toEqual([differs("/n/{slug}")]);
    expect(await hrefWarnings(`${list("/n/{slug}")}${list("/m/{slug}")}`, null)).toEqual([NO_HREF]);
  });
});

describe("femtocms check", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
  });
  afterEach(() => {
    process.exitCode = undefined;
  });
  const run = (...args: string[]) => buildProgram().parseAsync(["node", "femtocms", ...args]);

  it("the CLI prints ✓/!/✗ lines and exits 1 on errors", async () => {
    write("index.html", `<div data-femtocms="news"></div>\n${SCRIPT}`);
    vi.stubGlobal("fetch", site());
    await run("check", "index.html");
    const lines = out.join("").trimEnd().split("\n");
    expect(lines).toContain(`! index.html: ${LOCAL_WARN}`);
    expect(lines).toContain('✓ index.html: Collection "news" found');
    expect(lines[lines.length - 1]).toBe("All checks passed");
    expect(process.exitCode).toBeUndefined();

    out.length = 0;
    write("index.html", `<div data-femtocms="news" data-fields="author"></div>\n${SCRIPT}`);
    await run("check", "index.html");
    const failed = out.join("").trimEnd().split("\n");
    expect(failed).toContain(`✗ index.html: Unknown field "author" in data-fields (collection "news" has: ${NAMES})`);
    expect(failed[failed.length - 1]).toBe("1 problem(s) found");
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    out.length = 0;
    await run("--json", "check", "index.html");
    const json = JSON.parse(out.join("")) as CheckResult;
    expect(json.ok).toBe(false);
    expect(json.checks).toContainEqual({
      level: "error",
      file: "index.html",
      message: `Unknown field "author" in data-fields (collection "news" has: ${NAMES})`,
    });
    expect(process.exitCode).toBe(1);
  });

  it("files without embeds do not read as a pass", async () => {
    write("plain.html", "<p>No embeds here</p>");
    vi.stubGlobal("fetch", site());
    await run("check", "plain.html");
    const lines = out.join("").trimEnd().split("\n");
    expect(lines).toEqual(["! plain.html: No femtocms embeds found", "No femtocms embeds were checked"]);
    expect(process.exitCode).toBeUndefined();
  });
});
