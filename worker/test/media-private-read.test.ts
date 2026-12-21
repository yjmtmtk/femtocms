import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { createPreviewUrl, loadPreview } from "../src/core/preview";
import { api, K } from "./fixtures/ledger";
import { ctxOf, key, privateSite, uploadAs } from "./fixtures/private";
import { ORIGIN } from "./fixtures/users";
import { json } from "./fixtures/http";

// Private files in API answers (0.28.0): a key that may open one gets a 1-hour link, anyone else reads a missing file,
// a preview opens the previewed entry's own files, and public paths never carry one.
const pub = () => createCtx(env, ORIGIN, "public");
const owner = () => ctxOf("owner");

/**
 * Runs `make` while `ids` are public, then makes them private to `collection` again: entries holding a file private to
 * another collection cannot be written any more, but older data may hold one (a file once public, a revision), and reads
 * must still hide it.
 */
async function whilePublic<T>(ids: string[], collection: string, make: () => Promise<T>): Promise<T> {
  const set = (value: string | null) =>
    env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE media SET collection = ? WHERE id = ?").bind(value, id)));
  await set(null);
  try { return await make(); } finally { await set(collection); }
}

/**
 * Adds to privateSite: a published news entry `hidden` whose image is the private `photo` and whose body links to it, and
 * the public collection `gallery` (`pics` image multiple, `rows` list of `{ pic: image }`, `story` reference to news)
 * with a published entry holding photo in each, beside the public `pub`.
 */
async function publicSite() {
  const s = await privateSite();
  const body = `See [the photo](/media/${s.photo}/p.png).`;
  const hidden = (await whilePublic([s.photo], "applications", () =>
    createEntry(owner(), "news", { data: { title: "Hidden", image: s.photo, body }, status: "published" }))).id;
  await createCollection(owner(), {
    name: "gallery", public: true,
    fields: [
      { name: "title", type: "text" },
      { name: "pics", type: "image", multiple: true },
      { name: "rows", type: "list", fields: [{ name: "pic", type: "image" }] },
      { name: "story", type: "reference", collection: "news" },
    ],
  });
  const gallery = (await whilePublic([s.photo], "applications", () => createEntry(owner(), "gallery", {
    data: { title: "G", pics: [s.photo, s.pub], rows: [{ pic: s.photo }, { pic: s.pub }], story: hidden }, status: "published",
  }))).id;
  return { ...s, hidden, gallery };
}

/** The `news` article page femtocms.php would send to POST /api/render, with its route. */
const newsPage = (id: string, preview?: string) => ({
  html: "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>News</title></head><body>" +
    "<div data-femtocms-entry=\"news\"><template><h1 data-field=\"title\"></h1><img data-field=\"image\">" +
    "<div data-field=\"body\"></div></template></div></body></html>",
  url: "https://lp.test/news/x", route: { collection: "news", key: id }, ...(preview ? { preview } : {}),
});

