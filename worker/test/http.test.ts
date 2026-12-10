import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as collectionsModule from "../src/core/collections";
import { bootstrapSql, generateKey } from "../src/core/key-format";
import { errorResponse } from "../src/http/errors";
import { fixtures } from "./fixtures/images";

const K = "fcms_admin_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";

interface Opts { body?: unknown; key?: string; headers?: Record<string, string> }
const api = (method: string, path: string, { body, key, headers }: Opts = {}) =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

const news = {
  name: "news",
  fields: [{ name: "title", type: "text", required: true }, { name: "body", type: "markdown" }],
};
const site = { name: "site", kind: "single", fields: [{ name: "title", type: "text" }] };

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, "test", NOW));
});
afterEach(() => vi.restoreAllMocks());

describe("collection and entry flow", () => {
  it("full flow: create collection → create entry → publish → readable without a key", async () => {
    expect((await api("POST", "/api/collections", { key: K, body: news })).status).toBe(201);
    const created = await api("POST", "/api/news", { key: K, body: { data: { title: "冬" }, slug: "winter" } });
    expect(created.status).toBe(201);
    const e = await json(created);
    expect((await api("GET", "/api/news/winter")).status).toBe(404);
    expect((await api("POST", `/api/news/${e.id}/publish`, { key: K })).status).toBe(200);
    const list = await json(await api("GET", "/api/news"));
    expect(list).toMatchObject({ total: 1, limit: 10, offset: 0, items: [{ slug: "winter", data: { title: "冬" } }] });
    expect(await json(await api("GET", "/api/news/winter"))).toMatchObject({ id: e.id, status: "published" });
  });

  it("get, update and delete of a collection (204 with no body) and the list", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    expect(await json(await api("GET", "/api/collections"))).toMatchObject({ items: [{ name: "news" }] });
    expect(await json(await api("GET", "/api/collections/news"))).toMatchObject({ name: "news", kind: "list" });
    const patched = await api("PATCH", "/api/collections/news", { key: K, body: { label: "お知らせ" } });
    expect(await json(patched)).toMatchObject({ name: "news", label: "お知らせ" });
    const del = await api("DELETE", "/api/collections/news", { key: K });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    expect((await api("GET", "/api/collections/news")).status).toBe(404);
  });

  it("PATCH / unpublish / DELETE (to the trash) / passing fields and expand", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a", body: "**b**" }, status: "published" } }));
    expect(e).toMatchObject({ status: "published", html: { body: expect.stringContaining("<strong>b</strong>") } });
    const patched = await json(await api("PATCH", `/api/news/${e.id}`, { key: K, body: { data: { title: "z" } } }));
    expect(patched.data).toMatchObject({ title: "z", body: "**b**" });
    const sel = await json(await api("GET", "/api/news?fields=title"));
    expect(sel.items[0].data).toEqual({ title: "z" });
    expect((await json(await api("POST", `/api/news/${e.id}/unpublish`, { key: K }))).status).toBe("draft");
    expect((await api("DELETE", `/api/news/${e.id}`, { key: K })).status).toBe(204);
    expect((await api("GET", `/api/news/${e.id}`, { key: K })).status).toBe(404);
    expect((await json(await api("GET", "/api/trash", { key: K }))).items).toMatchObject([{ type: "entry", id: e.id }]);
  });

  it("?expand= replaces a reference field with the entry on list and entry reads", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/collections", { key: K, body: { name: "post", fields: [{ name: "about", type: "reference", collection: "news" }] } });
    const n = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "n" }, status: "published" } }));
    const p = await json(await api("POST", "/api/post", { key: K, body: { data: { about: n.id }, slug: "p", status: "published" } }));
    expect((await json(await api("GET", "/api/post"))).items[0].data.about).toBe(n.id);
    const list = await json(await api("GET", "/api/post?expand=about"));
    expect(list.items[0]).toMatchObject({ expanded: ["about"], data: { about: { id: n.id, data: { title: "n" } } } });
    const one = await json(await api("GET", `/api/post/${p.id}?expand=about`));
    expect(one).toMatchObject({ expanded: ["about"], data: { about: { id: n.id } } });
  });

  it("single: GET returns the one entry (404 if none), PUT creates or updates it, PUT to a list collection gives 400", async () => {
    await api("POST", "/api/collections", { key: K, body: site });
    await api("POST", "/api/collections", { key: K, body: news });
    expect((await api("GET", "/api/site", { key: K })).status).toBe(404);
    const put = await api("PUT", "/api/site", { key: K, body: { data: { title: "A" }, status: "published" } });
    expect(put.status).toBe(200);
    expect(await json(await api("GET", "/api/site"))).toMatchObject({ data: { title: "A" }, status: "published" });
    expect((await json(await api("PUT", "/api/site", { key: K, body: { data: { title: "B" } } }))).data.title).toBe("B");
    expect((await json(await api("PUT", "/api/news", { key: K, body: { data: {} } }))).error.code).toBe("bad_request");
  });

  it("a validation error gives 422 and includes issues", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const res = await api("POST", "/api/news", { key: K, body: { data: { title: 1 } } });
    expect(res.status).toBe(422);
    expect((await json(res)).error).toMatchObject({ code: "validation_failed", issues: [{ path: "data.title" }] });
  });

  it("a body status other than draft/published gives 422 (for both POST and PUT)", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/collections", { key: K, body: site });
    for (const [method, path] of [["POST", "/api/news"], ["PUT", "/api/site"]] as const) {
      const res = await api(method, path, { key: K, body: { data: {}, status: "archived" } });
      expect(res.status).toBe(422);
      expect((await json(res)).error).toMatchObject({ code: "validation_failed", issues: [{ path: "status" }] });
    }
  });

  it("invalid JSON or a body that is not an object gives 400 with a hint", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    for (const body of ["{oops", "[1]", "null", ""]) {
      const res = await api("POST", "/api/news", { key: K, body });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toMatchObject({ code: "bad_request", hint: expect.any(String) });
    }
  });

  it("collection POST: a duplicate gives 409", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    expect((await api("POST", "/api/collections", { key: K, body: news })).status).toBe(409);
  });
});

