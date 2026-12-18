// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// @ts-expect-error -- plain .mjs build helper without type declarations
import { buildEmbed } from "../../scripts/embed.mjs";
import { normalizeMarkup, renderFixture } from "../test/fixtures/render";

// The script exactly as the Worker serves it: the browser glue bundled with the shared renderer.
const script: string = buildEmbed();
// The test runs under happy-dom while tsconfig only carries Workers types (lib.dom would clash with them), so DOM globals go through `any`.
const win = globalThis as any;
const document = win.document;

function load(): void {
  new Function(script)();
}
function mockItems(items: unknown[]) {
  const fn = vi.fn(async () => Response.json({ items, total: items.length }));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const entry = (over: Record<string, unknown> = {}) => ({
  id: "e_abc123def456", slug: "a", status: "published", createdAt: "2026-11-25T00:00:00.000Z",
  updatedAt: "2026-11-25T00:00:00.000Z", publishedAt: "2026-11-26T00:00:00.000Z", data: { title: "Hello" }, html: {}, ...over,
});

beforeEach(() => {
  win.FEMTOCMS_BASE = "https://cms.test";
  delete win.femtocms;
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  delete win.FEMTOCMS_BASE;
});

it("renders the list, and HTML in a title appears as text", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-limit="2" data-href="/news/{slug}"></div>`;
  const fetchMock = mockItems([entry({ data: { title: "<b>x</b>" } })]);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=2&sort=-publishedAt&fields=publishedAt%2Cslug%2Ctitle&html=1", { credentials: "omit" });
  const a = document.querySelector("a.fcms-link")!;
  expect(a.getAttribute("href")).toBe("/news/a");
  expect(document.querySelector(".fcms-title")!.textContent).toBe("<b>x</b>");
  expect(document.querySelector(".fcms-title")!.innerHTML).not.toContain("<b>");
  expect(document.querySelector("ul.fcms-list > li.fcms-item")).not.toBeNull();
  const time = document.querySelector("time.fcms-date")!;
  expect(time.getAttribute("datetime")).toBe("2026-11-26T00:00:00.000Z");
});

it("default list markup: a default template, so its elements carry data-field and data-href", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-locale="en-US" data-href="/news/{slug}" data-fields="publishedAt,title,price,cover,flag,tags"></div>`;
  mockItems([entry({ data: { title: "T", price: 42, flag: true, tags: ["a"], cover: { url: "https://cms.test/media/m_1/a.png", mimeType: "image/png", alt: "A", width: 10, height: 20 } } })]);
  load();
  await win.femtocms.refresh();
  const d = new Date("2026-11-26T00:00:00.000Z").toLocaleDateString("en-US");
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe(
    `<ul class="fcms-list"><li class="fcms-item"><a class="fcms-link" data-href="/news/{slug}" href="/news/a"><time class="fcms-date" data-field="publishedAt" datetime="2026-11-26T00:00:00.000Z">${d}</time>` +
    `<span class="fcms-title" data-field="title">T</span><span class="fcms-field fcms-field-price" data-field="price">42</span>` +
    `<img class="fcms-image" data-field="cover" src="https://cms.test/media/m_1/a.png" alt="A" width="10" height="20" loading="lazy"></a></li></ul>`);
});

it("data-fields may name unpublishAt, shown as a date like publishedAt", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-locale="en-US" data-fields="unpublishAt"></div>`;
  mockItems([entry({ unpublishAt: "2026-12-31T00:00:00.000Z" })]);
  load();
  await win.femtocms.refresh();
  const time = document.querySelector('time[data-field="unpublishAt"]')!;
  expect(time.getAttribute("datetime")).toBe("2026-12-31T00:00:00.000Z");
  expect(time.textContent).toBe(new Date("2026-12-31T00:00:00.000Z").toLocaleDateString("en-US"));
});

it("data-fields may name id, slug and status (they show as text)", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-fields="id,slug,status"></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe(
    `<ul class="fcms-list"><li class="fcms-item"><span class="fcms-field fcms-field-id" data-field="id">e_abc123def456</span>` +
    `<span class="fcms-field fcms-field-slug" data-field="slug">a</span><span class="fcms-field fcms-field-status" data-field="status">published</span></li></ul>`);
});

it("the built-in list shows rendered Markdown", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-fields="title,body"></div>`;
  const fetchMock = mockItems([entry({ data: { title: "T" }, html: { body: "<p><strong>md</strong></p>" } })]);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=5&sort=-publishedAt&fields=body%2Ctitle&html=1", { credentials: "omit" });
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe(
    `<ul class="fcms-list"><li class="fcms-item"><span class="fcms-title" data-field="title">T</span><div class="fcms-body fcms-field-body" data-field="body"><p><strong>md</strong></p></div></li></ul>`);
});

it("a template list asks only for the fields it reads; a hidden Markdown field still comes as HTML", async () => {
  document.body.innerHTML = `<div data-femtocms="news"><template><li><time data-field="publishedAt"></time><span data-field="title"></span>`
    + `<div class="b" hidden data-field="body"></div></li></template></div>`;
  const fetchMock = mockItems([entry({ data: { title: "T" }, html: { body: "<p>md</p>" } })]);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=5&sort=-publishedAt&fields=body%2CpublishedAt%2Ctitle&html=1", { credentials: "omit" });
  expect(document.querySelector(".b")!.innerHTML).toBe("<p>md</p>");
});

it("an entry asks for every field (no fields=), with a template too", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-document-title><template><p data-field="lead"></p></template></div>`;
  const fetchMock = vi.fn(async () => Response.json(entry({ data: { title: "Hello", lead: "L" } })));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news/a?html=1", { credentials: "omit" });
  expect(document.title).toContain("Hello");
});

it("a Markdown field in a linked built-in row sits after the link", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-href="/news/{slug}" data-fields="title,body"></div>`;
  mockItems([entry({ data: { title: "T" }, html: { body: '<p>see <a href="https://e.test/">this</a></p>' } })]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe(
    `<ul class="fcms-list"><li class="fcms-item"><a class="fcms-link" data-href="/news/{slug}" href="/news/a"><span class="fcms-title" data-field="title">T</span></a>` +
    `<div class="fcms-body fcms-field-body" data-field="body"><p>see <a href="https://e.test/">this</a></p></div></li></ul>`);
  expect(document.querySelector("a a")).toBeNull();
  expect(document.querySelector("a.fcms-link div")).toBeNull();
});

it("default list markup ignores dotted names in data-fields", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-fields="title,meta.a,."></div>`;
  mockItems([entry({ data: { title: "T", meta: { a: "x" } } })]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe(`<ul class="fcms-list"><li class="fcms-item"><span class="fcms-title" data-field="title">T</span></li></ul>`);
});

it("limit is clamped to 1-100 with a default of 5; the collection name is URL-encoded", async () => {
  document.body.innerHTML = `
    <div data-femtocms="a b"></div>
    <div data-femtocms="big" data-limit="9999"></div>
    <div data-femtocms="zero" data-limit="0"></div>
    <div data-femtocms="junk" data-limit="abc"></div>`;
  const fetchMock = mockItems([]);
  load();
  await win.femtocms.refresh();
  const urls = fetchMock.mock.calls.map((c) => (c as unknown[])[0]);
  expect(urls).toContain("https://cms.test/api/a%20b?limit=5&sort=-publishedAt&fields=publishedAt%2Ctitle&html=1");
  expect(urls).toContain("https://cms.test/api/big?limit=100&sort=-publishedAt&fields=publishedAt%2Ctitle&html=1");
  expect(urls).toContain("https://cms.test/api/zero?limit=1&sort=-publishedAt&fields=publishedAt%2Ctitle&html=1");
  expect(urls).toContain("https://cms.test/api/junk?limit=5&sort=-publishedAt&fields=publishedAt%2Ctitle&html=1");
});

it("data-fields: strings and numbers become span, dates become time, images only when listed and only http(s) as img", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-fields="title,price,cover,evil,flag,missing,updatedAt"></div>`;
  mockItems([entry({
    data: {
      title: "T", price: 42, cover: { url: "https://cms.test/media/m_1/a.png", mimeType: "image/png", alt: "alt <x>" },
      evil: { url: "javascript:alert(1)", alt: "" }, flag: true,
    },
  })]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector(".fcms-title")!.textContent).toBe("T");
  expect(document.querySelector(".fcms-field.fcms-field-price")!.textContent).toBe("42");
  const img = document.querySelector("img.fcms-image")!;
  expect(img.getAttribute("src")).toBe("https://cms.test/media/m_1/a.png");
  expect(img.getAttribute("alt")).toBe("alt <x>");
  expect(img.getAttribute("loading")).toBe("lazy");
  expect(document.querySelectorAll("img").length).toBe(1);
  expect(document.querySelector("time.fcms-date")!.getAttribute("datetime")).toBe("2026-11-25T00:00:00.000Z");
  expect(document.querySelector(".fcms-field-flag")).toBeNull();
  expect(document.querySelector(".fcms-field-missing")).toBeNull();
});

