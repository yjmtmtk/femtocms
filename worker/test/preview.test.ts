import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, getSetting } from "../src/core/context";
import { createEntry, publishEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { createPreviewUrl, verifyPreviewToken } from "../src/core/preview";
import { previewSiteHint } from "../src/core/preview-hint";
import { trashEntry } from "../src/core/trash";
import type { Collection } from "../src/core/types";
import { renderPreviewPage } from "../src/public/preview-page";
import { fixtures } from "./fixtures/images";
import { userCtx, userKey } from "./fixtures/users";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const get = (path: string) => SELF.fetch(`https://cms.test${path}`);

beforeEach(async () => {
  await createCollection(admin(), {
    name: "news",
    fields: [{ name: "title", type: "text", required: true }, { name: "body", type: "markdown" }],
  });
});

describe("preview page", () => {
  it("a draft can be viewed at the preview URL, and HTML in the title is escaped", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "<script>alert(1)</script>", body: "**太字**" } });
    const { url } = await createPreviewUrl(admin(), "news", e.id);
    expect(url).toMatch(/^https:\/\/cms\.test\/preview\/[\w-]+\.[\w-]+$/);
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<strong>太字</strong>");
    expect(html).toContain('name="robots" content="noindex"');
    expect(html).toContain("Preview (draft)");
  });

  it("HTML, cache, crawl and CSP headers are set", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const res = await SELF.fetch((await createPreviewUrl(admin(), "news", e.id)).url);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'");
  });

  it("an expired, tampered or broken token gives 401 (a short body that is neither HTML nor JSON, no-store)", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const other = await createEntry(admin(), "news", { data: { title: "b" } });
    const past = { ...admin(), now: () => new Date(Date.now() - 2 * 86_400_000) };
    const { token } = await createPreviewUrl(past, "news", e.id); // a link issued two days ago has run out its 24 hours
    const otherToken = (await createPreviewUrl(admin(), "news", other.id)).token;
    const [payload] = token.split(".");
    const forged = `${payload}.${otherToken.split(".")[1]}`;
    const swapped = `${otherToken.split(".")[0]}.${token.split(".")[1]}`;
    for (const t of [token, `${token}x`, forged, swapped, "abc", "a.b.c", "!!!.???", ".a", `${payload}.`, "%E0%A4%A"]) {
      const res = await get(`/preview/${t}`);
      expect(res.status, t).toBe(401);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Content-Type")).toContain("text/plain");
    }
  });

  it("verifyPreviewToken: a valid token returns entryId, a broken one is unauthorized", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const { token, expiresAt } = await createPreviewUrl(admin(), "news", e.id);
    expect(await verifyPreviewToken(pub(), token)).toEqual({ entryId: e.id });
    const ttl = new Date(expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(86_300_000);
    expect(ttl).toBeLessThanOrEqual(86_400_000);
    for (const t of ["", "x", "a.b.c", "%%%.%%%", `${token}x`, `x${token}`]) {
      await expect(verifyPreviewToken(pub(), t)).rejects.toMatchObject({ code: "unauthorized" });
    }
  });

  it("existing tokens become invalid when the secret key changes", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const { token } = await createPreviewUrl(admin(), "news", e.id);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("preview_secret", "00".repeat(32)).run();
    await expect(verifyPreviewToken(pub(), token)).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("the secret key is created only once, and concurrent issuing converges on the same key", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    expect(await getSetting(admin(), "preview_secret")).toBeNull();
    const made = await Promise.all([1, 2, 3, 4, 5].map(() => createPreviewUrl(admin(), "news", e.id)));
    const secret = await getSetting(admin(), "preview_secret");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    for (const { token } of made) expect(await verifyPreviewToken(pub(), token)).toEqual({ entryId: e.id });
  });

  it("the preview of a trashed entry gives 404", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const { url, token } = await createPreviewUrl(admin(), "news", e.id);
    await trashEntry(admin(), "news", e.id);
    const res = await SELF.fetch(url);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await get(`/api/news/${e.id}?preview=${token}`)).status).toBe(404);
  });

  it("a reader or the public cannot issue one, and a missing entry gives not_found", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(createPreviewUrl(pub(), "news", e.id)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(createPreviewUrl(createCtx(env, "https://cms.test", "reader"), "news", e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(createPreviewUrl(admin(), "news", "e_nope00000000")).rejects.toMatchObject({ code: "not_found" });
  });

  it("createPreviewUrl checks the lifetime: an integer from 1 to 2592000, after the role check and before the entry lookup", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    for (const ttlSeconds of [0, -1, 2_592_001, 1.5, "60", "abc", null, NaN]) {
      await expect(createPreviewUrl(admin(), "news", e.id, { ttlSeconds }), String(ttlSeconds)).rejects.toMatchObject({
        code: "validation_failed",
        issues: [{
          path: "ttlSeconds", message: "ttlSeconds must be an integer from 1 to 2592000 (seconds)",
          expected: "integer 1..2592000", received: ttlSeconds,
        }],
      });
    }
    // The lifetime is checked before the entry is looked up, and the role check comes first.
    await expect(createPreviewUrl(admin(), "news", "e_nope00000000", { ttlSeconds: 0 })).rejects.toMatchObject({ code: "validation_failed" });
    await expect(createPreviewUrl(pub(), "news", e.id, { ttlSeconds: 0 })).rejects.toMatchObject({ code: "unauthorized" });
    for (const ttlSeconds of [1, 60, 2_592_000, undefined]) {
      await expect(createPreviewUrl(admin(), "news", e.id, { ttlSeconds })).resolves.toMatchObject({ token: expect.any(String) });
    }
  });

  it("can be issued for an entry given by slug, and published entries can be viewed", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "公開" }, slug: "pub" });
    await publishEntry(admin(), "news", "pub");
    const { url } = await createPreviewUrl(admin(), "news", "pub");
    expect(await (await SELF.fetch(url)).text()).toContain("公開");
    expect(await verifyPreviewToken(pub(), url.split("/preview/")[1])).toEqual({ entryId: e.id });
  });
});