describe("authorization", () => {
  it("a write without a key gives 401, and a write with a read key gives 403", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const created = await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }));
    const res401 = await api("POST", "/api/news", { body: { data: { title: "x" } } });
    expect(res401.status).toBe(401);
    expect((await json(res401)).error.code).toBe("unauthorized");
    const res403 = await api("POST", "/api/news", { key: created.key, body: { data: { title: "x" } } });
    expect(res403.status).toBe(403);
    expect((await json(res403)).error.code).toBe("forbidden");
  });

  it("an invalid or revoked key gives 401", async () => {
    expect((await api("GET", "/api/collections", { key: generateKey("admin") })).status).toBe(401);
    expect((await api("GET", "/api/collections", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("a collection with public:false needs a read key", async () => {
    await api("POST", "/api/collections", { key: K, body: { ...news, public: false } });
    await api("POST", "/api/news", { key: K, body: { data: { title: "x" }, slug: "x", status: "published" } });
    const { key } = await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }));
    expect((await api("GET", "/api/news")).status).toBe(404);
    expect((await api("GET", "/api/news/x")).status).toBe(404);
    const res = await api("GET", "/api/news", { key });
    expect(res.status).toBe(200);
    expect((await json(res)).total).toBe(1);
  });
});

describe("media", () => {
  it("an image can be uploaded with multipart", async () => {
    const form = new FormData();
    form.set("file", new File([fixtures.png], "dot.png", { type: "image/png" }));
    form.set("alt", "点");
    const res = await SELF.fetch("https://cms.test/api/media", { method: "POST", headers: { Authorization: `Bearer ${K}` }, body: form });
    expect(res.status).toBe(201);
    const m = await json(res);
    expect(m).toMatchObject({ filename: "dot.png", alt: "点", mimeType: "image/png", width: 1, height: 1 });
    expect(m.url).toMatch(/^https:\/\/cms\.test\/media\/m_[0-9a-z]{12}\/dot\.png$/);
    const served = await SELF.fetch(m.url);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(fixtures.png);
  });

  it("multipart without a file gives 400", async () => {
    const form = new FormData();
    form.set("alt", "x");
    const res = await SELF.fetch("https://cms.test/api/media", { method: "POST", headers: { Authorization: `Bearer ${K}` }, body: form });
    expect(res.status).toBe(400);
  });

  it("can be uploaded as JSON base64; neither url nor base64 gives 400", async () => {
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    const res = await api("POST", "/api/media", { key: K, body: { base64: b64, filename: "p.png", alt: "x" } });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ filename: "p.png", alt: "x", width: 1 });
    expect((await api("POST", "/api/media", { key: K, body: { alt: "x" } })).status).toBe(400);
    expect((await api("POST", "/api/media", { key: K, body: { base64: b64 } })).status).toBe(422);
  });

  it("can be imported from a JSON url (the external fetch is mocked)", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input).startsWith("https://img.test/")
        ? new Response(fixtures.png, { headers: { "Content-Type": "image/png" } })
        : real(input, init));
    const res = await api("POST", "/api/media", { key: K, body: { url: "https://img.test/a/pic.png" } });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ filename: "pic.png", mimeType: "image/png" });
  });

  it("PUT /api/media/:id stores the file in R2 only (no row) and only into an empty site; the id format is validated", async () => {
    const id = "m_0123456789ab";
    const res = await SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png" }, body: fixtures.png,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id });
    expect((await env.MEDIA.head(`media/${id}`))?.size).toBe(fixtures.png.byteLength);
    expect((await json(await api("GET", "/api/media", { key: K }))).total).toBe(0);
    const bad = await SELF.fetch("https://cms.test/api/media/m_XYZ?filename=a.png", {
      method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png,
    });
    expect(bad.status).toBe(400);
    const noName = await SELF.fetch(`https://cms.test/api/media/${id}`, {
      method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png,
    });
    expect(noName.status).toBe(400);
    // a site with content refuses it before writing anything
    await api("POST", "/api/collections", { key: K, body: news });
    const refused = await SELF.fetch("https://cms.test/api/media/m_aaaaaaaaaaaa?filename=a.png", {
      method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png,
    });
    expect(refused.status).toBe(409);
    expect(await env.MEDIA.head("media/m_aaaaaaaaaaaa")).toBeNull();
  });

  it("list, PATCH(alt) and DELETE; writes need an admin key", async () => {
    const id = (await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id;
    const list = await json(await api("GET", "/api/media", { key: K }));
    expect(list).toMatchObject({ total: 1, limit: 10, offset: 0, items: [{ id }] });
    expect((await json(await api("PATCH", `/api/media/${id}`, { key: K, body: { alt: "新" } }))).alt).toBe("新");
    expect((await api("GET", "/api/media")).status).toBe(401);
    expect((await api("DELETE", `/api/media/${id}`, { key: K })).status).toBe(204);
    expect((await json(await api("GET", "/api/media", { key: K }))).total).toBe(0);
  });
});