it("by default, images and arbitrary fields in data are not rendered", async () => {
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  mockItems([entry({ data: { title: "T", cover: { url: "https://cms.test/media/m_1" }, body: "secret" } })]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("img")).toBeNull();
  expect(document.querySelector(".fcms-field-body")).toBeNull();
});

it("data-locale changes the display language of dates", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-locale="en-US"></div>`;
  mockItems([entry({ publishedAt: "2026-11-26T12:00:00.000Z" })]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("time.fcms-date")!.textContent).toBe(new Date("2026-11-26T12:00:00.000Z").toLocaleDateString("en-US"));
});

it("data-href: also substitutes {id}, falls back to id when there is no slug, and URL-encodes values", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-href="/n/{slug}?id={id}"></div>`;
  mockItems([entry({ slug: null, id: "e_x y" }), entry({ slug: "a/b" })]);
  load();
  await win.femtocms.refresh();
  const hrefs = [...document.querySelectorAll("a.fcms-link")].map((a) => a.getAttribute("href"));
  expect(hrefs).toEqual(["/n/e_x%20y?id=e_x%20y", "/n/a%2Fb?id=e_abc123def456"]);
});

it("data-href with a dangerous scheme renders without a link", async () => {
  document.body.innerHTML = `
    <div id="a" data-femtocms="news" data-href="javascript:alert('{slug}')"></div>
    <div id="b" data-femtocms="news" data-href=" JaVa&#9;script:alert(1)"></div>
    <div id="c" data-femtocms="news" data-href="data:text/html,x"></div>
    <div id="d" data-femtocms="news" data-href="https://example.com/{slug}"></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  for (const id of ["a", "b", "c"]) {
    expect(document.querySelector(`#${id} a`)).toBeNull();
    expect(document.querySelector(`#${id} li.fcms-item .fcms-title`)!.textContent).toBe("Hello");
  }
  expect(document.querySelector("#d a")!.getAttribute("href")).toBe("https://example.com/a");
});

it("shows data-empty when there are 0 entries; shows nothing when it is not set", async () => {
  document.body.innerHTML = `<div id="a" data-femtocms="news" data-empty="お知らせはありません"></div><div id="b" data-femtocms="news"></div>`;
  mockItems([]);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("#a")!.textContent).toBe("お知らせはありません");
  expect(document.querySelector("#a ul")).toBeNull();
  expect(document.querySelector("#b")!.innerHTML).toBe("");
});

it("on fetch failure, does not throw, leaves the element empty and calls console.warn", async () => {
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  globalThis.fetch = vi.fn(async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await expect(win.femtocms.refresh()).resolves.toBeUndefined();
  expect(document.querySelector("[data-femtocms]")!.innerHTML).toBe("");
  expect(warn).toHaveBeenCalledWith("[femtocms]", expect.anything());
});

it("on an HTTP error or an unexpected body, does not throw and leaves the element empty", async () => {
  document.body.innerHTML = `<div id="a" data-femtocms="nope"></div><div id="b" data-femtocms="odd"></div>`;
  globalThis.fetch = vi.fn(async (url: string) =>
    String(url).includes("/nope") ? new Response("{}", { status: 404 }) : Response.json({ nothing: true })) as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("#a")!.innerHTML).toBe("");
  expect(document.querySelector("#b")!.innerHTML).toBe("");
  expect(warn).toHaveBeenCalledWith("[femtocms]", expect.objectContaining({ message: expect.stringContaining("HTTP 404") }));
  expect(warn).toHaveBeenCalledWith("[femtocms]", expect.objectContaining({ message: expect.stringContaining("unexpected response") }));
});

it("style is injected only once, and every selector uses :where for specificity 0", async () => {
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  await win.femtocms.refresh();
  const styles = document.querySelectorAll("style#fcms-style");
  expect(styles.length).toBe(1);
  const css = styles[0].textContent!;
  const selectors = css.replace(/\{[^}]*\}/g, "|").split("|").map((s: string) => s.trim()).filter(Boolean);
  expect(selectors.length).toBeGreaterThan(0);
  for (const s of selectors) expect(s).toMatch(/^:where\(.+\)$/);
});

it("calling refresh repeatedly does not duplicate the list", async () => {
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  mockItems([entry(), entry({ id: "e_2", slug: "b" })]);
  load();
  await Promise.all([win.femtocms.refresh(), win.femtocms.refresh()]);
  await win.femtocms.refresh();
  expect(document.querySelectorAll("li.fcms-item").length).toBe(2);
  expect(document.querySelectorAll("ul.fcms-list").length).toBe(1);
});

it("elements added later are also rendered by refresh", async () => {
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  await win.femtocms.refresh();
  expect(document.querySelectorAll("li.fcms-item").length).toBe(1);
});

it("the only global added is window.femtocms", async () => {
  const before = new Set(Object.getOwnPropertyNames(win));
  load();
  const added = Object.getOwnPropertyNames(win).filter((k) => !before.has(k));
  expect(added).toEqual(["femtocms"]);
});

