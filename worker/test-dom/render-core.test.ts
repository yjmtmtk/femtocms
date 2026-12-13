// @vitest-environment node
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { createRenderer } from "../src/render/core.js";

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
      "limit=5&sort=-publishedAt&filter%5Bcategory%5D=menu&filter%5Bprice%5D%5Bgte%5D=1000&filter%5Bx%5D=",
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