describe("member keys: media, trash and drafts", () => {
  const memberKey = async (name: string, permissions: string[]): Promise<string> =>
    (await json(await api("POST", "/api/keys", { key: K, body: { name, role: "member", permissions } }))).key;
  const contributor = () => memberKey("hanako", ["write_drafts", "upload_media"]);
  const editor = () => memberKey("taro", ["write_drafts", "edit_others", "publish", "edit_published", "upload_media"]);
  const putMedia = (id: string, key: string) =>
    SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${key}`, "Content-Type": "image/png" }, body: fixtures.png,
    });

  it("a contributor uploads (multipart, base64, URL import), changes alt, and lists media", async () => {
    const key = await contributor();
    const form = new FormData();
    form.set("file", new File([fixtures.png], "dot.png", { type: "image/png" }));
    const multipart = await SELF.fetch("https://cms.test/api/media", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
    expect(multipart.status).toBe(201);
    const { id } = await json(multipart);
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    expect((await api("POST", "/api/media", { key, body: { base64: b64, filename: "p.png" } })).status).toBe(201);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input).startsWith("https://img.test/")
        ? new Response(fixtures.png, { headers: { "Content-Type": "image/png" } })
        : real(input, init));
    expect((await api("POST", "/api/media", { key, body: { url: "https://img.test/pic.png" } })).status).toBe(201);
    expect((await json(await api("PATCH", `/api/media/${id}`, { key, body: { alt: "新" } }))).alt).toBe("新");
    expect((await json(await api("GET", "/api/media", { key }))).total).toBe(3);
  });

  it("a member without upload_media gets 403 on upload; DELETE and PUT /api/media/:id are 403 even for an editor", async () => {
    const id = (await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id;
    const writer = await memberKey("jiro", ["write_drafts"]);
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    expect((await api("POST", "/api/media", { key: writer, body: { base64: b64, filename: "p.png" } })).status).toBe(403);
    expect((await api("PATCH", `/api/media/${id}`, { key: writer, body: { alt: "x" } })).status).toBe(403);
    const key = await editor();
    expect((await api("DELETE", `/api/media/${id}`, { key })).status).toBe(403);
    expect((await putMedia(id, key)).status).toBe(403);
    expect((await putMedia("m_bbbbbbbbbbbb", key)).status).toBe(403);
    expect((await json(await api("GET", "/api/media", { key: K }))).items.map((m: { id: string }) => m.id)).toEqual([id]);
  });

  it("a member reads drafts and lists the trash; restoring someone else's published entry needs an editor", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const draft = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "d" } } }));
    const published = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "p" }, status: "published" } }));
    const key = await contributor();
    expect((await api("GET", `/api/news/${draft.id}`, { key })).status).toBe(200);
    expect((await json(await api("GET", "/api/news?status=all", { key }))).total).toBe(2);
    await api("DELETE", `/api/news/${published.id}`, { key: K });
    expect((await json(await api("GET", "/api/trash", { key }))).items).toEqual([expect.objectContaining({ id: published.id })]);
    expect((await api("POST", `/api/trash/${published.id}/restore`, { key })).status).toBe(403);
    expect((await api("POST", `/api/trash/${published.id}/restore`, { key: await editor() })).status).toBe(200);
  });
});

describe("trash and keys", () => {
  it("restore / permanent delete (confirm is a query parameter) / empty the trash", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const a = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const b = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "b" } } }));
    await api("DELETE", `/api/news/${a.id}`, { key: K });
    await api("DELETE", `/api/news/${b.id}`, { key: K });

    expect(await json(await api("POST", `/api/trash/${a.id}/restore`, { key: K }))).toMatchObject({ type: "entry", id: a.id });
    expect((await api("GET", `/api/news/${a.id}`, { key: K })).status).toBe(200);

    // There is no single-item permanent delete: DELETE /api/trash/:id is not a route.
    expect([404, 405]).toContain((await api("DELETE", `/api/trash/${b.id}?confirm=dev-site`, { key: K })).status);
    expect((await api("GET", "/api/trash", { key: K }).then(json)).items).toMatchObject([{ id: b.id }]);

    await api("DELETE", `/api/news/${a.id}`, { key: K });
    expect((await api("DELETE", "/api/trash", { key: K })).status).toBe(400);
    expect(await json(await api("DELETE", "/api/trash?confirm=dev-site", { key: K }))).toEqual({ deleted: 2 });
  });

  it("key creation (201 returns the plain key), list and revoke", async () => {
    const created = await api("POST", "/api/keys", { key: K, body: { name: "lp", role: "read" } });
    expect(created.status).toBe(201);
    const { key, info } = await json(created);
    expect(key).toMatch(/^fcms_read_/);
    expect(info).toMatchObject({ name: "lp", role: "read" });
    const list = await json(await api("GET", "/api/keys", { key: K }));
    expect(list.items).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(key);
    expect((await json(await api("DELETE", `/api/keys/${info.id}`, { key: K }))).revokedAt).toEqual(expect.any(String));
    expect((await api("GET", "/api/collections", { key })).status).toBe(401);
  });

  it("creates a member key, lists its permissions, and a member cannot list keys", async () => {
    const created = await api("POST", "/api/keys", { key: K, body: { name: "hanako", role: "member", permissions: ["write_drafts"] } });
    expect(created.status).toBe(201);
    const { key, info } = await json(created);
    expect(key).toMatch(/^fcms_member_/);
    expect(info).toMatchObject({ name: "hanako", role: "member", permissions: ["write_drafts"] });
    const list = await json(await api("GET", "/api/keys", { key: K }));
    expect(list.items.find((i: { id: string }) => i.id === info.id)).toMatchObject({ permissions: ["write_drafts"] });
    expect((await api("GET", "/api/keys", { key })).status).toBe(403);
    expect((await api("POST", "/api/keys", { key: K, body: { name: "bad", role: "member" } })).status).toBe(422);
  });
});

describe("CORS", () => {
  const preflight = (path: string, origin = "https://lp.test") =>
    SELF.fetch(`https://cms.test${path}`, {
      method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
    });

  it("OPTIONS gets CORS headers", async () => {
    const res = await preflight("/api/news");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,PUT,PATCH,DELETE,OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Authorization,Content-Type");
  });
  it("also set on normal responses, error responses and /media", async () => {
    expect((await api("GET", "/api/collections", { headers: { Origin: "https://lp.test" } })).headers.get("access-control-allow-origin")).toBe("*");
    const err = await api("GET", "/api/nothing/here/at/all", { headers: { Origin: "https://lp.test" } });
    expect(err.status).toBe(404);
    expect(err.headers.get("access-control-allow-origin")).toBe("*");
    const media = await SELF.fetch("https://cms.test/media/m_000000000000", { headers: { Origin: "https://lp.test" } });
    expect(media.status).toBe(404);
    expect(media.headers.get("access-control-allow-origin")).toBe("*");
    expect((await preflight("/media/m_000000000000")).headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("error responses", () => {
  it("an unknown route gives a not_found JSON", async () => {
    const res = await api("GET", "/api/a/b/c/d", { key: K });
    expect(res.status).toBe(404);
    expect((await json(res)).error.code).toBe("not_found");
    const other = await api("PATCH", "/api/collections", { key: K, body: {} });
    expect(other.status).toBe(404);
    expect((await json(other)).error.code).toBe("not_found");
  });

  it("errorResponse: a FemtoError keeps its shape, anything else gives 500 without leaking details", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = errorResponse(new Error("secret db password"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "internal", message: "Internal error" } });
    expect(spy).toHaveBeenCalledOnce();
  });

  it("an unexpected exception gives 500 without leaking details", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(collectionsModule, "listCollections").mockRejectedValue(new Error("secret db password"));
    const res = await api("GET", "/api/collections", { key: K });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: { code: "internal", message: "Internal error" } });
    expect(text).not.toContain("secret");
    expect(spy).toHaveBeenCalled();
  });
});