it("when the base URL cannot be determined, only warns and does nothing", async () => {
  delete win.FEMTOCMS_BASE;
  document.body.innerHTML = `<div data-femtocms="news"></div>`;
  const fetchMock = mockItems([entry()]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalled();
});

// ---- Detail view: [data-femtocms-entry] ----

function setPageUrl(url: string): void {
  if (win.happyDOM?.setURL) win.happyDOM.setURL(url);
  else win.history.replaceState({}, "", url);
}
function mockEntry(body: unknown, status = 200) {
  const fn = vi.fn(async () => Response.json(body, { status }));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const detail = entry({
  slug: "winter-latte",
  data: { title: "<i>冬</i>のラテ", body: "**md**", cover: { url: "https://cms.test/media/m_x/a.png", mimeType: "image/png", alt: "ラテ" } },
  html: { body: "<p><strong>md</strong></p>" },
});

it("detail: fetches the entry for ?slug= in the URL and renders title, date, image and body HTML into an article", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms-entry="news"></div>`;
  const fetchMock = mockEntry(detail);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news/winter-latte?html=1", { credentials: "omit" });
  const article = document.querySelector("article.fcms-entry")!;
  expect(article).not.toBeNull();
  const h1 = article.querySelector("h1.fcms-title")!;
  expect(h1.textContent).toBe("<i>冬</i>のラテ");
  expect(h1.innerHTML).not.toContain("<i>");
  expect(article.querySelector("time.fcms-date")!.getAttribute("datetime")).toBe("2026-11-26T00:00:00.000Z");
  const body = article.querySelector(".fcms-body.fcms-field-body")!;
  expect(body.innerHTML).toBe("<p><strong>md</strong></p>");
  // image fields are shown by default, between the date and the Markdown
  const img = article.querySelector("img.fcms-image")!;
  expect(img.getAttribute("src")).toBe("https://cms.test/media/m_x/a.png");
  expect(img.getAttribute("alt")).toBe("ラテ");
  expect(Array.from(article.children).map((c: any) => c.tagName)).toEqual(["H1", "TIME", "IMG", "DIV"]);
});

it("default entry markup: a default template, so its elements carry data-field", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-locale="en-US"></div>`;
  mockEntry(entry({
    slug: "winter-latte",
    data: { title: "T", price: 42, cover: { url: "https://cms.test/media/m_x/a.png", mimeType: "image/png", alt: "A", width: 10, height: 20 }, body: "**md**" },
    html: { body: "<p><strong>md</strong></p>" },
  }));
  load();
  await win.femtocms.refresh();
  const d = new Date("2026-11-26T00:00:00.000Z").toLocaleDateString("en-US");
  expect(document.querySelector("[data-femtocms-entry]")!.innerHTML).toBe(
    `<article class="fcms-entry"><h1 class="fcms-title" data-field="title">T</h1><time class="fcms-date" data-field="publishedAt" datetime="2026-11-26T00:00:00.000Z">${d}</time>` +
    `<img class="fcms-image" data-field="cover" src="https://cms.test/media/m_x/a.png" alt="A" width="10" height="20" loading="lazy">` +
    `<div class="fcms-body fcms-field-body" data-field="body"><p><strong>md</strong></p></div></article>`);
});

it("default entry markup with data-fields: other fields are spans, a Markdown field is a div", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-fields="price,body,missing,title"></div>`;
  mockEntry(entry({ slug: "winter-latte", data: { title: "T", price: 42, body: "x" }, html: { body: "<p>x</p>" } }));
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("[data-femtocms-entry]")!.innerHTML).toBe(
    `<article class="fcms-entry"><span class="fcms-field fcms-field-price" data-field="price">42</span><div class="fcms-body fcms-field-body" data-field="body"><p>x</p></div><h1 class="fcms-title" data-field="title">T</h1></article>`);
});

it("detail: by default every image field is shown in data order, and an empty or non-http image is skipped", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms-entry="news"></div>`;
  mockEntry(entry({
    slug: "winter-latte",
    data: {
      title: "t",
      cover: { url: "https://cms.test/media/m_1/a.png", mimeType: "image/png", alt: "a" },
      none: null,
      bad: { url: "javascript:alert(1)", alt: "x" },
      gallery: [{ url: "https://cms.test/media/m_3/c.png", mimeType: "image/png", alt: "c" }],
      thumb: { url: "https://cms.test/media/m_2/b.png", mimeType: "image/png", alt: "b" },
    },
  }));
  load();
  await win.femtocms.refresh();
  const srcs = Array.from(document.querySelectorAll("article.fcms-entry img")).map((i: any) => i.getAttribute("src"));
  expect(srcs).toEqual(["https://cms.test/media/m_1/a.png", "https://cms.test/media/m_2/b.png"]);
});

it("detail: a ?slug= page opened by a former slug renders the entry and replaces the URL with the current slug, other parameters and the hash kept", async () => {
  setPageUrl("https://lp.test/news.html?slug=old&utm=1#top");
  document.body.innerHTML = `<div data-femtocms-entry="news"></div>`;
  mockEntry(detail);
  const length = win.history.length;
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("h1.fcms-title")!.textContent).toBe("<i>冬</i>のラテ");
  expect(win.location.href).toBe("https://lp.test/news.html?slug=winter-latte&utm=1#top");
  expect(win.history.length).toBe(length);
});

it("detail: a former slug of an entry without a slug now writes its id; the current slug or the id leaves the URL alone", async () => {
  setPageUrl("https://lp.test/news.html?slug=old");
  document.body.innerHTML = `<div data-femtocms-entry="news"></div>`;
  mockEntry({ ...detail, slug: null });
  load();
  await win.femtocms.refresh();
  expect(win.location.href).toBe(`https://lp.test/news.html?slug=${detail.id}`);
  const replace = vi.spyOn(win.history, "replaceState");
  await win.femtocms.refresh();
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  mockEntry(detail);
  await win.femtocms.refresh();
  expect(replace).not.toHaveBeenCalled();
});

it("detail: data-slug never rewrites the URL", async () => {
  setPageUrl("https://lp.test/news.html?slug=old");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-slug="old"></div>`;
  mockEntry(detail);
  load();
  await win.femtocms.refresh();
  expect(win.location.href).toBe("https://lp.test/news.html?slug=old");
});

it("detail: data-slug takes precedence over the URL, and the slug is URL-encoded", async () => {
  setPageUrl("https://lp.test/news.html?slug=ignored");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-slug="a b/c"></div>`;
  const fetchMock = mockEntry(detail);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news/a%20b%2Fc?html=1", { credentials: "omit" });
});

it("detail: passes the preview token from the page URL to the API (a draft can be checked in the landing page's design)", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte&preview=tok.en");
  document.body.innerHTML = `<div data-femtocms-entry="news"></div>`;
  const fetchMock = mockEntry(detail);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news/winter-latte?preview=tok.en&html=1", { credentials: "omit" });
});

it("detail: data-fields changes the fields and their order", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-fields="cover,title"></div>`;
  mockEntry(detail);
  load();
  await win.femtocms.refresh();
  const article = document.querySelector("article.fcms-entry")!;
  expect(article.children[0].tagName).toBe("IMG");
  expect(article.children[0].getAttribute("alt")).toBe("ラテ");
  expect(article.querySelector("h1.fcms-title")!.textContent).toBe("<i>冬</i>のラテ");
  expect(article.querySelector(".fcms-body")).toBeNull();
});

it("detail: shows data-empty on a 404, or when no slug is given and the collection is a list, and does not throw", async () => {
  setPageUrl("https://lp.test/news.html?slug=nope");
  document.body.innerHTML = `
    <div id="a" data-femtocms-entry="news" data-empty="記事が見つかりません"></div>`;
  mockEntry({ error: { code: "not_found", message: "x" } }, 404);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("#a .fcms-empty")!.textContent).toBe("記事が見つかりません");

  setPageUrl("https://lp.test/news.html");
  document.body.innerHTML = `<div id="b" data-femtocms-entry="news" data-empty="記事が見つかりません"></div>`;
  const fetchMock = mockEntry({ items: [detail], total: 1, limit: 1, offset: 0 });
  await win.femtocms.refresh();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=1&html=1", { credentials: "omit" });
  expect(document.querySelector("#b .fcms-empty")!.textContent).toBe("記事が見つかりません");
  expect(document.querySelector("#b article")).toBeNull();
});

it("detail: data-document-title sets the page title to the entry title", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.title = "Café";
  document.body.innerHTML = `<div data-femtocms-entry="news" data-document-title></div>`;
  mockEntry(detail);
  load();
  await win.femtocms.refresh();
  expect(document.title).toBe("<i>冬</i>のラテ | Café");
});

it("renders both a list and a detail on the same page", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte");
  document.body.innerHTML = `<div data-femtocms="news"></div><div data-femtocms-entry="news"></div>`;
  globalThis.fetch = vi.fn(async (url: string) =>
    Response.json(String(url).includes("/api/news/") ? detail : { items: [entry()], total: 1 })) as unknown as typeof fetch;
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("ul.fcms-list")).not.toBeNull();
  expect(document.querySelector("article.fcms-entry")).not.toBeNull();
});

// ---- Paging and filtering ----

function mockPaged(total: number) {
  const fn = vi.fn(async (url: string) => {
    const u = new URL(String(url));
    const limit = Number(u.searchParams.get("limit"));
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const items = [];
    for (let i = offset; i < Math.min(total, offset + limit); i++) items.push(entry({ id: `e_${String(i).padStart(12, "0")}`, slug: `s${i}`, data: { title: `T${i}` } }));
    return Response.json({ items, limit, offset, hasMore: offset + limit < total });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const titles = () => [...document.querySelectorAll(".fcms-title")].map((n: any) => n.textContent);

it("converts data-filter to filter[...] and passes it to the API", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-filter="category=menu&price[gte]=1000"></div>`;
  const fetchMock = mockItems([]);
  load();
  await win.femtocms.refresh();
  const u = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  expect(u.searchParams.get("filter[category]")).toBe("menu");
  expect(u.searchParams.get("filter[price][gte]")).toBe("1000");
});

