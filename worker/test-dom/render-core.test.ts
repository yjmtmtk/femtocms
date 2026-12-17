// @vitest-environment node
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { humanBytes } from "../../cli/src/commands/content";
import { createRenderer, sizeLabel } from "../src/render/core.js";

function setup(filter: string) {
  const win = new Window({ url: "https://lp.test/" });
  const doc = win.document as any;
  doc.body.innerHTML = `<div data-femtocms="news"></div>`;
  const el = doc.body.firstElementChild;
  el.setAttribute("data-filter", filter);
  const warn = vi.fn();
  return { el, warn, r: createRenderer({ document: doc, warn }) };
}

const ENTRY = {
  id: "e_aaaaaaaaaaaa", slug: "a&b=c", status: "published", publishedAt: "2026-12-01T00:00:00.000Z",
  data: { title: "T", category: "お知らせ x", tags: ["a", "b"], none: null, obj: { a: 1 } },
};

describe("hasMore", () => {
  it("hasMore prefers hasMore, falls back to total", () => {
    const { r } = setup("");
    expect(r.hasMore({ hasMore: true }, 2)).toBe(true);
    expect(r.hasMore({ hasMore: false, total: 9 }, 2)).toBe(false);
    expect(r.hasMore({ total: 5 }, 2)).toBe(true);
    expect(r.hasMore({ total: 2 }, 2)).toBe(false);
    expect(r.hasMore({}, 2)).toBe(false);
  });
});

describe("filter placeholders (nested lists)", () => {
  it("a nested list's filter takes the entry's values, one parameter per part, encoded once", () => {
    const { el, r } = setup("publishedAt[lt]={publishedAt}&category={category}&slug[ne]={slug}");
    const req = r.listRequest(el, ENTRY)!;
    expect(req.empty).toBe(false);
    expect(req.filter).toEqual([
      ["filter[publishedAt][lt]", "2026-12-01T00:00:00.000Z"], ["filter[category]", "お知らせ x"], ["filter[slug][ne]", "a&b=c"],
    ]);
    const search = r.requestSearch(req);
    expect(search.getAll("filter[slug][ne]")).toEqual(["a&b=c"]);
    expect(search.toString()).toContain("filter%5Bslug%5D%5Bne%5D=a%26b%3Dc");
  });

  it("an array value joins with commas for in", () => {
    const { el, r } = setup("tags[in]={tags}");
    expect(r.listRequest(el, ENTRY)!.filter).toEqual([["filter[tags][in]", "a,b"]]);
  });

  it("a missing, null, empty or object value makes the list empty", () => {
    for (const f of ["category={missing}", "x={none}", "x={obj}", "slug[ne]={slug}&c={category}&d={nope}"]) {
      const { el, r } = setup(f);
      expect(r.listRequest(el, ENTRY)!.empty, f).toBe(true);
    }
    const { el, r } = setup("publishedAt[lt]={publishedAt}");
    expect(r.listRequest(el, { ...ENTRY, publishedAt: null })!.empty).toBe(true);
    const e = setup("category={category}");
    expect(e.r.listRequest(e.el, { ...ENTRY, data: { category: "" } })!.empty).toBe(true);
  });

  it("placeholders without an entry warn and make the list empty", () => {
    const { el, r, warn } = setup("publishedAt[lt]={publishedAt}");
    expect(r.listRequest(el)!.empty).toBe(true);
    expect(warn).toHaveBeenCalledWith("filter placeholders need an entry embed around the list");
  });

  it("a placeholder in a part's name is ignored like any malformed part", () => {
    const { el, r, warn } = setup("{x}=1&category=menu");
    const req = r.listRequest(el, ENTRY)!;
    expect(req.filter).toEqual([["filter[category]", "menu"]]);
    expect(req.empty).toBe(false);
    expect(warn).toHaveBeenCalledWith("ignored data-filter part: {x}=1");
  });

  it("a list without placeholders keeps its filter as written", () => {
    const { el, r } = setup("category=menu&price[gte]=1000& bad part &x=");
    const req = r.listRequest(el)!;
    expect(req.empty).toBe(false);
    expect(r.requestSearch(req).toString()).toBe(
      "limit=5&sort=-publishedAt&filter%5Bcategory%5D=menu&filter%5Bprice%5D%5Bgte%5D=1000&filter%5Bx%5D=&fields=publishedAt%2Ctitle&html=1",
    );
  });

  it("a dotted placeholder in a nested list's filter adds the reference to the entry's expand, like data-href", () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    doc.body.innerHTML = `<article data-femtocms-entry="news"><template><h1 data-field="title"></h1>`
      + `<div data-femtocms="news" data-filter="author.id={author.id}&slug[ne]={slug}"></div></template></article>`;
    const r = createRenderer({ document: doc, warn: vi.fn() });
    expect(r.entryRequest(doc.body.firstElementChild, "x")!.expand).toEqual(["author"]);
  });
});