describe("export / import / reset", () => {
  const emptyHint = "Import works only into an empty site. Run femtocms dev --reset (local) or destroy and deploy (production) first.";

  it("export is admin only; an import restores an empty site and is refused otherwise; POST /api/reset (for destroy) needs confirm", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/news", { key: K, body: { data: { title: "冬" }, slug: "winter", status: "published" } });
    expect((await api("GET", "/api/export")).status).toBe(401);
    const exp = await api("GET", "/api/export", { key: K });
    expect(exp.status).toBe(200);
    const dump = await json(exp);
    expect(dump).toMatchObject({ format: "femtocms-export", version: 1, collections: [{ name: "news" }], entries: [{ slug: "winter" }] });

    const refused = await api("POST", "/api/import", { key: K, body: { data: dump } });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error).toMatchObject({ code: "conflict", hint: emptyHint });

    expect((await api("POST", "/api/reset", { key: K })).status).toBe(400);
    expect((await api("POST", "/api/reset", { key: K, body: { confirm: "wrong" } })).status).toBeGreaterThanOrEqual(400);
    expect(await json(await api("POST", "/api/reset", { key: K, body: { confirm: "dev-site" } }))).toEqual({ trashed: 1 });
    expect((await api("GET", "/api/news/winter")).status).toBe(404);
    expect((await api("DELETE", "/api/trash?confirm=dev-site", { key: K })).status).toBe(200);

    expect(await json(await api("POST", "/api/import", { key: K, body: { data: dump } })))
      .toEqual({ collections: 1, entries: 1, media: 0 });
    expect(await json(await api("GET", "/api/news/winter"))).toMatchObject({ status: "published", data: { title: "冬" } });
  });
  it("the CLI's order works: PUT the file into the empty site, then POST /api/import writes the media row", async () => {
    const id = "m_0123456789ab";
    await SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png" }, body: fixtures.png,
    });
    const data = {
      format: "femtocms-export", version: 1, collections: [], entries: [],
      media: [{ id, filename: "a.png", mimeType: "image/png", width: 1, height: 1, alt: "A", createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    expect(await json(await api("POST", "/api/import", { key: K, body: { data } }))).toEqual({ collections: 0, entries: 0, media: 1 });
    expect(await json(await api("GET", "/api/media", { key: K }))).toMatchObject({ total: 1, items: [{ id, alt: "A", size: fixtures.png.byteLength }] });
  });
  it("an import validation error gives 422 with a path in issues", async () => {
    const res = await api("POST", "/api/import", { key: K, body: { data: { format: "femtocms-export", version: 1, collections: [], entries: [{ id: "x" }], media: [] } } });
    expect(res.status).toBe(422);
    expect((await json(res)).error.issues.map((i: { path: string }) => i.path)).toContain("entries[0].id");
  });
});