it("more: \"Load more\" appends the next entries and removes the button once everything is loaded", async () => {
  setPageUrl("https://lp.test/");
  document.documentElement.lang = "ja";
  document.body.innerHTML = `<div data-femtocms="news" data-limit="4" data-pager="more"></div>`;
  const fetchMock = mockPaged(10);
  load();
  await win.femtocms.refresh();
  expect(titles()).toEqual(["T0", "T1", "T2", "T3"]);
  const btn = document.querySelector("button.fcms-more")!;
  expect(btn.textContent).toBe("もっと見る");
  expect(btn.getAttribute("type")).toBe("button");
  await win.femtocms.more(document.querySelector("[data-femtocms]"));
  expect(titles()).toEqual(["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7"]);
  // the script also renders once on load, so look at the latest call
  expect(new URL(String((fetchMock.mock.calls.at(-1) as unknown[])[0])).searchParams.get("offset")).toBe("4");
  await win.femtocms.more(document.querySelector("[data-femtocms]"));
  expect(titles().length).toBe(10);
  expect(document.querySelector("button.fcms-more")).toBeNull();
  expect(document.querySelectorAll("ul.fcms-list").length).toBe(1);
  document.documentElement.lang = "";
});

it("more: clicking the button loads more, and data-more-label changes the label", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="2" data-pager="more" data-more-label="Load more news"></div>`;
  mockPaged(3);
  load();
  await win.femtocms.refresh();
  const btn = document.querySelector("button.fcms-more")!;
  expect(btn.textContent).toBe("Load more news");
  btn.click();
  await vi.waitFor(() => expect(titles()).toEqual(["T0", "T1", "T2"]));
  expect(document.querySelector("button.fcms-more")).toBeNull();
});

it("more: no button when everything fits on one page; on fetch failure the button stays and nothing throws", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="5" data-pager="more"></div>`;
  mockPaged(3);
  load();
  await win.femtocms.refresh();
  expect(document.querySelector("button.fcms-more")).toBeNull();

  mockPaged(8);
  await win.femtocms.refresh();
  expect(document.querySelector("button.fcms-more")).not.toBeNull();
  globalThis.fetch = vi.fn(async () => { throw new Error("down"); }) as unknown as typeof fetch;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await win.femtocms.more(document.querySelector("[data-femtocms]"));
  const btn = document.querySelector("button.fcms-more")!;
  expect(btn).not.toBeNull();
  expect(btn.hasAttribute("disabled")).toBe(false);
  expect(titles().length).toBe(5);
});

// ---- Templates: <template> lets you decide the look freely ----

const q = (sel: string) => document.querySelector(sel) as any;
const qa = (sel: string) => [...document.querySelectorAll(sel)] as any[];

it("template: clones the list per entry into div.fcms-items, inserting values as text", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-href="/ignored/{slug}"><template>
    <article class="card"><h3 data-field="title"></h3><span class="price" data-field="price"></span></article>
  </template></div>`;
  mockItems([entry({ data: { title: "<b>x</b>", price: 580 } }), entry({ id: "e_000000000002", data: { title: "B", price: 0 } })]);
  load();
  await win.femtocms.refresh();
  expect(q("ul.fcms-list")).toBeNull();
  const cards = qa("div.fcms-items > article.card");
  expect(cards.length).toBe(2);
  expect(cards[0].querySelector("h3").textContent).toBe("<b>x</b>");
  expect(cards[0].querySelector("h3").innerHTML).not.toContain("<b>");
  expect(cards[1].querySelector(".price").textContent).toBe("0");
  expect(q("a")).toBeNull();
  expect(q("template")).toBeNull();
});

it("template: wraps in ul.fcms-items when the content is <li>", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template><li data-field="title"></li></template></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  expect(q("ul.fcms-items > li").textContent).toBe("Hello");
});

it("template: img gets src, alt, width/height and lazy; an img with no value or a dangerous URL is removed", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><img class="thumb" data-field="cover"><img class="keep" data-field="cover" alt="固定" loading="eager"></div>
  </template></div>`;
  mockItems([
    entry({ data: { title: "A", cover: { url: "https://cms.test/media/m_1/a.png", mimeType: "image/png", alt: "ラテ", width: 800, height: 600 } } }),
    entry({ id: "e_000000000002", data: { title: "B" } }),
    entry({ id: "e_000000000003", data: { title: "C", cover: { url: "javascript:alert(1)", alt: "" } } }),
  ]);
  load();
  await win.femtocms.refresh();
  const cards = qa(".c");
  const img = cards[0].querySelector("img.thumb");
  expect(img.getAttribute("src")).toBe("https://cms.test/media/m_1/a.png");
  expect(img.getAttribute("alt")).toBe("ラテ");
  expect(img.getAttribute("width")).toBe("800");
  expect(img.getAttribute("height")).toBe("600");
  expect(img.getAttribute("loading")).toBe("lazy");
  const keep = cards[0].querySelector("img.keep");
  expect(keep.getAttribute("alt")).toBe("固定");
  expect(keep.getAttribute("loading")).toBe("eager");
  expect(cards[1].querySelector("img")).toBeNull();
  expect(cards[2].querySelector("img")).toBeNull();
});

it("template: <time> gets a datetime attribute and a readable date (also for datetimes inside data)", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-locale="en-US"><template>
    <p><time class="pub" data-field="publishedAt"></time><time class="ev" data-field="eventAt"></time><span class="raw" data-field="publishedAt"></span></p>
  </template></div>`;
  mockItems([entry({ data: { title: "A", eventAt: "2026-12-24T09:00:00.000Z" } })]);
  load();
  await win.femtocms.refresh();
  expect(q("time.pub").getAttribute("datetime")).toBe("2026-11-26T00:00:00.000Z");
  expect(q("time.pub").textContent).toBe(new Date("2026-11-26T00:00:00.000Z").toLocaleDateString("en-US"));
  expect(q("time.ev").getAttribute("datetime")).toBe("2026-12-24T09:00:00.000Z");
  expect(q("time.ev").textContent).toBe(new Date("2026-12-24T09:00:00.000Z").toLocaleDateString("en-US"));
  expect(q(".raw").textContent).toBe("2026-11-26T00:00:00.000Z");
});

it("template: Markdown fields get HTML converted by the server, and multi-selects are joined with \", \"", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><div class="body" data-field="body"></div><span class="tags" data-field="tags"></span><span class="obj" data-field="meta"></span><span class="flag" data-field="soldOut">x</span></div>
  </template></div>`;
  mockItems([entry({ data: { title: "A", body: "**md**", tags: ["menu", "event"], meta: { a: 1 }, soldOut: true }, html: { body: "<p><strong>md</strong></p>" } })]);
  load();
  await win.femtocms.refresh();
  expect(q(".body").innerHTML).toBe("<p><strong>md</strong></p>");
  expect(q(".tags").textContent).toBe("menu, event");
  expect(q(".obj").textContent).toBe("");
  expect(q(".flag").textContent).toBe("");
});