describe("data-date-format", () => {
  // One <time> per format, filled from an entry published at iso, rendered in timeZone (the server default is UTC).
  function dates(iso: string, formats: string[], attrs = 'data-locale="en"', timeZone = "UTC") {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const times = formats.map((f) => `<time data-field="publishedAt" data-date-format="${f}"></time>`).join("");
    doc.body.innerHTML = `<div data-femtocms="news" ${attrs}><template><li>${times}</li></template></div>`;
    const warn = vi.fn();
    createRenderer({ document: doc, warn, timeZone }).renderList(doc.body.firstElementChild, [{ ...ENTRY, publishedAt: iso }]);
    const text = [...doc.querySelectorAll("time")].map((t: any) => t.textContent);
    return { text, warn, datetime: doc.querySelector("time").getAttribute("datetime") };
  }

  it("each token, padded and not", () => {
    const { text, datetime } = dates("2026-03-04T05:06:00.000Z", ["yyyy", "MM", "M", "dd", "d", "HH", "H", "mm", "E"]);
    expect(text).toEqual(["2026", "03", "3", "04", "4", "05", "5", "06", "Wed"]);
    expect(datetime).toBe("2026-03-04T05:06:00.000Z");
  });

  it("two-digit values and the 24-hour clock", () => {
    expect(dates("2026-11-21T23:59:00.000Z", ["yyyy/MM/dd HH:mm", "M/d H:mm"]).text).toEqual(["2026/11/21 23:59", "11/21 23:59"]);
  });

  it("midnight is hour 0, not 24", () => {
    expect(dates("2026-11-01T00:05:00.000Z", ["HH:mm", "H"]).text).toEqual(["00:05", "0"]);
  });

  it("an hour of 24 from an older engine is read as 0", () => {
    const real = Intl.DateTimeFormat.prototype.formatToParts;
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockImplementation(function (this: Intl.DateTimeFormat, d) {
      return real.call(this, d).map((p) => (p.type === "hour" ? { ...p, value: "24" } : p));
    });
    try {
      expect(dates("2026-11-01T00:05:00.000Z", ["HH:mm"]).text).toEqual(["00:05"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("the weekday is in the locale, other characters are kept, and only the listed tokens are replaced", () => {
    const ja = dates("2026-11-01T09:05:00.000Z", ["M月d日（E）", "yy y m D Y h"], 'data-locale="ja"');
    expect(ja.text).toEqual(["11月1日（日）", "yy y m D Y h"]);
  });

  it("the time zone applies to every token", () => {
    const { text } = dates("2026-12-31T15:30:00.000Z", ["yyyy.MM.dd E HH:mm"], 'data-locale="en" data-time-zone="Asia/Tokyo"');
    expect(text).toEqual(["2027.01.01 Fri 00:30"]);
  });

  it("an empty format is the default date text", () => {
    const iso = "2026-11-26T20:00:00.000Z";
    expect(dates(iso, [""]).text).toEqual([new Date(iso).toLocaleDateString("en", { timeZone: "UTC" })]);
  });

  it("an unknown zone warns as before and formats without it", () => {
    const { text, warn } = dates("2026-11-26T20:00:00.000Z", ["yyyy"], 'data-locale="en" data-time-zone="Nowhere/City"');
    expect(text).toEqual(["2026"]);
    expect(warn).toHaveBeenCalledWith("ignored data-time-zone: Nowhere/City");
  });

  it("a calendar or numbering system in the locale does not change the digits", () => {
    expect(dates("2026-11-01T09:05:00.000Z", ["yyyy.MM.dd"], 'data-locale="ja-JP-u-ca-japanese"').text).toEqual(["2026.11.01"]);
    expect(dates("2026-11-01T09:05:00.000Z", ["yyyy.MM.dd"], 'data-locale="ar-EG"').text).toEqual(["2026.11.01"]);
  });
});

describe("date formatting: formatters, fallbacks and warnings", () => {
  const RealDTF = Intl.DateTimeFormat;

  // count items, each with one <time> per format ("" = the default date text), rendered by one renderer.
  function render(count: number, formats: string[], attrs: string, iso = "2026-11-26T05:00:00.000Z") {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const times = formats.map((f) => `<time data-field="publishedAt" data-date-format="${f}"></time>`).join("");
    doc.body.innerHTML = `<div data-femtocms="news" ${attrs}><template><li>${times}</li></template></div>`;
    const warn = vi.fn();
    const items = Array.from({ length: count }, (_, i) => ({ ...ENTRY, id: `e_${String(i).padStart(12, "0")}`, publishedAt: iso }));
    createRenderer({ document: doc, warn, timeZone: "UTC" }).renderList(doc.body.firstElementChild, items);
    return { text: [...doc.querySelectorAll("time")].map((t: any) => t.textContent), warn };
  }

  // Replaces Intl.DateTimeFormat for one call of fn, counting constructions and their options.
  function withDateTimeFormat<T>(construct: (args: any[]) => object, fn: () => T): T {
    const Real = Intl.DateTimeFormat;
    (Intl as any).DateTimeFormat = new Proxy(Real, { construct: (_t, args) => construct(args) });
    try {
      return fn();
    } finally {
      (Intl as any).DateTimeFormat = Real;
    }
  }

  it("one formatter per locale and zone serves every date of a renderer", () => {
    const calls: any[][] = [];
    const { text } = withDateTimeFormat(
      (args) => (calls.push(args), Reflect.construct(RealDTF, args)),
      () => render(50, ["yyyy.MM.dd", "HH:mm"], 'data-locale="ja" data-time-zone="Asia/Tokyo"'),
    );
    expect(text.slice(0, 2)).toEqual(["2026.11.26", "14:00"]);
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  it("asks for the 24-hour clock with hour12: false (older engines ignore hourCycle)", () => {
    const opts: any[] = [];
    withDateTimeFormat((args) => (opts.push(args[1]), Reflect.construct(RealDTF, args)), () => render(1, ["H"], 'data-locale="en"'));
    expect(opts[0].hour12).toBe(false);
    expect(opts[0].hourCycle).toBeUndefined();
  });

  it("an invalid locale keeps a valid zone and does not blame it", () => {
    const iso = "2026-11-26T05:00:00.000Z"; // the 25th in Los Angeles, the 26th in UTC and Tokyo
    const { text, warn } = render(1, ["yyyy.MM.dd", ""], 'data-locale="en_US" data-time-zone="America/Los_Angeles"', iso);
    expect(text).toEqual(["2026.11.25", new Date(iso).toLocaleDateString(undefined, { timeZone: "America/Los_Angeles" })]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("an unknown zone warns once per renderer, not once per date", () => {
    const { text, warn } = render(3, ["yyyy", ""], 'data-locale="en" data-time-zone="Nowhere/City"');
    expect(text[0]).toBe("2026");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("ignored data-time-zone: Nowhere/City");
  });

  it("the default date text is what toLocaleDateString gives", () => {
    const iso = "2026-11-26T20:00:00.000Z";
    for (const [locale, zone] of [["ja", "Asia/Tokyo"], ["en-US", "UTC"], ["de", "Europe/Berlin"], ["", "UTC"]]) {
      const { text } = render(2, [""], `data-locale="${locale}" data-time-zone="${zone}"`, iso);
      expect(text).toEqual(Array(2).fill(new Date(iso).toLocaleDateString(locale || undefined, { timeZone: zone })));
    }
  });

  it("without formatToParts, or with a part missing, a format falls back to the default date text", () => {
    const iso = "2026-11-26T05:00:00.000Z";
    const plain = new Date(iso).toLocaleDateString("en", { timeZone: "UTC" });
    const missing = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockReturnValue([{ type: "year", value: "2026" }]);
    try {
      expect(render(1, ["yyyy.MM.dd E"], 'data-locale="en"', iso).text).toEqual([plain]);
    } finally {
      missing.mockRestore();
    }
    const real = Intl.DateTimeFormat.prototype.formatToParts;
    (Intl.DateTimeFormat.prototype as any).formatToParts = undefined;
    try {
      expect(render(1, ["yyyy.MM.dd"], 'data-locale="en"', iso).text).toEqual([plain]);
    } finally {
      Intl.DateTimeFormat.prototype.formatToParts = real;
    }
  });

  it("when no formatter can be made at all, the date still renders and nothing throws", () => {
    const iso = "2026-11-26T05:00:00.000Z";
    const { text } = withDateTimeFormat(() => { throw new RangeError("no Intl"); }, () => render(1, ["yyyy", ""], 'data-locale="en"', iso));
    expect(text).toEqual([new Date(iso).toLocaleDateString(), new Date(iso).toLocaleDateString()]);
  });
});

describe("data-number-format", () => {
  // count items, each with one <span> per format ("" = not set), rendered by one renderer; the item's data is `data`.
  function render(formats: string[], attrs: string, data: object = { price: 9570 }, count = 1, field = "price") {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const spans = formats.map((f) => `<span data-field="${field}" data-number-format="${f}"></span>`).join("");
    doc.body.innerHTML = `<div data-femtocms="products" ${attrs}><template><li>${spans}</li></template></div>`;
    const warn = vi.fn();
    const items = Array.from({ length: count }, (_, i) => ({ ...ENTRY, id: `e_${String(i).padStart(12, "0")}`, data }));
    createRenderer({ document: doc, warn }).renderList(doc.body.firstElementChild, items);
    return { text: [...doc.querySelectorAll("span")].map((t: any) => t.textContent), warn };
  }

  it("number groups the digits and currency:<code> uses the currency, both in the locale", () => {
    expect(render(["number", "currency:JPY", ""], 'data-locale="ja"').text).toEqual(["9,570", "￥9,570", "9570"]);
    expect(render(["number", "currency:USD", "currency:JPY"], 'data-locale="en-US"').text).toEqual(["9,570", "$9,570.00", "¥9,570"]);
    expect(render(["number"], 'data-locale="de"').text).toEqual(["9.570"]);
  });

  it("the text is what Intl.NumberFormat gives, fractions included", () => {
    const { text } = render(["number", "currency:EUR"], 'data-locale="en"', { price: 1234.5678 });
    expect(text).toEqual([new Intl.NumberFormat("en").format(1234.5678), new Intl.NumberFormat("en", { style: "currency", currency: "EUR" }).format(1234.5678)]);
  });

  it("only a JSON number changes: a string of digits, an array and a file size stay as they are", () => {
    expect(render(["number"], 'data-locale="en"', { price: "9570" }).text).toEqual(["9570"]);
    expect(render(["number"], 'data-locale="en"', { price: [1000, 2000] }).text).toEqual(["1000, 2000"]);
    const file = { url: "https://cms.test/media/m_aaaaaaaaaaaa/a.pdf?v=1", filename: "a.pdf", size: 1536 };
    expect(render(["number"], 'data-locale="en"', { file }, 1, "file.size").text).toEqual(["1.5 KB"]);
  });

  it("an unknown value leaves the number and warns once per value, however many numbers use it", () => {
    const bad = ["bytes", "currency", "currency:", "currency:JP", "Number", " number"];
    const { text, warn } = render(bad.concat(["bytes", "number"]), 'data-locale="en"', { price: 9570 }, 3);
    expect(text.slice(0, 8)).toEqual(["9570", "9570", "9570", "9570", "9570", "9570", "9570", "9,570"]);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(bad.map((v) => "ignored data-number-format: " + v));
  });

  it("the code is passed to Intl as written: lowercase works, and any three letters are accepted without a warning", () => {
    const { text, warn } = render(["currency:jpy", "currency:XYZ", "currency:YEN"], 'data-locale="ja"');
    expect(text).toEqual(["￥9,570", new Intl.NumberFormat("ja", { style: "currency", currency: "XYZ" }).format(9570), new Intl.NumberFormat("ja", { style: "currency", currency: "YEN" }).format(9570)]);
    expect(text[2]).toContain("YEN");
    expect(warn).not.toHaveBeenCalled();
  });

  it("an invalid locale falls back to the runtime's without a warning", () => {
    const { text, warn } = render(["number"], 'data-locale="en_US"', { price: 9570 });
    expect(text).toEqual([new Intl.NumberFormat().format(9570)]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("one formatter per format and locale serves every number of a renderer", () => {
    const Real = Intl.NumberFormat;
    let calls = 0;
    (Intl as any).NumberFormat = new Proxy(Real, { construct: (_t, args) => (calls++, Reflect.construct(Real, args)) });
    try {
      const { text } = render(["number", "currency:JPY"], 'data-locale="ja"', { price: 9570 }, 50);
      expect(text.slice(0, 2)).toEqual(["9,570", "￥9,570"]);
    } finally {
      (Intl as any).NumberFormat = Real;
    }
    expect(calls).toBe(2);
  });

  it("the built-in markup of an entry uses the article's format", () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    doc.body.innerHTML = '<article data-femtocms-entry="products" data-locale="ja" data-number-format="currency:JPY" data-fields="title,price"></article>';
    const el = doc.body.firstElementChild;
    createRenderer({ document: doc }).renderEntry(el, { ...ENTRY, data: { title: "T", price: 9570 }, html: {} });
    expect(el.querySelector(".fcms-field-price").textContent).toBe("￥9,570");
  });
});

describe("media values", () => {
  it("sizeLabel matches humanBytes", () => {
    for (const n of [0, 1023, 1536, 8800000, 3 * 1024 ** 3, 1048575, 1073741823]) expect(sizeLabel(n), String(n)).toBe(humanBytes(n));
    expect(sizeLabel(1536)).toBe("1.5 KB");
  });

  it("media without mimeType counts as an image", () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const r = createRenderer({ document: doc });
    const media = (over: object) => ({ url: "https://cms.test/media/m_aaaaaaaaaaaa/a.bin?v=1", filename: "a.bin", ...over });
    const imgs = (cover: object) => {
      doc.body.innerHTML = '<article data-femtocms-entry="n"><template><img data-field="cover"></template></article>';
      const el = doc.body.firstElementChild;
      r.renderEntry(el, { id: "e_aaaaaaaaaaaa", slug: "a", status: "published", data: { cover }, html: {} });
      return el.querySelectorAll("img").length;
    };
    expect(imgs(media({}))).toBe(1);
    expect(imgs(media({ mimeType: "image/png" }))).toBe(1);
    expect(imgs(media({ mimeType: "application/pdf" }))).toBe(0);
    expect(imgs(media({ mimeType: 5 }))).toBe(1);
  });
});

describe("Markdown as HTML (html=1)", () => {
  it("a template reads HTML for a Markdown field absent from data", () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const r = createRenderer({ document: doc });
    doc.body.innerHTML = '<article data-femtocms-entry="n"><template>'
      + '<div class="b" data-field="body"></div><p class="if" data-if="body">has</p><p class="not" data-if="!body">none</p>'
      + '<div class="j" data-field="extra.body"></div></template></article>';
    const el = doc.body.firstElementChild;
    // extra is a json value shaped like an entry: untrusted, so its html stays out.
    const extra = { id: "e_bbbbbbbbbbbb", data: {}, html: { body: "<b>x</b>" } };
    r.renderEntry(el, r.trust({ id: "e_aaaaaaaaaaaa", slug: "a", status: "published", data: { extra }, html: { body: "<p><strong>b</strong></p>" } }));
    expect(el.querySelector(".b").innerHTML).toBe("<p><strong>b</strong></p>");
    expect(el.querySelector(".if")).not.toBeNull();
    expect(el.querySelector(".not")).toBeNull();
    expect(el.querySelector(".j").innerHTML).toBe("");
    expect(el.querySelector("b")).toBeNull();
  });

  it("the default entry markup shows a Markdown field that comes only as HTML", () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    const r = createRenderer({ document: doc });
    doc.body.innerHTML = '<article data-femtocms-entry="n"></article>';
    const el = doc.body.firstElementChild;
    r.renderEntry(el, r.trust({ id: "e_aaaaaaaaaaaa", slug: "a", status: "published", data: { title: "T" }, html: { body: "<p>hi</p>" } }));
    expect(el.querySelector("div.fcms-body.fcms-field-body").innerHTML).toBe("<p>hi</p>");
  });
});

describe("requests", () => {
  it("requests carry html=1 for lists and entries", () => {
    const r = createRenderer({ document: null });
    expect(r.requestKey({ kind: "list", collection: "news", limit: 5, sort: "-publishedAt", filter: [], fields: ["title"], expand: [], pager: "", empty: false }))
      .toBe("/api/news?limit=5&sort=-publishedAt&fields=title&html=1");
    expect(r.requestKey({ kind: "list", collection: "news", limit: 5, sort: "-publishedAt", filter: [], fields: ["author"], expand: ["author"], pager: "", empty: false }))
      .toBe("/api/news?limit=5&sort=-publishedAt&fields=author&expand=author&html=1");
    expect(r.requestKey({ kind: "entry", collection: "news", key: "a", expand: [] })).toBe("/api/news/a?html=1");
    expect(r.requestKey({ kind: "entry", collection: "site", key: "", expand: [] })).toBe("/api/site?limit=1&html=1");
  });
});

describe("fields: a list asks only for what its markup reads", () => {
  // The query the first embed element of `body` sends (scope: the entry around a nested list).
  function asked(body: string, scope?: unknown) {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    doc.body.innerHTML = body;
    const el = doc.body.firstElementChild;
    const r = createRenderer({ document: doc, warn: vi.fn() });
    const req = el.hasAttribute("data-femtocms") ? r.listRequest(el, scope)! : r.entryRequest(el, "a")!;
    return { req, search: r.requestSearch(req), key: r.requestKey(req) };
  }

  it("a title-and-date list template asks for those two, sorted, before html=1", () => {
    const { key, req } = asked('<div data-femtocms="news"><template><li><a data-href="/news/{slug}">'
      + '<span data-field="title"></span><time data-field="publishedAt"></time></a></li></template></div>');
    expect(req.kind === "list" && req.fields).toEqual(["publishedAt", "slug", "title"]);
    expect(key).toBe("/api/news?limit=5&sort=-publishedAt&fields=publishedAt%2Cslug%2Ctitle&html=1");
  });

  it("a hidden body field is still asked for (and comes as HTML with html=1)", () => {
    const { search } = asked('<div data-femtocms="news"><template><li><span data-field="title"></span>'
      + '<div hidden data-field="body"></div></li></template></div>');
    expect(search.get("fields")).toBe("body,title");
    expect(search.get("html")).toBe("1");
  });

  it("data-if, data-class, data-href and data-filter placeholders, and reference paths, name their top-level field", () => {
    const { search } = asked('<div data-femtocms="news"><template><li data-class="category soldOut">'
      + '<p data-if="!lead">x</p><p data-if="price.amount">y</p>'
      + '<a data-href="/p?c={category}&k={kind}&a={author.slug}"><span data-field="author.name"></span></a>'
      + '<div data-femtocms="news" data-filter="tag={tag}"></div></li></template></div>');
    expect(search.get("fields")).toBe("author,category,kind,lead,price,soldOut,tag");
    expect(search.get("expand")).toBe("author,price");
  });

  it("data-each asks for the list field; names inside it are the item's, and a nested list's template is its own", () => {
    const { search } = asked('<div data-femtocms="news"><template><li><span data-field="title"></span>'
      + '<ul><template data-each="photos"><li><img data-field="."><span data-field="caption"></span></li></template></ul>'
      + '<div data-femtocms="other"><template><b data-field="inner"></b></template></div></li></template></div>');
    expect(search.get("fields")).toBe("photos,title");
  });

  it("a template that reads only built-ins asks for those names, and one that reads nothing asks for no field", () => {
    expect(asked('<div data-femtocms="news"><template><li><a data-href="/n/{slug}"><time data-field="publishedAt"></time></a></li></template></div>')
      .search.get("fields")).toBe("publishedAt,slug");
    const none = asked('<div data-femtocms="news"><template><li>static</li></template></div>');
    expect(none.search.get("fields")).toBe("");
    expect(none.key).toBe("/api/news?limit=5&sort=-publishedAt&fields=&html=1");
  });

  it("the built-in list asks for data-fields (default publishedAt,title) and the names in its data-href", () => {
    expect(asked('<div data-femtocms="news"></div>').search.get("fields")).toBe("publishedAt,title");
    expect(asked('<div data-femtocms="news" data-fields="title, cover ,body" data-href="/n?s={slug}&c={category}"></div>')
      .search.get("fields")).toBe("body,category,cover,slug,title");
  });

  it("the built-in list expands a reference its data-href reads through, as a template's data-href does", () => {
    const builtIn = asked('<div data-femtocms="news" data-href="/authors/{author.slug}"></div>');
    expect(builtIn.key).toBe("/api/news?limit=5&sort=-publishedAt&fields=author%2CpublishedAt%2Ctitle&expand=author&html=1");
    const templated = asked('<div data-femtocms="news"><template><li><a data-href="/authors/{author.slug}">'
      + '<time data-field="publishedAt"></time><span data-field="title"></span></a></li></template></div>');
    expect(templated.key).toBe(builtIn.key);
  });

  it("the built-in list does not expand a plain data-href placeholder or a data-fields name", () => {
    expect(asked('<div data-femtocms="news" data-href="/news/{slug}"></div>').search.has("expand")).toBe(false);
    expect(asked('<div data-femtocms="news" data-fields="title,author" data-href="/n/{author}"></div>').search.has("expand")).toBe(false);
  });

  it("the order of the query: limit, sort, offset, filters, fields, expand, html", () => {
    const { req } = asked('<div data-femtocms="news" data-filter="category=menu"><template><li data-field="author.name"></li></template></div>');
    const r = createRenderer({ document: null });
    expect(r.requestSearch(req, 10).toString())
      .toBe("limit=5&sort=-publishedAt&offset=10&filter%5Bcategory%5D=menu&fields=author&expand=author&html=1");
  });

  it("an entry asks for every field, with a template, with data-fields, or built-in", () => {
    for (const body of [
      '<article data-femtocms-entry="news"><template><h1 data-field="title"></h1></template></article>',
      '<article data-femtocms-entry="news" data-fields="title"></article>',
      '<article data-femtocms-entry="news"></article>',
    ]) {
      expect(asked(body).search.has("fields"), body).toBe(false);
    }
    expect(asked('<article data-femtocms-entry="news"></article>').key).toBe("/api/news/a?html=1");
  });
});
