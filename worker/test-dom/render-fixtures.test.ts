// @vitest-environment node
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { createRenderer, type RenderRequest } from "../src/render/core.js";
import { renderDocument, RENDERED_ATTR } from "../src/render/document.js";
import { assertAskedFields, normalizeMarkup, renderFixture, renderFixtures, type RenderFixture as Fixture } from "../test/fixtures/render";

async function render(fx: Fixture) {
  const win = new Window({ url: fx.env.pageUrl });
  const doc = win.document as any;
  doc.title = fx.title ?? "";
  for (const [name, value] of Object.entries(fx.htmlAttributes ?? {})) doc.documentElement.setAttribute(name, value);
  doc.body.innerHTML = fx.html;
  const asked: string[] = [];
  const keyOf = createRenderer({ document: doc }).requestKey;
  const result = await renderDocument(doc, {
    pageUrl: fx.env.pageUrl,
    route: fx.env.route,
    timeZone: fx.env.timeZone ?? "UTC",
    load: async (req: RenderRequest) => {
      const key = keyOf(req);
      asked.push(key);
      if (!(key in fx.data)) throw new Error(`fixture has no data for ${key}`);
      assertAskedFields(key, req, fx.data[key]);
      return structuredClone(fx.data[key]);
    },
  });
  return { doc, asked, result, win };
}

describe("shared render fixtures (spec/render)", () => {
  it("there are fixtures", () => expect(renderFixtures.length).toBeGreaterThanOrEqual(20));

  for (const [file, fx] of renderFixtures) {
    it(`${file}: ${fx.name}`, async () => {
      const { doc, asked, win } = await render(fx);
      expect(normalizeMarkup(doc.body.innerHTML)).toBe(normalizeMarkup(fx.expected));
      if (fx.expectedTitle !== undefined) expect(doc.title).toBe(fx.expectedTitle);
      // Every data entry is used, so a fixture cannot carry dead data that hides a wrong request.
      expect([...new Set(asked)].sort()).toEqual(Object.keys(fx.data).sort());
      await win.happyDOM.close();
    });
  }
});

describe("renderDocument", () => {
  it("marks rendered elements, leaves them alone on a second pass, and adds the style once", async () => {
    const fx = renderFixture("list-default-href.json");
    const { doc, result, win } = await render(fx);
    expect(result.rendered).toBe(1);
    expect(doc.querySelector("[data-femtocms]").hasAttribute(RENDERED_ATTR)).toBe(true);
    const again = await renderDocument(doc, { pageUrl: fx.env.pageUrl, load: async () => { throw new Error("not called"); } });
    expect(again.rendered).toBe(0);
    expect(doc.querySelectorAll("style#fcms-style").length).toBe(1);
    await win.happyDOM.close();
  });

  it("a single collection's embed on an article page is not the article; the keyed entry is", async () => {
    const { result, win } = await render(renderFixture("single-on-article-page.json"));
    expect(result.article?.collection).toBe("news");
    expect(result.article?.item.data.title).toBe("Hello world");
    await win.happyDOM.close();
  });

  it("reports the article of a keyed page, and a null item when it is missing", async () => {
    const found = renderFixture("route-key.json");
    const a = await render(found);
    expect(a.result.article?.collection).toBe("news");
    expect(a.result.article?.key).toBe("hello");
    expect(a.result.article?.item.data.title).toBe("Hello world");
    const missing = renderFixture("entry-not-found.json");
    const b = await render(missing);
    expect(b.result.article).toEqual({ collection: "news", key: "missing", item: null });
    await a.win.happyDOM.close();
    await b.win.happyDOM.close();
  });

  it("a fixed data-slug or a single collection is not the page's article", async () => {
    const single = renderFixture("single-collection.json");
    const { result, win } = await render(single);
    expect(result.article).toBeNull();
    await win.happyDOM.close();
  });

  it("an unexpected response throws (the caller falls back to the page as it is)", async () => {
    const win = new Window({ url: "https://lp.test/" });
    const doc = win.document as any;
    doc.body.innerHTML = `<div data-femtocms="news"></div>`;
    await expect(renderDocument(doc, { pageUrl: "https://lp.test/", load: async () => ({ error: "x" }) })).rejects.toThrow(/unexpected response/);
    await win.happyDOM.close();
  });
});