it("template: data-if removes the element for empty, false, null and []; 0 is kept; ! inverts", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><b class="sold" data-if="soldOut">売り切れ</b><b class="open" data-if="!soldOut">販売中</b>
    <i class="price" data-if="price">p</i><i class="note" data-if="note">n</i><i class="tags" data-if="tags">t</i></div>
  </template></div>`;
  mockItems([
    entry({ data: { title: "A", soldOut: true, price: 0, note: "", tags: [] } }),
    entry({ id: "e_000000000002", data: { title: "B", soldOut: false, note: "あり", tags: ["x"] } }),
  ]);
  load();
  await win.femtocms.refresh();
  const [a, b] = qa(".c");
  expect(a.querySelector(".sold")).not.toBeNull();
  expect(a.querySelector(".open")).toBeNull();
  expect(a.querySelector(".price")).not.toBeNull();
  expect(a.querySelector(".note")).toBeNull();
  expect(a.querySelector(".tags")).toBeNull();
  expect(b.querySelector(".sold")).toBeNull();
  expect(b.querySelector(".open")).not.toBeNull();
  expect(b.querySelector(".price")).toBeNull();
  expect(b.querySelector(".note")).not.toBeNull();
  expect(b.querySelector(".tags")).not.toBeNull();
});

it("template: data-class adds \"field-value\", adds the field name when true, and strips symbols", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c" data-class="category soldOut tags weird"></div>
  </template></div>`;
  mockItems([entry({ data: { title: "A", category: "menu", soldOut: true, tags: ["a", "b c"], weird: "x\"><y" } })]);
  load();
  await win.femtocms.refresh();
  const cls = [...q(".c").classList];
  expect(cls).toEqual(expect.arrayContaining(["c", "category-menu", "soldOut", "tags-a", "tags-bc", "weird-xy"]));
  expect(cls.length).toBe(6);
});

it("template: data-href substitutes URL-encoded {field} values and does not attach dangerous links", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><a class="ok" data-href="news.html?slug={slug}&c={category}&id={id}">x</a><a class="bad" data-href="javascript:{slug}">y</a></div>
  </template></div>`;
  mockItems([entry({ slug: "a/b", data: { title: "A", category: "お知らせ" } }), entry({ id: "e_000000000002", slug: null, data: { title: "B" } })]);
  load();
  await win.femtocms.refresh();
  const [a, b] = qa(".c");
  expect(a.querySelector(".ok").getAttribute("href")).toBe(`news.html?slug=a%2Fb&c=${encodeURIComponent("お知らせ")}&id=e_abc123def456`);
  expect(a.querySelector(".bad").hasAttribute("href")).toBe(false);
  expect(b.querySelector(".ok").getAttribute("href")).toBe("news.html?slug=e_000000000002&c=&id=e_000000000002");
});

it("template: data-each repeats a list field, can be nested, and reads each item's fields inside", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms-entry="pricing" data-slug="pricing"><template>
    <section><h2 data-field="title"></h2>
      <template data-each="plans"><div class="plan"><h3 data-field="name"></h3>
        <ul><template data-each="features"><li data-field="label"></li></template></ul></div></template>
    </section>
  </template></div>`;
  mockEntry(entry({ slug: "pricing", data: { title: "料金", plans: [
    { name: "ライト", features: [{ label: "A" }, { label: "B" }] },
    { name: "プロ", features: [{ label: "C" }], title: "内側" },
  ] } }));
  load();
  await win.femtocms.refresh();
  expect(q("h2").textContent).toBe("料金");
  const plans = qa(".plan");
  expect(plans.map((p) => p.querySelector("h3").textContent)).toEqual(["ライト", "プロ"]);
  expect([...plans[0].querySelectorAll("li")].map((l: any) => l.textContent)).toEqual(["A", "B"]);
  expect([...plans[1].querySelectorAll("li")].map((l: any) => l.textContent)).toEqual(["C"]);
  expect(q("template")).toBeNull();
});

it("template: inside data-each, data-field=\".\" is the item itself (a gallery of multiple images)", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms-entry="shop" data-slug="s"><template>
    <div class="g"><template data-each="photos"><img data-field="."></template></div>
  </template></div>`;
  mockEntry(entry({ data: { title: "S", photos: [{ url: "https://cms.test/media/m_1/a.png", mimeType: "image/png", alt: "1" }, { url: "https://cms.test/media/m_2/b.png", mimeType: "image/png", alt: "2" }] } }));
  load();
  await win.femtocms.refresh();
  expect(qa(".g img").map((i) => i.getAttribute("src"))).toEqual(["https://cms.test/media/m_1/a.png", "https://cms.test/media/m_2/b.png"]);
});

it("template: when it finds something like author.name, adds expand automatically and renders the expanded entry's content", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><span class="who" data-field="author.name"></span><img data-field="author.photo">
      <template data-each="related"><a class="rel" data-href="?slug={slug}" data-field="title"></a></template></div>
  </template></div>`;
  const fetchMock = mockItems([entry({ data: {
    title: "A",
    author: { id: "e_000000000009", slug: "yamada", data: { name: "山田", photo: { url: "https://cms.test/media/m_9/y.png", mimeType: "image/png", alt: "山田" } }, html: {} },
    related: [{ id: "e_000000000007", slug: "r1", data: { title: "関連1" }, html: {} }],
  } })]);
  load();
  await win.femtocms.refresh();
  const u = new URL(String((fetchMock.mock.calls.at(-1) as unknown[])[0]));
  expect(u.searchParams.get("expand")).toBe("author,related");
  expect(q(".who").textContent).toBe("山田");
  expect(q(".c img").getAttribute("src")).toBe("https://cms.test/media/m_9/y.png");
  expect(q(".rel").textContent).toBe("関連1");
  expect(q(".rel").getAttribute("href")).toBe("?slug=r1");
});

it("template: a reference that could not be expanded (left as an ID) is emptied and warns on the console", async () => {
  setPageUrl("https://lp.test/");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  document.body.innerHTML = `<div data-femtocms="news"><template><span class="who" data-field="author.name">?</span></template></div>`;
  mockItems([entry({ data: { title: "A", author: "e_000000000009" } })]);
  load();
  await win.femtocms.refresh();
  expect(q(".who").textContent).toBe("");
  expect(warn).toHaveBeenCalled();
});

it("template: a field name that is a prototype property name renders nothing", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template><span class="p" data-field="constructor"></span><span class="q" data-field="title.length"></span></template></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  expect(q(".p").textContent).toBe("");
  expect(q(".q").textContent).toBe("");
});

it("template: remembers the template across refresh and renders in the same shape", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news"><template><p class="t" data-field="title"></p></template></div>`;
  mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  await win.femtocms.refresh();
  expect(qa("p.t").length).toBe(1);
  expect(q("ul.fcms-list")).toBeNull();
});

it("template: load more appends with the same template and also passes expand", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="2" data-pager="more"><template><p class="t"><span data-field="title"></span><span data-field="author.name"></span></p></template></div>`;
  const fetchMock = mockPaged(5);
  load();
  await win.femtocms.refresh();
  await win.femtocms.more(q("[data-femtocms]"));
  expect(qa("div.fcms-items > p.t").map((p) => p.textContent)).toEqual(["T0", "T1", "T2", "T3"]);
  const u = new URL(String((fetchMock.mock.calls.at(-1) as unknown[])[0]));
  expect(u.searchParams.get("offset")).toBe("2");
  expect(u.searchParams.get("expand")).toBe("author");
});

it("template: works on an entry page too, passes expand and preview, and can change the tab title", async () => {
  setPageUrl("https://lp.test/news.html?slug=winter-latte&preview=tok");
  document.title = "Cafe";
  document.body.innerHTML = `<div data-femtocms-entry="news" data-document-title><template>
    <article class="post"><h1 data-field="title"></h1><div class="b" data-field="body"></div><span data-field="author.name"></span></article>
  </template></div>`;
  const fetchMock = mockEntry(detail);
  load();
  await win.femtocms.refresh();
  const u = new URL(String((fetchMock.mock.calls.at(-1) as unknown[])[0]));
  expect(u.pathname).toBe("/api/news/winter-latte");
  expect(u.searchParams.get("preview")).toBe("tok");
  expect(u.searchParams.get("expand")).toBe("author");
  expect(q("article.post h1").textContent).toBe("<i>冬</i>のラテ");
  expect(q("article.post .b").innerHTML).toBe("<p><strong>md</strong></p>");
  expect(q("article.fcms-entry")).toBeNull();
  expect(document.title).toBe("<i>冬</i>のラテ | Cafe");
});

it("template: shows data-empty when the entry is not found", async () => {
  setPageUrl("https://lp.test/news.html?slug=nope");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-empty="ありません"><template><h1 data-field="title"></h1></template></div>`;
  mockEntry({ error: { code: "not_found" } }, 404);
  load();
  await win.femtocms.refresh();
  expect(q(".fcms-empty").textContent).toBe("ありません");
});

