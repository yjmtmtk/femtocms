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

  it("a list without placeholders asks exactly what it asked before", () => {
    const { el, r } = setup("category=menu&price[gte]=1000& bad part &x=");
    const req = r.listRequest(el)!;
    expect(req.empty).toBe(false);
    expect(r.requestSearch(req).toString()).toBe(
      "limit=5&sort=-publishedAt&filter%5Bcategory%5D=menu&filter%5Bprice%5D%5Bgte%5D=1000&filter%5Bx%5D=&html=1",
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
    expect(r.requestKey({ kind: "list", collection: "news", limit: 5, sort: "-publishedAt", filter: [], expand: [], pager: "", empty: false }))
      .toBe("/api/news?limit=5&sort=-publishedAt&html=1");
    expect(r.requestKey({ kind: "list", collection: "news", limit: 5, sort: "-publishedAt", filter: [], expand: ["author"], pager: "", empty: false }, 10))
      .toBe("/api/news?limit=5&sort=-publishedAt&offset=10&expand=author&html=1");
    expect(r.requestKey({ kind: "entry", collection: "news", key: "a", expand: [] })).toBe("/api/news/a?html=1");
    expect(r.requestKey({ kind: "entry", collection: "site", key: "", expand: [] })).toBe("/api/site?limit=1&html=1");
  });
});

describe("loadList", () => {
  const req = { kind: "list" as const, collection: "news", limit: 5, sort: "-publishedAt", filter: [] as [string, string][], expand: [], pager: "", empty: false };
  it("asks again from nextOffset for the remaining count until it holds limit", async () => {
    const r = createRenderer({ document: null });
    const asked: [number, number | undefined][] = [];
    const page = async (q: { limit: number }, offset?: number) => {
      asked.push([q.limit, offset]);
      const from = offset ?? 0;
      const items = Array.from({ length: Math.min(q.limit, 2) }, (_, i) => ({ n: from + i }));
      return { items, hasMore: true, nextOffset: from + items.length };
    };
    const out = await r.loadList(page, req);
    expect(asked).toEqual([[5, undefined], [3, 2], [1, 4]]);
    expect(out).toEqual({ items: [0, 1, 2, 3, 4].map((n) => ({ n })), more: true, next: 5 });
  });
  it("an older Worker without nextOffset continues from offset + items; hasMore false ends it", async () => {
    const r = createRenderer({ document: null });
    const asked: (number | undefined)[] = [];
    const page = async (q: { limit: number }, offset?: number) => {
      asked.push(offset);
      const from = offset ?? 3;
      return { items: [{ n: from }], total: 5 };
    };
    const out = await r.loadList(page, req, 3);
    expect(asked).toEqual([3, 4]);
    expect(out).toEqual({ items: [{ n: 3 }, { n: 4 }], more: false, next: 5 });
  });
});