describe("?preview= and POST /api/:c/:id/preview", () => {
  beforeEach(async () => {
    await withOwner();
  });

  it("?preview= returns a draft as JSON, but cannot be used for another entry", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "A" }, slug: "a" });
    const b = await createEntry(admin(), "news", { data: { title: "B" }, slug: "b" });
    const { token } = await createPreviewUrl(admin(), "news", a.id);
    expect((await get(`/api/news/${a.id}`)).status).toBe(404);

    for (const idOrSlug of [a.id, "a"]) {
      const ok = await get(`/api/news/${idOrSlug}?preview=${token}`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await ok.json()).toMatchObject({ id: a.id, status: "draft", data: { title: "A" } });
    }
    const other = await get(`/api/news/${b.id}?preview=${token}`);
    expect(other.status).toBe(404);
    expect(other.headers.get("Cache-Control")).toBe("no-store");
  });

  it("an invalid token gives 401, and a published entry can be read normally even with the token of another entry", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "A" } });
    const b = await createEntry(admin(), "news", { data: { title: "B" }, status: "published" });
    const bad = await get(`/api/news/${a.id}?preview=garbage`);
    expect(bad.status).toBe(401);
    expect(bad.headers.get("Cache-Control")).toBe("no-store");
    expect(await bad.json()).toMatchObject({ error: { code: "unauthorized" } });
    const { token } = await createPreviewUrl(admin(), "news", a.id);
    const res = await get(`/api/news/${b.id}?preview=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("a draft in a private collection can be read anonymously with a token", async () => {
    await createCollection(admin(), { name: "secret", public: false, fields: [{ name: "title", type: "text" }] });
    const e = await createEntry(admin(), "secret", { data: { title: "S" } });
    const { token } = await createPreviewUrl(admin(), "secret", e.id);
    expect((await get(`/api/secret/${e.id}`)).status).toBe(404);
    expect(await (await get(`/api/secret/${e.id}?preview=${token}`)).json()).toMatchObject({ id: e.id, data: { title: "S" } });
    expect((await SELF.fetch((await createPreviewUrl(admin(), "secret", e.id)).url)).status).toBe(200);
  });

  it("POST /api/:c/:id/preview returns { url, token, expiresAt }", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const post = (body?: string, key: string | null = K) =>
      SELF.fetch(`https://cms.test/api/news/${e.id}/preview`, {
        method: "POST",
        headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        body,
      });
    const res = await post();
    expect(res.status).toBe(200);
    const out = (await res.json()) as { url: string; token: string; expiresAt: string };
    expect(out.url).toBe(`https://cms.test/preview/${out.token}`);
    expect((await SELF.fetch(out.url)).status).toBe(200);
    expect(Date.parse(out.expiresAt) - Date.now()).toBeGreaterThan(86_300_000);

    const short = (await (await post(JSON.stringify({ ttlSeconds: 60 }))).json()) as { expiresAt: string };
    expect(Date.parse(short.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);

    for (const ttlSeconds of [0, -1, 2_592_001, 1.5, "60"]) {
      const bad = await post(JSON.stringify({ ttlSeconds }));
      expect(bad.status, String(ttlSeconds)).toBe(422);
    }
    expect((await post("not json")).status).toBe(400);
    expect((await post(undefined, null)).status).toBe(401);
    const readKey = await userKey("reader", "r");
    expect((await post(undefined, readKey)).status).toBe(403);
  });

  it("a contributor creates a preview URL for its own draft (core and HTTP), not for another's", async () => {
    const hanako = userCtx("contributor", "u_hanako", "hanako");
    const e = await createEntry(hanako, "news", { data: { title: "a" } });
    const other = await createEntry(admin(), "news", { data: { title: "b" } });
    await expect(createPreviewUrl(hanako, "news", other.id)).rejects.toMatchObject({ code: "not_found" });
    const direct = await createPreviewUrl(hanako, "news", e.id);
    expect((await SELF.fetch(direct.url)).status).toBe(200);
    const key = await userKey("contributor", "hanako");
    const res = await SELF.fetch(`https://cms.test/api/news/${e.id}/preview`, { method: "POST", headers: { Authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    expect((await SELF.fetch(((await res.json()) as { url: string }).url)).status).toBe(200);
  });

  it("pageUrl is the entry's page from the collection's href with ?preview=; null without an href", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, slug: "opening-day" });
    const plain = await createPreviewUrl(admin(), "news", e.id);
    expect(plain.pageUrl).toBeNull();
    expect(previewSiteHint(plain.token, plain.pageUrl)).toContain(`news.html?slug=<slug>&preview=${plain.token}`);

    await updateCollection(admin(), "news", { href: "https://lp.test/news/{slug}" });
    const path = await createPreviewUrl(admin(), "news", e.id);
    expect(path.pageUrl).toBe(`https://lp.test/news/opening-day?preview=${path.token}`);
    const hint = previewSiteHint(path.token, path.pageUrl);
    expect(hint).toContain(`https://lp.test/news/opening-day?preview=${path.token}`);
    expect(hint).not.toContain("news.html?slug=");

    await updateCollection(admin(), "news", { href: "https://lp.test/news.html?slug={slug}#top" });
    const query = await createPreviewUrl(admin(), "news", "opening-day");
    expect(query.pageUrl).toBe(`https://lp.test/news.html?slug=opening-day&preview=${query.token}#top`);

    const res = await SELF.fetch(`https://cms.test/api/news/${e.id}/preview`, { method: "POST", headers: { Authorization: `Bearer ${K}` } });
    const out = (await res.json()) as { token: string; pageUrl: string };
    expect(out.pageUrl).toBe(`https://lp.test/news.html?slug=opening-day&preview=${out.token}#top`);
  });

  it("issuing a preview for a missing entry gives 404", async () => {
    const res = await SELF.fetch("https://cms.test/api/news/nope/preview", { method: "POST", headers: { Authorization: `Bearer ${K}` } });
    expect(res.status).toBe(404);
  });
});