// ---- sort order, single ----

function mockRouter(route: (u: URL) => unknown) {
  const fn = vi.fn(async (url: string) => {
    const r = route(new URL(String(url)));
    return r instanceof Response ? r : Response.json(r);
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
it("on an error the element is left as it is (a loading indicator written inside stays), for a list and for an entry", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.body.innerHTML = `
    <div id="l" data-femtocms="news" data-empty="x"><p class="loading">読み込み中…</p></div>
    <div id="e" data-femtocms-entry="news" data-empty="x"><p class="loading">読み込み中…</p></div>
    <div id="ok" data-femtocms="ok"><p class="loading">読み込み中…</p></div>`;
  mockRouter((u) => (u.pathname === "/api/ok" ? { items: [entry()], total: 1 } : new Response("x", { status: 500 })));
  load();
  await win.femtocms.refresh();
  expect(q("#l .loading").textContent).toBe("読み込み中…");
  expect(q("#e .loading").textContent).toBe("読み込み中…");
  expect(q("#e .fcms-empty")).toBeNull();
  expect(q("#ok .loading")).toBeNull();
  expect(q("#ok .fcms-title").textContent).toBe("Hello");
});

it("data-sort changes the order, and load more reads in the same order; an invalid format falls back to the default and warns", async () => {
  setPageUrl("https://lp.test/");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  document.body.innerHTML = `
    <div id="a" data-femtocms="menu" data-sort="order,-price" data-limit="2" data-pager="more"></div>
    <div id="b" data-femtocms="news" data-sort="title; drop"></div>`;
  const fetchMock = mockPaged(5);
  load();
  await win.femtocms.refresh();
  await win.femtocms.more(q("#a"));
  const urls = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0])));
  const menu = urls.filter((u) => u.pathname === "/api/menu");
  expect(menu.every((u) => u.searchParams.get("sort") === "order,-price")).toBe(true);
  expect(menu.at(-1)!.searchParams.get("offset")).toBe("2");
  expect(urls.find((u) => u.pathname === "/api/news")!.searchParams.get("sort")).toBe("-publishedAt");
  expect(warn).toHaveBeenCalled();
});

it("single collection: without a slug, shows the collection's one entry", async () => {
  setPageUrl("https://lp.test/about.html");
  document.body.innerHTML = `<div data-femtocms-entry="about"><template><h1 data-field="title"></h1><span data-field="owner.name"></span></template></div>`;
  const fetchMock = mockRouter(() => entry({ slug: null, data: { title: "会社概要" } }));
  load();
  await win.femtocms.refresh();
  const u = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  expect(u.pathname).toBe("/api/about");
  expect(u.searchParams.get("expand")).toBe("owner");
  expect(q("h1").textContent).toBe("会社概要");
});

it("single collection on an article page (?slug=): asked again without the key, it shows its one entry; the address bar is left alone", async () => {
  setPageUrl("https://lp.test/news.html?slug=hello");
  document.body.innerHTML = `<header data-femtocms-entry="shop"><template><b data-field="title"></b></template></header>`;
  const fetchMock = mockRouter((u) => u.pathname === "/api/shop/hello"
    ? new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 })
    : entry({ slug: null, data: { title: "Cafe Femto" } }));
  load();
  await win.femtocms.refresh();
  const paths = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0])).pathname);
  expect([...new Set(paths)].sort()).toEqual(["/api/shop", "/api/shop/hello"]);
  expect(q("b").textContent).toBe("Cafe Femto");
  expect(win.location.search).toBe("?slug=hello");
});

it("a missing article whose keyless retry fails shows its empty state, as before the retry (not the loading text)", async () => {
  setPageUrl("https://lp.test/news.html?slug=nope");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.body.innerHTML = `<div id="e" data-femtocms-entry="news" data-empty="Not found"><p class="loading">Loading…</p></div>`;
  mockRouter((u) => u.pathname === "/api/news/nope"
    ? new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 })
    : new Response("busy", { status: 503 }));
  load();
  await win.femtocms.refresh();
  expect(q("#e .loading")).toBeNull();
  expect(q("#e").textContent).toContain("Not found");
});

// ---- Review findings ----

it("safety: even if json fields or lists contain entry-shaped data, html is not inserted as HTML", async () => {
  setPageUrl("https://lp.test/");
  const forged = { data: { x: "a" }, html: { x: "<img src=x onerror=alert(1)>" } };
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><span class="m" data-field="meta.x"></span><template data-each="rows"><span class="r" data-field="x"></span></template>
    <span class="a" data-field="author.body"></span><div class="own" data-field="body"></div></div>
  </template></div>`;
  mockItems([entry({
    data: { title: "A", body: "**b**", meta: forged, rows: [forged], author: { id: "e_000000000009", data: { body: "**x**" }, html: { body: "<b>x</b>" } } },
    html: { body: "<p><strong>b</strong></p>" },
  })]);
  load();
  await win.femtocms.refresh();
  expect(q(".m").textContent).toBe("a");
  expect(q(".m").innerHTML).not.toContain("<img");
  expect(q(".r").textContent).toBe("a");
  expect(q(".a").textContent).toBe("**x**");
  expect(q(".own").innerHTML).toBe("<p><strong>b</strong></p>");
  expect(document.querySelectorAll("img").length).toBe(0);
});

it("data-document-title: titles do not pile up on re-render, and the original is restored when not found", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.title = "Cafe";
  document.body.innerHTML = `<div data-femtocms-entry="news" data-document-title></div>`;
  mockRouter((u) => (u.pathname === "/api/news/a" ? entry({ data: { title: "A" } }) : u.pathname === "/api/news/b" ? entry({ data: { title: "B" } }) : new Response("{}", { status: 404 })));
  load();
  await win.femtocms.refresh();
  await win.femtocms.refresh();
  expect(document.title).toBe("A | Cafe");
  setPageUrl("https://lp.test/news.html?slug=b");
  await win.femtocms.refresh();
  expect(document.title).toBe("B | Cafe");
  setPageUrl("https://lp.test/news.html?slug=none");
  await win.femtocms.refresh();
  expect(document.title).toBe("Cafe");
});

it("safety: for references the server listed in expanded, their Markdown is inserted as HTML (also inside data-each)", async () => {
  setPageUrl("https://lp.test/");
  const forged = { data: { x: "a" }, html: { x: "<img src=x onerror=alert(1)>" } };
  document.body.innerHTML = `<div data-femtocms="news"><template>
    <div class="c"><div class="a" data-field="author.body"></div><span class="m" data-field="meta.x"></span>
    <template data-each="related"><div class="r" data-field="body"></div></template></div>
  </template></div>`;
  mockItems([entry({
    expanded: ["author", "related"],
    data: {
      title: "A", meta: forged,
      author: { id: "e_000000000009", data: { body: "**x**" }, html: { body: "<p><strong>x</strong></p>" } },
      related: [{ id: "e_000000000008", data: { body: "**y**" }, html: { body: "<p><strong>y</strong></p>" } }],
    },
  })]);
  load();
  await win.femtocms.refresh();
  expect(q(".a").innerHTML).toBe("<p><strong>x</strong></p>");
  expect(q(".r").innerHTML).toBe("<p><strong>y</strong></p>");
  expect(q(".m").textContent).toBe("a");
  expect(document.querySelectorAll("img").length).toBe(0);
});

// ---- server-rendered markup (data-femtocms-rendered) -------------------------------------------

const pagerFixture = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../spec/render/pager.json"), "utf8"));

it("a server-rendered pager list is not fetched again; its button loads page 2 at data-femtocms-offset", async () => {
  setPageUrl("https://lp.test/list.html");
  document.body.innerHTML = pagerFixture.expected;
  const fetchMock = mockPaged(5);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(qa("li.t").map((li) => li.textContent)).toEqual(["T0", "T1"]);
  q("button.fcms-more").click();
  await vi.waitFor(() => expect(qa("li.t").length).toBe(4));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=2&sort=-publishedAt&offset=2&fields=title&html=1", { credentials: "omit" });
  expect(qa("li.t").map((li) => li.textContent)).toEqual(["T0", "T1", "T2", "T3"]);
  // The kept template stays inert and last; the button is still there (4 of 5).
  const host = q("[data-femtocms]");
  expect(host.lastElementChild.tagName).toBe("TEMPLATE");
  expect(q("button.fcms-more")).not.toBeNull();
  q("button.fcms-more").click();
  await vi.waitFor(() => expect(qa("li.t").length).toBe(5));
  expect(q("button.fcms-more")).toBeNull();
});

/** A server-rendered pager list (offset, and more when there is a next page). */
function pagerHtml(attrs: string) {
  return `<div data-femtocms="news" data-limit="2" data-pager="more" data-femtocms-rendered="" ${attrs}><ul class="fcms-items"><li class="t">T0</li><li class="t">T1</li></ul>` +
    `<template><li class="t" data-field="title"></li></template></div>`;
}

/** Pages of 2 over `n` entries that answer `hasMore` only (no total). */
function mockHasMore(n: number) {
  const fn = vi.fn(async (url: string) => {
    const u = new URL(String(url));
    const limit = Number(u.searchParams.get("limit"));
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const items = [];
    for (let i = offset; i < Math.min(n, offset + limit); i++) items.push(entry({ id: `e_${String(i).padStart(12, "0")}`, slug: `s${i}`, data: { title: `T${i}` } }));
    return Response.json({ items, limit, offset, hasMore: offset + limit < n });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

it("new server HTML hydrates from data-femtocms-more", async () => {
  setPageUrl("https://lp.test/list.html");
  document.body.innerHTML = pagerHtml(`data-femtocms-offset="2" data-femtocms-more="1"`);
  const fetchMock = mockHasMore(3);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(q("button.fcms-more")).not.toBeNull();
  q("button.fcms-more").click();
  await vi.waitFor(() => expect(qa("li.t").length).toBe(3));
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=2&sort=-publishedAt&offset=2&fields=title&html=1", { credentials: "omit" });
  expect(q("button.fcms-more")).toBeNull();
});

it("a server-rendered list with only data-femtocms-offset gets no button", async () => {
  setPageUrl("https://lp.test/list.html");
  document.body.innerHTML = pagerHtml(`data-femtocms-offset="2"`);
  const fetchMock = mockHasMore(3);
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(q("button.fcms-more")).toBeNull();
});

it("a browser-rendered list follows hasMore", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="2" data-pager="more"></div>`;
  const fetchMock = mockHasMore(3);
  load();
  await win.femtocms.refresh();
  expect(titles()).toEqual(["T0", "T1"]);
  expect(q("button.fcms-more")).not.toBeNull();
  // No request asks for the number of matches.
  expect(fetchMock.mock.calls.every((c: unknown[]) => !String(c[0]).includes("total"))).toBe(true);
  await win.femtocms.more(q("[data-femtocms]"));
  expect(titles()).toEqual(["T0", "T1", "T2"]);
  expect(q("button.fcms-more")).toBeNull();
});