describe("filenames containing unpaired surrogates", () => {
  it("a base64 upload gives 201, listing and serving do not give 500, and the URL is encoded correctly", async () => {
    const png = btoa(String.fromCharCode(...fixtures.png));
    const res = await api("POST", "/api/media", { key: K, body: { base64: png, filename: "\ud800.png" } });
    expect(res.status).toBe(201);
    const m = await json(res);
    expect(m.filename).toBe("\ufffd.png");
    expect(m.url).toBe(`https://cms.test/media/${m.id}/%EF%BF%BD.png`);
    const list = await api("GET", "/api/media", { key: K });
    expect(list.status).toBe(200);
    expect((await json(list)).items[0].id).toBe(m.id);
    const file = await SELF.fetch(m.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''%EF%BF%BD.png");
  });

  it("rows that are already stored (including characters replaced by D1) also do not give 500 in the list, serving and entry images", async () => {
    await env.DB.prepare(
      "INSERT INTO media (id, filename, mime_type, size, created_at) VALUES ('m_000000000bad', ?, 'image/png', 1, 'now')",
    ).bind("a\udc00b.png").run();
    await env.MEDIA.put("media/m_000000000bad", fixtures.png);
    const url = /^https:\/\/cms\.test\/media\/m_000000000bad\/a(%EF%BF%BD)+b\.png$/;
    const list = await api("GET", "/api/media", { key: K });
    expect(list.status).toBe(200);
    expect((await json(list)).items[0].url).toMatch(url);
    const file = await SELF.fetch("https://cms.test/media/m_000000000bad/x");
    expect(file.status).toBe(200);
    await api("POST", "/api/collections", { key: K, body: { name: "pages", fields: [{ name: "hero", type: "image" }] } });
    const e = await api("POST", "/api/pages", { key: K, body: { data: { hero: "m_000000000bad" } } });
    expect(e.status).toBe(201);
    expect((await json(e)).data.hero.url).toMatch(url);
  });
});

describe("review requests over HTTP", () => {
  const memberKey = async (name: string, permissions: string[]): Promise<string> =>
    (await json(await api("POST", "/api/keys", { key: K, body: { name, role: "member", permissions } }))).key;

  it("POST and DELETE /api/:c/:id/review return the presented entry; status=pending lists it", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const hanako = await memberKey("hanako", ["write_drafts"]);
    const e = await json(await api("POST", "/api/news", { key: hanako, body: { data: { title: "a" } } }));
    expect(e).toMatchObject({ status: "draft", reviewRequested: false, createdBy: "hanako" });

    const requested = await api("POST", `/api/news/${e.id}/review`, { key: hanako });
    expect(requested.status).toBe(200);
    expect(await json(requested)).toMatchObject({ id: e.id, status: "draft", reviewRequested: true, createdBy: "hanako" });
    expect((await json(await api("GET", "/api/news?status=pending", { key: K }))).items.map((i: { id: string }) => i.id)).toEqual([e.id]);

    const withdrawn = await api("DELETE", `/api/news/${e.id}/review`, { key: hanako });
    expect(withdrawn.status).toBe(200);
    expect(await json(withdrawn)).toMatchObject({ reviewRequested: false });
    expect((await json(await api("GET", "/api/news?status=pending", { key: K }))).total).toBe(0);
  });

  it("read keys and anonymous callers get 401 or 403, a published entry gets 400, a missing entry 404", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const read = (await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }))).key;
    expect((await api("POST", `/api/news/${e.id}/review`)).status).toBe(401);
    expect((await api("POST", `/api/news/${e.id}/review`, { key: read })).status).toBe(403);
    expect((await api("DELETE", `/api/news/${e.id}/review`, { key: read })).status).toBe(403);
    expect((await api("POST", "/api/news/e_000000000000/review", { key: K })).status).toBe(404);
    await api("POST", `/api/news/${e.id}/publish`, { key: K });
    const res = await api("POST", `/api/news/${e.id}/review`, { key: K });
    expect(res.status).toBe(400);
    expect((await json(res)).error.hint).toBe("Only drafts can be sent for review.");
  });

  it("reviewRequested and createdBy are shown to admin and member keys only", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, status: "published" } }));
    const read = (await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }))).key;
    const member = await memberKey("hanako", ["write_drafts"]);
    const anonymous = await json(await api("GET", `/api/news/${e.id}`));
    expect(anonymous).not.toHaveProperty("reviewRequested");
    expect(anonymous).not.toHaveProperty("createdBy");
    expect((await json(await api("GET", "/api/news"))).items[0]).not.toHaveProperty("reviewRequested");
    expect(await json(await api("GET", `/api/news/${e.id}`, { key: read }))).not.toHaveProperty("createdBy");
    for (const key of [K, member]) {
      expect(await json(await api("GET", `/api/news/${e.id}`, { key }))).toMatchObject({ reviewRequested: false, createdBy: "test" });
    }
  });
});