describe("private files in answers", () => {
  it("a key that may open it gets a 1-hour link and no stable URL", async () => {
    const s = await privateSite();
    for (const k of [K, await key("sae")]) {
      const cv = (await json(await api("GET", `/api/applications/${s.app}`, { key: k }))).data.cv;
      expect(cv).toMatchObject({ id: s.cv, private: "applications", stableUrl: null });
      expect(cv.url).toMatch(new RegExp(`/media/${s.cv}/cv\\.pdf\\?v=1&exp=\\d+&sig=[A-Za-z0-9_-]+$`));
      expect(Date.parse(cv.urlExpiresAt) - Date.now()).toBeGreaterThan(3500_000);
      expect(Date.parse(cv.urlExpiresAt) - Date.now()).toBeLessThanOrEqual(3600_000);
      expect((await SELF.fetch(cv.url)).status).toBe(200);
    }
    const image = (await json(await api("GET", "/api/news", { key: K }))).items[0].data.image;
    expect(image).toMatchObject({ private: false, stableUrl: expect.any(String) });
    expect(image).not.toHaveProperty("urlExpiresAt");
    expect(image.url).not.toContain("sig=");
  });

  it("a write answer carries the link too", async () => {
    const s = await privateSite();
    const res = await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { name: "Aiko B" } } });
    expect(res.status).toBe(200);
    expect((await json(res)).data.cv).toMatchObject({ private: "applications", stableUrl: null, url: expect.stringContaining("sig=") });
  });

  it("the media list gives private items a link", async () => {
    const s = await privateSite();
    const items = (await json(await api("GET", "/api/media", { key: K }))).items as { id: string; url: string; private: boolean }[];
    const cv = items.find((m) => m.id === s.cv)!;
    expect(cv).toMatchObject({ private: "applications", stableUrl: null, urlExpiresAt: expect.any(String) });
    expect(cv.url).toContain("sig=");
    expect(items.find((m) => m.id === s.pub)).toMatchObject({ private: false, stableUrl: `${ORIGIN}/media/${s.pub}/pub.png` });
  });

  it("a key that may not open it reads it as a missing file", async () => {
    const s = await publicSite();
    const imageOf = async (k?: string) => (await json(await api("GET", `/api/news/${s.hidden}`, { key: k }))).data.image;
    expect(await imageOf()).toBeNull();
    expect(await imageOf(await key("rui"))).toBeNull(); // quotes only: news reads as a visitor
    // A reader of applications: no applications entry holds photo (news cannot hold it for anyone), so it stays missing.
    expect(await imageOf(await key("ria"))).toBeNull();
    // An editor of applications opens every file of it, whatever entry shows it.
    expect(await imageOf(await key("sae"))).toMatchObject({ id: s.photo, private: "applications", url: expect.stringContaining("sig=") });
    expect((await imageOf(K)).url).toContain("sig=");
    // In a `multiple` field the file is removed, in a list item it reads null.
    for (const k of [undefined, await key("rui")]) {
      const g = (await json(await api("GET", `/api/gallery/${s.gallery}`, { key: k }))).data;
      expect(g.pics.map((m: { id: string }) => m.id)).toEqual([s.pub]);
      expect(g.rows).toEqual([{ pic: null }, { pic: expect.objectContaining({ id: s.pub }) }]);
    }
    const all = (await json(await api("GET", `/api/gallery/${s.gallery}`, { key: K }))).data;
    expect(all.pics.map((m: { id: string }) => m.id)).toEqual([s.photo, s.pub]);
    expect(all.rows[0].pic.url).toContain("sig=");
  });

  it("Markdown links to a private file become a link only for a key that may open it", async () => {
    const s = await publicSite();
    const bodyOf = async (k?: string) => (await json(await api("GET", `/api/news/${s.hidden}?html=1`, { key: k }))).html.body as string;
    const admin = await bodyOf(K);
    expect(admin).toContain(`/media/${s.photo}/photo.png?v=1&amp;exp=`);
    expect(admin).toContain("sig=");
    for (const k of [undefined, await key("rui")]) {
      const html = await bodyOf(k);
      expect(html).toContain(`href="/media/${s.photo}/p.png"`);
      expect(html).not.toContain("sig=");
    }
  });

  it("a preview opens the previewed entry's own files, and nothing of other entries", async () => {
    const s = await publicSite();
    const { token } = await createPreviewUrl(owner(), "applications", s.app);
    const res = await api("GET", `/api/applications/${s.app}?preview=${token}`);
    expect(res.status).toBe(200);
    expect((await json(res)).data.cv.url).toContain("sig=");
    expect((await loadPreview(pub(), token)).entry.data.cv).toMatchObject({ private: "applications", url: expect.stringContaining("sig=") });
    // A published news entry holding photo, read with the application's token: nothing opens.
    expect((await json(await api("GET", `/api/news/${s.hidden}?preview=${token}`))).data.image).toBeNull();

    // A gallery draft holding a file private to applications, and a reference to the news entry holding photo: a preview
    // opens only the files private to the previewed entry's own collection, so neither opens (gallery is public: it owns none).
    const own = await uploadAs("u_owner", { private: "applications", filename: "own.png" });
    const draft = (await whilePublic([own], "applications", () =>
      createEntry(owner(), "gallery", { data: { title: "D", pics: [own], story: s.hidden } }))).id;
    const t2 = (await createPreviewUrl(owner(), "gallery", draft)).token;
    const d = (await json(await api("GET", `/api/gallery/${draft}?preview=${t2}&expand=story`))).data;
    expect(d.pics).toEqual([]);
    expect(d.story.data.image).toBeNull();
    const page = await (await SELF.fetch(`${ORIGIN}/preview/${t2}`)).text();
    expect(page).not.toContain("sig=");
    expect(page).not.toContain("photo.png");

    // POST /api/render with the token of a news draft holding photo (private to applications): news owns no private
    // file, so the grant of its own collection does not open it.
    const nd = (await whilePublic([s.photo], "applications", () =>
      createEntry(owner(), "news", { data: { title: "Draft", image: s.photo } }))).id;
    const t3 = (await createPreviewUrl(owner(), "news", nd)).token;
    const rendered = await (await api("POST", "/api/render", { key: K, body: newsPage(nd, t3) })).text();
    expect(rendered).toContain(">Draft<");
    expect(rendered).not.toContain("photo.png");
  });

  it("public paths never carry a private file", async () => {
    const s = await publicSite();
    const rendered = await (await api("POST", "/api/render", { key: K, body: newsPage(s.hidden) })).text();
    expect(rendered).toContain(">Hidden<");
    const bodies = [
      await (await SELF.fetch(`${ORIGIN}/feed/news`)).text(),
      await (await SELF.fetch(`${ORIGIN}/feed/sitemap.xml`)).text(),
      rendered,
      JSON.stringify(await json(await api("GET", "/api/news?html=1"))),
      JSON.stringify(await json(await api("GET", "/api/gallery?html=1&expand=story"))),
    ];
    for (const body of bodies) {
      expect(body).not.toContain("sig=");
      expect(body).not.toContain("p.png?v=");
      expect(body).not.toContain("photo.png");
    }
    // The feed keeps the link as written; the public file next to it is still shown.
    expect(bodies[0]).toContain(`/media/${s.photo}/p.png`);
    expect(bodies[4]).toContain(`/media/${s.pub}/pub.png?v=1`);
    // expand from a public collection's reference to a news entry: the expanded image is null for a visitor.
    const g = (await json(await api("GET", `/api/gallery/${s.gallery}?expand=story`))).data;
    expect(g.story).toMatchObject({ id: s.hidden, data: { image: null } });
  });
});