describe("renderPreviewPage", () => {
  const collection: Collection = {
    id: "c_x", name: "news", label: "お知らせ<b>", description: null, kind: "list", public: true, restricted: false, href: null,
    createdAt: "", updatedAt: "",
    fields: [
      { name: "title", type: "text", label: "題名\"'" },
      { name: "body", type: "markdown" },
      { name: "cover", type: "image" },
      { name: "views", type: "number" },
      { name: "flag", type: "boolean" },
      { name: "meta", type: "json" },
      { name: "tags", type: "list", fields: [{ name: "t", type: "text" }] },
      { name: "empty", type: "text" },
    ],
  };
  const entry = (data: Record<string, unknown>, html: Record<string, string> = {}) => ({
    id: "e_1", slug: "s", status: "draft" as const, createdAt: "", updatedAt: "", publishedAt: null, unpublishAt: null, data, html,
  });

  it("strings, labels and image attributes are always escaped, and only the markdown html is inserted raw", () => {
    const out = renderPreviewPage(
      collection,
      entry(
        {
          title: `<img src=x onerror=alert(1)>"&`,
          body: "<script>x</script>",
          cover: { id: "m_1", url: `https://cms.test/media/m_1/a"><script>.png`, mimeType: "image/png", alt: `"><script>alert(2)</script>` },
          views: 3, flag: false, meta: { k: "<i>" }, tags: [{ t: "<u>" }],
        },
        { body: "<p>ok</p>" },
      ),
    );
    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(out).toContain('<meta name="robots" content="noindex">');
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&amp;");
    expect(out).toContain("題名&quot;&#39;");
    expect(out).toContain("お知らせ&lt;b&gt;");
    expect(out).toContain("<p>ok</p>");
    expect(out).toContain('alt="&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"');
    expect(out).toContain("a&quot;&gt;&lt;script&gt;.png");
    expect(out).toContain("<pre>3</pre>");
    expect(out).toContain("<pre>false</pre>");
    expect(out).toContain("&lt;i&gt;");
    expect(out).toContain("&lt;u&gt;");
    expect(out).not.toMatch(/<script|<img src=x|<i>|<u>/);
  });

  it("field labels are styled apart from headings inside Markdown", () => {
    const out = renderPreviewPage(collection, entry({ body: "## Hi" }, { body: "<h2>Hi</h2>" }));
    expect(out).toContain('<h2 class="k">body</h2>');
    expect(out).toContain("<h2>Hi</h2>");
    expect(out).toContain("h2.k{");
    expect(out).not.toMatch(/(^|[}>"])h2\{/);
  });

  it("only one img (the image field), and empty fields are rendered without failing", () => {
    const out = renderPreviewPage(collection, entry({ cover: null }));
    expect(out).not.toContain("<img");
    expect(out).toContain("empty");
  });
});

describe("real image data", () => {
  it("the image field is rendered as <img>", async () => {
    await createCollection(admin(), { name: "shot", fields: [{ name: "cover", type: "image" }] });
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", alt: "猫<>" });
    const e = await createEntry(admin(), "shot", { data: { cover: m.id } });
    const html = await (await SELF.fetch((await createPreviewUrl(admin(), "shot", e.id)).url)).text();
    expect(html).toContain(`<img src="https://cms.test/media/${m.id}/a.png?v=1"`);
    expect(html).toContain('alt="猫&lt;&gt;"');
  });
});