describe("revisions over HTTP", () => {
  const memberKey = async (name: string, permissions: string[]): Promise<string> =>
    (await json(await api("POST", "/api/keys", { key: K, body: { name, role: "member", permissions } }))).key;

  // An entry with two revisions: "a" was replaced by "b" (published), then "b" by "c".
  async function entryWithHistory() {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, slug: "first" } }));
    await api("PATCH", `/api/news/${e.id}`, { key: K, body: { data: { title: "b" } } });
    await api("POST", `/api/news/${e.id}/publish`, { key: K });
    await api("PATCH", `/api/news/${e.id}`, { key: K, body: { data: { title: "c" } } });
    return e.id as string;
  }

  it("an admin key lists, reads and restores revisions", async () => {
    const id = await entryWithHistory();
    const listed = await api("GET", `/api/news/${id}/revisions`, { key: K });
    expect(listed.status).toBe(200);
    const { items } = await json(listed);
    expect(items.map((r: { title: string }) => r.title)).toEqual(["b", "b", "a"]);
    expect(items[0]).toMatchObject({ status: "published", replacedBy: "test", authoredBy: "test" });
    expect(items[0]).not.toHaveProperty("data");

    const oldest = items[2];
    const read = await api("GET", `/api/news/${id}/revisions/${oldest.id}`, { key: K });
    expect(read.status).toBe(200);
    expect(await json(read)).toMatchObject({ id: oldest.id, entryId: id, status: "draft", slug: "first", data: { title: "a" } });

    const restored = await api("POST", `/api/news/${id}/revisions/${oldest.id}/restore`, { key: K });
    expect(restored.status).toBe(200);
    // Restoring keeps the status: the entry stays published.
    expect(await json(restored)).toMatchObject({ id, status: "published", data: { title: "a" }, updatedBy: "test" });
    expect(await json(await api("GET", `/api/news/${id}`, { key: K }))).toMatchObject({ data: { title: "a" } });
    expect((await json(await api("GET", `/api/news/${id}/revisions`, { key: K }))).items).toHaveLength(4);
  });

  it("works by slug, and a missing or foreign revision id is 404", async () => {
    const id = await entryWithHistory();
    const { items } = await json(await api("GET", "/api/news/first/revisions", { key: K }));
    expect(items).toHaveLength(3);
    expect((await api("GET", `/api/news/${id}/revisions/r_000000000000`, { key: K })).status).toBe(404);
    expect((await api("POST", `/api/news/${id}/revisions/r_000000000000/restore`, { key: K })).status).toBe(404);
    expect((await api("GET", "/api/news/e_000000000000/revisions", { key: K })).status).toBe(404);
  });

  it("a single collection uses its entry's id", async () => {
    await api("POST", "/api/collections", { key: K, body: site });
    const first = await json(await api("PUT", "/api/site", { key: K, body: { data: { title: "x" } } }));
    await api("PUT", "/api/site", { key: K, body: { data: { title: "y" } } });
    const { items } = await json(await api("GET", `/api/site/${first.id}/revisions`, { key: K }));
    expect(items).toHaveLength(1);
    const restored = await api("POST", `/api/site/${first.id}/revisions/${items[0].id}/restore`, { key: K });
    expect(await json(restored)).toMatchObject({ id: first.id, data: { title: "x" } });
  });

  it("read keys get 403 and anonymous callers 401 on both reads", async () => {
    const id = await entryWithHistory();
    const { items } = await json(await api("GET", `/api/news/${id}/revisions`, { key: K }));
    const read = (await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }))).key;
    for (const path of [`/api/news/${id}/revisions`, `/api/news/${id}/revisions/${items[0].id}`]) {
      expect((await api("GET", path, { key: read })).status).toBe(403);
      expect((await api("GET", path)).status).toBe(401);
    }
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`)).status).toBe(401);
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`, { key: read })).status).toBe(403);
  });

  it("a contributor reads revisions but cannot restore onto a published entry", async () => {
    const id = await entryWithHistory();
    const hanako = await memberKey("hanako", ["write_drafts"]);
    const { items } = await json(await api("GET", `/api/news/${id}/revisions`, { key: hanako }));
    expect(items).toHaveLength(3);
    expect((await api("GET", `/api/news/${id}/revisions/${items[0].id}`, { key: hanako })).status).toBe(200);
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`, { key: hanako })).status).toBe(403);
    expect(await json(await api("GET", `/api/news/${id}`, { key: K }))).toMatchObject({ data: { title: "c" } });
  });

  it("updatedBy is shown to admin and member keys only", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, status: "published" } }));
    const read = (await json(await api("POST", "/api/keys", { key: K, body: { name: "r", role: "read" } }))).key;
    const member = await memberKey("hanako", ["write_drafts"]);
    expect(await json(await api("GET", `/api/news/${e.id}`))).not.toHaveProperty("updatedBy");
    expect((await json(await api("GET", "/api/news"))).items[0]).not.toHaveProperty("updatedBy");
    expect(await json(await api("GET", `/api/news/${e.id}`, { key: read }))).not.toHaveProperty("updatedBy");
    for (const key of [K, member]) {
      expect(await json(await api("GET", `/api/news/${e.id}`, { key }))).toMatchObject({ createdBy: "test", updatedBy: "test" });
    }
  });
});