it("a server-rendered entry is left as it is (no request, title untouched)", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.title = "Hello | News";
  document.body.innerHTML = `<div data-femtocms-entry="news" data-document-title data-femtocms-rendered=""><article class="fcms-entry"><h1 class="fcms-title">Hello</h1></article></div>`;
  const fetchMock = mockEntry(entry());
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(document.title).toBe("Hello | News");
  expect(q("h1.fcms-title").textContent).toBe("Hello");
});

it("a rendered list without a pager and an unrendered list on the same page: only the unrendered one is fetched", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div id="a" data-femtocms="news" data-femtocms-rendered=""><ul class="fcms-list"><li>server</li></ul></div><div id="b" data-femtocms="works"></div>`;
  const fetchMock = mockItems([entry()]);
  load();
  await win.femtocms.refresh();
  // load() refreshes once by itself, so works may be fetched twice; news never is.
  const urls = fetchMock.mock.calls.map((c: unknown[]) => String(c[0]));
  expect(urls.length).toBeGreaterThan(0);
  expect(urls.every((u: string) => u.includes("/api/works?"))).toBe(true);
  expect(q("#a").textContent).toBe("server");
});

// ---- Lists nested in an entry: data-filter takes the entry's values ----

/** Answers by URL: an entry path gives `article`, a list query gives the items `lists` holds for its filter text. */
function mockByUrl(article: unknown, lists: Record<string, unknown[]>) {
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url);
    if (u.pathname !== "/api/news") return Response.json(article);
    const filter = [...u.searchParams].filter(([k]) => k.startsWith("filter[")).map(([k, v]) => `${k}=${v}`).join("&");
    const items = lists[filter] ?? [];
    return Response.json({ items, total: items.length });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const NESTED_ARTICLE = `<div data-femtocms-entry="news"><template><h1 data-field="title"></h1>` +
  `<div class="prev" data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}"><template><a data-href="/news/{slug}" data-field="title"></a></template></div>` +
  `<div class="rel" data-femtocms="news" data-limit="3" data-filter="category={category}&slug[ne]={slug}" data-empty="none"><template><li data-field="title"></li></template></div>` +
  `</template></div>`;

it("renders previous / related lists nested in an article with the article's values", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.body.innerHTML = NESTED_ARTICLE;
  const fetchMock = mockByUrl(entry({ data: { title: "Hello", category: "event" } }), {
    "filter[publishedAt][lt]=2026-11-26T00:00:00.000Z": [entry({ slug: "old", data: { title: "Old" } })],
    "filter[category]=event&filter[slug][ne]=a": [entry({ slug: "r", data: { title: "Rel" } })],
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  await vi.waitFor(() => expect(q(".rel li")?.textContent).toBe("Rel"));
  expect(q(".prev a").getAttribute("href")).toBe("/news/old");
  expect(fetchMock).toHaveBeenCalledWith(
    "https://cms.test/api/news?limit=1&sort=-publishedAt&filter%5BpublishedAt%5D%5Blt%5D=2026-11-26T00%3A00%3A00.000Z&fields=slug%2Ctitle&html=1", { credentials: "omit" });
  // The script also refreshes once by itself on load, so each URL may be asked more than once; these are all of them.
  expect(new Set(fetchMock.mock.calls.map((c) => c[0])).size).toBe(3);
  expect(warn).not.toHaveBeenCalled();
});

it("a second refresh() renders the nested lists again with the entry, without the outside-entry warning", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.body.innerHTML = NESTED_ARTICLE;
  const fetchMock = mockByUrl(entry({ data: { title: "Hello", category: "event" } }), {
    "filter[category]=event&filter[slug][ne]=a": [entry({ slug: "r", data: { title: "Rel" } })],
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  await vi.waitFor(() => expect(q(".rel li")?.textContent).toBe("Rel"));
  const before = fetchMock.mock.calls.length;
  await win.femtocms.refresh();
  await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 3));
  await vi.waitFor(() => expect(q(".rel li")?.textContent).toBe("Rel"));
  expect(warn).not.toHaveBeenCalled();
});

it("a nested list whose value is missing renders empty without fetching", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.body.innerHTML = NESTED_ARTICLE;
  const fetchMock = mockByUrl(entry({ publishedAt: null, data: { title: "Draft" } }), {});
  load();
  await win.femtocms.refresh();
  await vi.waitFor(() => expect(q(".rel .fcms-empty")?.textContent).toBe("none"));
  expect(fetchMock.mock.calls.every((c) => new URL(c[0]).pathname === "/api/news/a")).toBe(true);
  expect(q(".prev").children.length).toBe(0);
});

it("load more on a server-rendered nested list keeps the resolved filter", async () => {
  const fx = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../spec/render/nested-pager.json"), "utf8"));
  setPageUrl(fx.env.pageUrl);
  document.body.innerHTML = fx.expected;
  const fetchMock = vi.fn(async () => Response.json({ items: [entry({ slug: "c", data: { title: "C" } })], total: 3 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  q("button.fcms-more").click();
  await vi.waitFor(() => expect(qa("[data-femtocms] li").length).toBe(3));
  expect(warn).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledWith("https://cms.test/api/news?limit=2&sort=-publishedAt&offset=2&filter%5Bcategory%5D=event&fields=title&html=1", { credentials: "omit" });
});

it("server-rendered nested lists are left alone: no request, no warning", async () => {
  const fx = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../spec/render/nested-prev-next.json"), "utf8"));
  setPageUrl(fx.env.pageUrl);
  document.body.innerHTML = fx.expected;
  const fetchMock = mockItems([]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(q(".prev").getAttribute("href")).toBe("/news/older");
});

it("a server-rendered nested pager list whose recorded filter cannot be read never asks with the raw placeholders", async () => {
  const fx = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../spec/render/nested-pager.json"), "utf8"));
  setPageUrl(fx.env.pageUrl);
  document.body.innerHTML = fx.expected.replace(/data-femtocms-filter="[^"]*"/, 'data-femtocms-filter="not json"');
  const fetchMock = mockItems([]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  q("button.fcms-more").click();
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).not.toHaveBeenCalled();
});

it("a server-rendered nested pager list that came out empty is left alone without a warning", async () => {
  setPageUrl("https://lp.test/news.html?slug=a");
  document.body.innerHTML = `<div data-femtocms-entry="news" data-femtocms-rendered=""><div data-femtocms="news" data-pager="more" data-filter="category={category}" data-femtocms-rendered=""></div></div>`;
  const fetchMock = mockItems([]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("shared fixture nested-prev-next.json: embed.js renders the same markup as the server renderers", async () => {
  const fx = renderFixture("nested-prev-next.json");
  // embed.js has no route: the article page reads ?slug= instead of the fixture's path-style route.
  setPageUrl("https://lp.test/news.html?slug=hello");
  document.body.innerHTML = fx.html;
  const asked = new Set<string>();
  globalThis.fetch = vi.fn(async (url: string) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    asked.add(key);
    if (!(key in fx.data)) throw new Error(`fixture has no data for ${key}`);
    return Response.json(fx.data[key]);
  }) as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  // Markers differ by design: the server marks what it rendered, the browser does not.
  const comparable = (html: string) => normalizeMarkup(html.replace(/ data-femtocms-(rendered|filter)="[^"]*"/g, ""));
  await vi.waitFor(() => expect(comparable(document.body.innerHTML)).toBe(comparable(fx.expected)));
  expect([...asked].sort()).toEqual(Object.keys(fx.data).sort());
  expect(warn).not.toHaveBeenCalled();
});

it("shared fixture date-format-template.json: embed.js formats dates as the server renderers do", async () => {
  // The fixture names its zone, so the result does not depend on the zone of the machine running the test.
  const fx = renderFixture("date-format-template.json");
  document.body.innerHTML = fx.html;
  globalThis.fetch = vi.fn(async (url: string) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    if (!(key in fx.data)) throw new Error(`fixture has no data for ${key}`);
    return Response.json(fx.data[key]);
  }) as unknown as typeof fetch;
  load();
  await win.femtocms.refresh();
  const comparable = (html: string) => normalizeMarkup(html.replace(/ data-femtocms-rendered="[^"]*"/g, ""));
  await vi.waitFor(() => expect(comparable(document.body.innerHTML)).toBe(comparable(fx.expected)));
});

it("shared fixture number-format-template.json: embed.js formats numbers as the server renderers do, without warnings", async () => {
  const fx = renderFixture("number-format-template.json");
  document.body.innerHTML = fx.html;
  globalThis.fetch = vi.fn(async (url: string) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    if (!(key in fx.data)) throw new Error(`fixture has no data for ${key}`);
    return Response.json(fx.data[key]);
  }) as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  const comparable = (html: string) => normalizeMarkup(html.replace(/ data-femtocms-rendered="[^"]*"/g, ""));
  await vi.waitFor(() => expect(comparable(document.body.innerHTML)).toBe(comparable(fx.expected)));
  expect(warn).not.toHaveBeenCalled();
});

it("an unknown data-number-format warns on the console once and leaves the number", async () => {
  document.body.innerHTML = `<div data-femtocms="products" data-number-format="bytes"><template><li><span data-field="price"></span><span data-field="weight"></span></li></template></div>`;
  globalThis.fetch = vi.fn(async () => Response.json({ items: [entry({ data: { price: 9570, weight: 1500 } }), entry({ id: "e_000000000002", data: { price: 1, weight: 2 } })], total: 2 })) as unknown as typeof fetch;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  load();
  await win.femtocms.refresh();
  await vi.waitFor(() => expect(document.querySelectorAll("li").length).toBe(2));
  expect([...document.querySelectorAll("span")].map((s) => s.textContent)).toEqual(["9570", "1500", "1", "2"]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0].slice(1).join(" "))).toContain("ignored data-number-format: bytes");
});

it("more: the appended entries use the element's data-number-format too", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="products" data-limit="2" data-pager="more" data-locale="en" data-number-format="number"><template><li data-field="price"></li></template></div>`;
  globalThis.fetch = vi.fn(async (url: string) => {
    const offset = Number(new URL(String(url)).searchParams.get("offset") ?? 0);
    const items = [0, 1].map((i) => entry({ id: `e_${String(offset + i).padStart(12, "0")}`, data: { price: (offset + i + 1) * 1000 } }));
    return Response.json({ items, hasMore: offset + 2 < 4 });
  }) as unknown as typeof fetch;
  load();
  await win.femtocms.refresh();
  await win.femtocms.more(document.querySelector("[data-femtocms]"));
  expect([...document.querySelectorAll("li")].map((n: any) => n.textContent)).toEqual(["1,000", "2,000", "3,000", "4,000"]);
});

// ---- one request per list ---------------------------------------------------------------------------------------

/** An API whose pages hold at most `per` items whatever the limit, with hasMore and nextOffset; `n` entries in all. */
function mockPages(per: number, n = 1000) {
  const fn = vi.fn(async (url: string) => {
    const u = new URL(String(url));
    const limit = Number(u.searchParams.get("limit"));
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const items = [];
    for (let i = offset; i < Math.min(n, offset + Math.min(limit, per)); i++) items.push(entry({ id: `e_${String(i).padStart(12, "0")}`, slug: `s${i}`, data: { title: `T${i}` } }));
    const hasMore = offset + items.length < n;
    return Response.json({ items, limit, offset, hasMore, ...(hasMore ? { nextOffset: offset + items.length } : {}) });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const asked = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => {
  const u = new URL(String(c[0]));
  return `limit=${u.searchParams.get("limit")}&offset=${u.searchParams.get("offset") ?? ""}`;
});
const shownTitles = () => qa(".fcms-title").map((e) => e.textContent);
/** Loads the script (which renders once by itself), then counts only the requests of one more render. */
async function renderAlone(fn: { mockClear(): void }) {
  load();
  await win.femtocms.refresh();
  fn.mockClear();
  await win.femtocms.refresh();
}

it("a list makes one request", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="5"></div>`;
  const fetchMock = mockPages(3);
  await renderAlone(fetchMock);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(shownTitles()).toEqual(["T0", "T1", "T2"]);
});

it("load more continues after the first page", async () => {
  setPageUrl("https://lp.test/");
  document.body.innerHTML = `<div data-femtocms="news" data-limit="5" data-pager="more"></div>`;
  const fetchMock = mockPages(5, 12);
  await renderAlone(fetchMock);
  expect(shownTitles()).toEqual(["T0", "T1", "T2", "T3", "T4"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await win.femtocms.more(q("[data-femtocms]"));
  expect(asked(fetchMock).slice(1)).toEqual(["limit=5&offset=5"]);
  expect(shownTitles()).toEqual(["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9"]);
  await win.femtocms.more(q("[data-femtocms]"));
  expect(shownTitles()).toEqual(Array.from({ length: 12 }, (_, i) => `T${i}`));
  expect(q("button.fcms-more")).toBeNull();
});
