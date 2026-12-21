import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import * as collectionsModule from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { generateKey, hashKey } from "../src/core/key-format";
import { createKey, issueChildKey } from "../src/core/keys";
import { authMiddleware, ctxOf, isCountedWrite, type AuthEnv } from "../src/http/auth";
import { app } from "../src/index";
import { createRenderer } from "../src/render/core.js";
import { errorResponse } from "../src/http/errors";
import { fixtures } from "./fixtures/images";
import { paidFetch } from "./fixtures/plan";
import { userKey } from "./fixtures/users";
import { ROLES_MOVED_HINT } from "../src/core/roles";
import { pinClock } from "./fixtures/clock";
import { OWNER_KEY as K, api, json, withOwner } from "./fixtures/http";

// The owner (u_owner, name "owner", admin) is the admin of every test below; other roles get their own users.
const NOW = "2026-11-26T00:00:00.000Z";

const news = {
  name: "news",
  fields: [{ name: "title", type: "text", required: true }, { name: "body", type: "markdown" }],
};
const site = { name: "site", kind: "single", fields: [{ name: "title", type: "text" }] };

beforeEach(async () => {
  await withOwner(NOW);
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
    expect(list).toMatchObject({ hasMore: false, limit: 10, offset: 0, items: [{ slug: "winter", data: { title: "冬" } }] });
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

  it("publish takes an optional publishedAt body", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const a = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const b = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "b" } } }));
    expect((await api("POST", `/api/news/${a.id}/publish`, { key: K })).status).toBe(200);
    const sched = await api("POST", `/api/news/${b.id}/publish`, { key: K, body: { publishedAt: "2099-01-01T00:00:00Z" } });
    expect(sched.status).toBe(200);
    expect((await json(sched)).publishedAt).toBe("2099-01-01T00:00:00.000Z");
    expect((await api("GET", `/api/news/${b.id}`)).status).toBe(404);
    expect((await json(await api("GET", "/api/news"))).items.map((i: { id: string }) => i.id)).toEqual([a.id]);
    const bad = await api("POST", `/api/news/${b.id}/publish`, { key: K, body: { publishedAt: "tomorrow" } });
    expect(bad.status).toBe(422);
    const err = (await json(bad)).error;
    expect(err.code).toBe("validation_failed");
    expect(err.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "publishedAt" })]));
  });

  it("unpublishAt on create, PATCH (null clears) and the publish body", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const a = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, status: "published", unpublishAt: "2099-01-01T00:00:00Z" } }));
    expect(a.unpublishAt).toBe("2099-01-01T00:00:00.000Z");
    expect((await json(await api("PATCH", `/api/news/${a.id}`, { key: K, body: { unpublishAt: null } }))).unpublishAt).toBeNull();
    const b = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "b" } } }));
    const p = await api("POST", `/api/news/${b.id}/publish`, { key: K, body: { unpublishAt: "2000-01-01T00:00:00Z" } });
    expect(p.status).toBe(422);
    expect((await json(p)).error.issues).toEqual([expect.objectContaining({ path: "unpublishAt" })]);
    const ok = await json(await api("POST", `/api/news/${b.id}/publish`, { key: K, body: { unpublishAt: "2099-06-01T00:00:00Z" } }));
    expect(ok).toMatchObject({ status: "published", unpublishAt: "2099-06-01T00:00:00.000Z" });
    expect((await json(await api("GET", `/api/news/${b.id}`))).unpublishAt).toBe("2099-06-01T00:00:00.000Z");
  });

  it("PATCH / unpublish / DELETE (to the trash) / passing fields and expand", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a", body: "**b**" }, status: "published" } }));
    expect(e).toMatchObject({ status: "published", data: { body: "**b**" } });
    expect(e).not.toHaveProperty("html");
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

describe("list paging", () => {
  it("after and before are not list parameters any more: they are refused like any unknown query parameter", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    for (const title of ["a", "b"]) {
      const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title } } }));
      await api("POST", `/api/news/${e.id}/publish`, { key: K });
    }
    const plain = await json(await api("GET", "/api/news"));
    expect(plain.items.length).toBe(2);
    const res = await api("GET", `/api/news?after=${plain.items[0].id}&before=x`);
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({ code: "bad_request", message: 'Unknown query parameter "after"' });
  });
});

describe("authorization", () => {
  it("a write without a key gives 401, and a write with a reader key gives 403", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const reader = await userKey("reader", "rita");
    const res401 = await api("POST", "/api/news", { body: { data: { title: "x" } } });
    expect(res401.status).toBe(401);
    expect((await json(res401)).error.code).toBe("unauthorized");
    const res403 = await api("POST", "/api/news", { key: reader, body: { data: { title: "x" } } });
    expect(res403.status).toBe(403);
    expect((await json(res403)).error.code).toBe("forbidden");
  });

  it("an invalid or revoked key gives 401", async () => {
    expect((await api("GET", "/api/collections", { key: generateKey() })).status).toBe(401);
    expect((await api("GET", "/api/collections", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("a collection with public:false needs a reader key", async () => {
    await api("POST", "/api/collections", { key: K, body: { ...news, public: false } });
    await api("POST", "/api/news", { key: K, body: { data: { title: "x" }, slug: "x", status: "published" } });
    const key = await userKey("reader", "rita");
    expect((await api("GET", "/api/news")).status).toBe(404);
    expect((await api("GET", "/api/news/x")).status).toBe(404);
    const res = await api("GET", "/api/news", { key });
    expect(res.status).toBe(200);
    expect((await json(res)).items).toHaveLength(1);
  });

  it("authorisation is decided before anything about the collection is told", async () => {
    const path = "/api/nope/e_000000000000";
    const body = { data: { title: "x" } };
    const code = async (res: Response) => [res.status, (await json(res)).error.code];
    expect(await code(await api("PATCH", path, { body }))).toEqual([401, "unauthorized"]);
    expect(await code(await api("PATCH", path, { body, headers: { Authorization: "Bearer garbage" } }))).toEqual([401, "unauthorized"]);
    expect(await code(await api("PATCH", path, { body, key: generateKey() }))).toEqual([401, "unauthorized"]);
    // An unknown key is told so before anything about the body.
    for (const [method, p] of [["PATCH", path], ["POST", "/api/users"], ["POST", "/api/render"], ["POST", "/api/media/prune"]]) {
      expect(await code(await api(method!, p!, { body: "not json", key: generateKey() }))).toEqual([401, "unauthorized"]);
    }
    // ... and before anything about the query.
    for (const p of ["/api/nope/x?limit=abc", "/api/nope/x?limit=abc&preview=t", "/api/nope?limit=abc"]) {
      expect(await code(await api("GET", p, { key: generateKey() }))).toEqual([401, "unauthorized"]);
    }
    expect(await code(await api("PATCH", path, { body, key: await userKey("reader", "rita") }))).toEqual([403, "forbidden"]);
    const contributor = await userKey("contributor", "hanako");
    expect(await code(await api("POST", "/api/nope/x/publish", { key: contributor }))).toEqual([403, "forbidden"]);
    const owner = await api("PATCH", path, { body, key: K });
    expect(owner.status).toBe(404);
    const err = (await json(owner)).error;
    expect(err.code).toBe("not_found");
    expect(err.message).toContain("nope");
  });
});

describe("media", () => {
  it("a multipart form is refused with 400: the raw file goes in the body with ?filename=", async () => {
    const form = new FormData();
    form.set("file", new File([fixtures.png], "dot.png", { type: "image/png" }));
    const res = await SELF.fetch("https://cms.test/api/media", { method: "POST", headers: { Authorization: `Bearer ${K}` }, body: form });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({ code: "bad_request", hint: expect.stringContaining("POST /api/media?filename=") });
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(0);
  });

  it("can be uploaded as JSON base64; neither url nor base64 gives 400, and so does base64 without filename (as on MCP)", async () => {
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    const res = await api("POST", "/api/media", { key: K, body: { base64: b64, filename: "p.png", alt: "x" } });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ filename: "p.png", alt: "x", width: 1 });
    expect((await api("POST", "/api/media", { key: K, body: { alt: "x" } })).status).toBe(400);
    expect((await api("POST", "/api/media", { key: K, body: { base64: b64 } })).status).toBe(400);
  });

  it("can be imported from a JSON url (the external fetch is mocked)", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input).startsWith("https://img.test/")
        ? new Response(fixtures.png, { headers: { "Content-Type": "image/png" } })
        : real(input, init));
    const res = await api("POST", "/api/media", { key: K, body: { url: "https://img.test/a/pic.png" } });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body).toMatchObject({ filename: "pic.png", mimeType: "image/png" });
    expect((await env.DB.prepare("SELECT action, target_id, label FROM activity WHERE action = 'media.upload'").all()).results)
      .toEqual([{ action: "media.upload", target_id: body.id, label: "pic.png" }]);
  });

  it("PUT /api/media/:id stores the file in R2 only (no row) and only into an empty site; the id format is validated", async () => {
    const id = "m_0123456789ab";
    const res = await SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png" }, body: fixtures.png,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id });
    expect((await env.MEDIA.head(`media/${id}`))?.size).toBe(fixtures.png.byteLength);
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(0);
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

  it("upload routes are not read as media ids", async () => {
    const start = await api("POST", "/api/media/uploads", { key: K, body: { filename: "a.bin", size: 10 } });
    expect(start.status).toBe(201);
    const { uploadId } = await json(start);
    const res = await api("GET", `/api/media/uploads/${uploadId}`, { key: K });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ uploadId, partCount: 1, parts: [] });
    const missing = await json(await api("DELETE", "/api/media/uploads/s_000000000000", { key: K }));
    expect(missing.error).toMatchObject({ code: "not_found", message: expect.stringContaining("Upload session") });
  });

  it("the staff media list names the uploader (null when unknown); a public entry's media never does", async () => {
    const hanako = await userKey("contributor", "hanako");
    const up = async (key: string) => (await json(await api("POST", "/api/media?new=1", { key, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id as string;
    const mine = await up(hanako);
    const nobody = await up(K);
    await env.DB.prepare("UPDATE media SET created_by = NULL WHERE id = ?").bind(nobody).run();
    const items = (await json(await api("GET", "/api/media", { key: hanako }))).items as { id: string; createdBy: string | null }[];
    expect(items.map((m) => [m.id, m.createdBy]).sort()).toEqual([[mine, "hanako"], [nobody, null]].sort());
    await api("POST", "/api/collections", { key: K, body: { name: "pics", public: true, fields: [{ name: "title", type: "text" }, { name: "photo", type: "image" }] } });
    await api("POST", "/api/pics", { key: K, body: { data: { title: "t", photo: mine }, status: "published" } });
    const pub = await json(await api("GET", "/api/pics"));
    expect(pub.items[0].data.photo).toMatchObject({ id: mine });
    expect(pub.items[0].data.photo).not.toHaveProperty("createdBy");
  });

  it("list, PATCH(alt) and delete; writes need an admin key", async () => {
    const id = (await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id;
    const list = await json(await api("GET", "/api/media", { key: K }));
    expect(list).toMatchObject({ hasMore: false, limit: 10, offset: 0, items: [{ id }] });
    expect((await json(await api("PATCH", `/api/media/${id}`, { key: K, body: { alt: "新" } }))).alt).toBe("新");
    expect((await api("GET", "/api/media")).status).toBe(401);
    expect(await json(await api("POST", "/api/media/delete", { key: K, body: { ids: [id] } }))).toEqual({ trashed: [id] });
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(0);
  });

  // 0.35.0: the guard that named POST /api/media/delete is gone; the request gets the answer any missing collection gets.
  it("DELETE /api/media/:id is not a route: 404, and the media stays", async () => {
    const id = (await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id;
    for (const path of [`/api/media/${id}`, `/api/media/${id}?force=1`]) {
      const res = await api("DELETE", path, { key: K });
      expect(res.status).toBe(404);
      expect((await json(res)).error).toMatchObject({ code: "not_found", message: 'Collection "media" not found' });
    }
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toMatchObject([{ id }]);
  });

  it("POST /api/media/delete moves several ids and answers { trashed }; force and permanent must be booleans; a reader gets 403, a contributor 403 on media it did not upload", async () => {
    const upload = async (key = K) =>
      (await json(await api("POST", "/api/media?new=1", { key, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id as string;
    const [a, b] = [await upload(), await upload()];
    const readerKey = await userKey("reader", "site");
    const contributorKey = await userKey("contributor", "hanako");
    expect((await api("POST", "/api/media/delete", { key: readerKey, body: { ids: [a] } })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: readerKey, body: [] })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: contributorKey, body: { ids: [a, b] } })).status).toBe(403);
    for (const body of [{ ids: [a], force: "yes" }, { ids: [a], permanent: 1 }]) {
      const bad = await api("POST", "/api/media/delete", { key: K, body });
      expect(bad.status).toBe(422);
      expect((await json(bad)).error.issues).toMatchObject([{ path: Object.keys(body)[1] }]);
    }
    expect((await api("POST", "/api/media/delete", { key: K, body: { ids: [a], force: true, permanent: true } })).status).toBe(422);
    const res = await api("POST", "/api/media/delete", { key: K, body: { ids: [a, b] } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ trashed: [a, b] });
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(0);
    const c = await upload();
    const managerKey = await userKey("manager", "mia");
    expect(await json(await api("POST", "/api/media/delete", { key: managerKey, body: { ids: [c] } }))).toEqual({ trashed: [c] });
    expect((await api("POST", `/api/trash/${c}/restore`, { key: managerKey })).status).toBe(200);
    expect(await json(await api("POST", "/api/media/prune", { key: managerKey }))).toMatchObject({ applied: false });
    // The uploader deletes its own unused media for good: { deleted }, and it is gone, not in the trash.
    const own = await upload(contributorKey);
    expect(await json(await api("POST", "/api/media/delete", { key: contributorKey, body: { ids: [own], permanent: true } }))).toEqual({ deleted: [own] });
    expect((await json(await api("GET", "/api/trash", { key: K }))).items.map((i: { id: string }) => i.id)).not.toContain(own);
  });
});

describe("media prune and usage", () => {
  // ?new=1: the same bytes each time, so without it the second upload would return the first item.
  const upload = async (filename: string) =>
    (await json(await api("POST", "/api/media?new=1", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename } }))).id as string;
  const backdate = (id: string) => env.DB.prepare("UPDATE media SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();

  it("POST /api/media/prune lists by default and moves with apply; a non-boolean apply is a validation error; contributors get 403", async () => {
    const old = await upload("old.png");
    await upload("new.png");
    await backdate(old);

    const listed = await api("POST", "/api/media/prune", { key: K });
    expect(listed.status).toBe(200);
    expect(await json(listed)).toEqual({
      applied: false, count: 1, bytes: fixtures.png.byteLength, swept: [],
      items: [{ id: old, filename: "old.png", size: fixtures.png.byteLength, createdAt: "2020-01-01T00:00:00.000Z" }],
    });
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(2);

    const applied = await json(await api("POST", "/api/media/prune", { key: K, body: { apply: true } }));
    expect(applied).toMatchObject({ applied: true, count: 1, items: [{ id: old }] });
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(1);
    expect((await json(await api("GET", "/api/trash", { key: K }))).items).toMatchObject([{ type: "media", id: old }]);

    const bad = await api("POST", "/api/media/prune", { key: K, body: { apply: "yes" } });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error.issues).toMatchObject([{ path: "apply", expected: "boolean", received: "yes" }]);
    // ignoreTrashed was removed in 0.21.0: it is an unknown property like any other (0.35.0 dropped the old-CLI hint), and nothing is pruned
    for (const body of [{ ignoreTrashed: true }, { apply: true, ignoreTrashed: false }]) {
      const unknown = await api("POST", "/api/media/prune", { key: K, body });
      expect(unknown.status).toBe(422);
      expect((await json(unknown)).error).toMatchObject({
        code: "validation_failed", issues: [{ path: "ignoreTrashed", message: "unknown property", expected: "apply" }],
      });
      expect((await json(await api("POST", "/api/media/prune", { key: K, body }))).error.hint ?? "").not.toContain("0.21.0");
    }
    expect((await api("POST", "/api/media/prune", { key: K, body: [] })).status).toBe(400);

    expect((await api("POST", "/api/media/prune", { key: await userKey("editor", "taro") })).status).toBe(200);
    expect((await api("POST", "/api/media/prune", { key: await userKey("contributor", "hanako") })).status).toBe(403);
    expect((await api("POST", "/api/media/prune")).status).toBe(401);
  });

  it("GET /api/usage returns the usage shape; reader gets 403, no key gets 401", async () => {
    const id = await upload("a.png");
    await backdate(id);
    const usage = await json(await api("GET", "/api/usage", { key: K }));
    expect(usage).toMatchObject({
      database: { bytes: expect.toSatisfy((v: unknown) => v === null || typeof v === "number") },
      media: { count: 1, bytes: fixtures.png.byteLength, unused: { count: 1, bytes: fixtures.png.byteLength }, inUse: { count: 0 }, recent: { count: 0 }, trashed: { count: 0 } },
      entries: { count: 0, drafts: 0, trashed: 0, revisions: 0 },
    });
    expect(Object.keys(usage).sort()).toEqual(["database", "databaseWarning", "entries", "media", "storageWarning"]);
    expect((await api("GET", "/api/usage", { key: await userKey("contributor", "hanako") })).status).toBe(200);
    expect((await api("GET", "/api/usage", { key: await userKey("reader", "rita") })).status).toBe(403);
    expect((await api("GET", "/api/usage")).status).toBe(401);
  });
});

describe("contributor and editor keys: media, trash and drafts", () => {
  const contributor = () => userKey("contributor", "hanako");
  const editor = () => userKey("editor", "taro");
  const putMedia = (id: string, key: string) =>
    SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${key}`, "Content-Type": "image/png" }, body: fixtures.png,
    });

  it("a contributor uploads (raw, base64, URL import) and lists media, but PATCH alt is 403 (alt is public); an editor may", async () => {
    const key = await contributor();
    const raw = await SELF.fetch("https://cms.test/api/media?filename=dot.png", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "image/png" }, body: fixtures.png,
    });
    expect(raw.status).toBe(201);
    const { id } = await json(raw);
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    // ?new=1: the same bytes as the raw upload, which would otherwise be returned (200).
    expect((await api("POST", "/api/media?new=1", { key, body: { base64: b64, filename: "p.png" } })).status).toBe(201);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input).startsWith("https://img.test/")
        ? new Response(fixtures.png, { headers: { "Content-Type": "image/png" } })
        : real(input, init));
    expect((await api("POST", "/api/media?new=1", { key, body: { url: "https://img.test/pic.png" } })).status).toBe(201);
    const patched = await api("PATCH", `/api/media/${id}`, { key, body: { alt: "新" } });
    expect(patched.status).toBe(403);
    expect((await json(patched)).error.code).toBe("forbidden");
    expect((await json(await api("PATCH", `/api/media/${id}`, { key: await editor(), body: { alt: "新" } }))).alt).toBe("新");
    expect((await json(await api("GET", "/api/media", { key }))).items).toHaveLength(3);
  });

  it("a reader gets 403 on upload; a contributor cannot delete media it did not upload; PUT /api/media/:id is 403 even for an editor", async () => {
    const id = (await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }))).id;
    const writer = await userKey("reader", "rita");
    const b64 = btoa(String.fromCharCode(...fixtures.png));
    expect((await api("POST", "/api/media", { key: writer, body: { base64: b64, filename: "p.png" } })).status).toBe(403);
    expect((await api("PATCH", `/api/media/${id}`, { key: writer, body: { alt: "x" } })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: await contributor(), body: { ids: [id] } })).status).toBe(403);
    const key = await editor();
    expect((await putMedia(id, key)).status).toBe(403);
    expect((await putMedia("m_bbbbbbbbbbbb", key)).status).toBe(403);
    expect((await json(await api("GET", "/api/media", { key: K }))).items.map((m: { id: string }) => m.id)).toEqual([id]);
  });

  it("a contributor reads its own drafts and lists the trash; restoring someone else's published entry needs an editor", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const other = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "o" } } }));
    const published = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "p" }, status: "published" } }));
    const key = await contributor();
    const draft = await json(await api("POST", "/api/news", { key, body: { data: { title: "d" } } }));
    expect((await api("GET", `/api/news/${draft.id}`, { key })).status).toBe(200);
    expect((await api("GET", `/api/news/${other.id}`, { key })).status).toBe(404);
    expect((await json(await api("GET", "/api/news?status=all", { key }))).items).toHaveLength(2);
    await api("DELETE", `/api/news/${published.id}`, { key: K });
    expect((await json(await api("GET", "/api/trash", { key }))).items).toEqual([expect.objectContaining({ id: published.id })]);
    expect((await api("POST", `/api/trash/${published.id}/restore`, { key })).status).toBe(403);
    expect((await api("POST", `/api/trash/${published.id}/restore`, { key: await editor() })).status).toBe(200);
  });
});

describe("trash", () => {
  it("restore / empty the trash (no confirmation, and a stale confirm parameter is ignored)", async () => {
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
    expect(await json(await api("DELETE", "/api/trash", { key: K }))).toEqual({ deleted: 2 });
    const c = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "c" } } }));
    await api("DELETE", `/api/news/${c.id}`, { key: K });
    expect(await json(await api("DELETE", "/api/trash?confirm=anything", { key: K }))).toEqual({ deleted: 1 });
  });
  it("a manager key empties the trash; an editor key gets 403", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const a = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    await api("DELETE", `/api/news/${a.id}`, { key: K });
    const refused = await api("DELETE", "/api/trash", { key: await userKey("editor", "taro") });
    expect(refused.status).toBe(403);
    expect((await json(refused)).error).toMatchObject({ code: "forbidden", hint: "Ask a manager or admin to do this." });
    expect((await api("GET", "/api/trash", { key: K }).then(json)).items).toHaveLength(1);
    expect(await json(await api("DELETE", "/api/trash", { key: await userKey("manager", "mia") }))).toEqual({ deleted: 1 });
  });
});

describe("me, users and keys", () => {
  const roles = ["reader", "contributor", "editor"] as const;
  const keyOf = (role: (typeof roles)[number]) => userKey(role, `${role}-user`);

  it("GET /api/me returns the caller for every role and 401 without a key", async () => {
    const res = await api("GET", "/api/me", { key: K });
    expect(res.status).toBe(200);
    const limits = { plan: "free", caps: { list: 100, batch: 25 } };
    const me = await json(res);
    expect(me).toEqual({ user: { id: "u_owner", name: "owner", roles: { "*": "admin" }, canInvite: false, role: "admin" }, ...limits });
    expect("limits" in me).toBe(false);
    for (const role of roles) {
      expect(await json(await api("GET", "/api/me", { key: await keyOf(role) }))).toEqual({
        user: { id: `u_${role}-user`, name: `${role}-user`, roles: { "*": role }, canInvite: false, role }, ...limits,
      });
    }
    const anonymous = await api("GET", "/api/me");
    expect(anonymous.status).toBe(401);
    expect((await json(anonymous)).error).toMatchObject({ code: "unauthorized", hint: expect.any(String) });
    expect((await api("GET", "/api/me", { key: generateKey() })).status).toBe(401);
  });

  it("GET /api/me shows the stored table, keyRoles and the effective strongest role", async () => {
    const mia = await userKey({ "*": "manager" }, "mia");
    const made = await json(await api("POST", "/api/keys", { key: mia, body: { label: "script" } }));
    await env.DB.prepare("UPDATE keys SET roles = ? WHERE id = ?").bind('{"*":"editor"}', made.info.id).run();
    expect((await json(await api("GET", "/api/me", { key: made.key }))).user).toEqual({
      id: "u_mia", name: "mia", roles: { "*": "manager" }, keyRoles: { "*": "editor" }, canInvite: false, role: "editor",
    });
    const root = (await json(await api("GET", "/api/me", { key: mia }))).user;
    expect(root).toEqual({ id: "u_mia", name: "mia", roles: { "*": "manager" }, canInvite: false, role: "manager" });
    expect("keyRoles" in root).toBe(false);
  });

  it("every /api/users route and creating keys needs a manager or admin: editor, contributor and reader get 403, no key gets 401 (listing and revoking keys is also their own: see own-keys.test.ts)", async () => {
    const { user } = await json(await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } }));
    const { info } = await json(await api("POST", `/api/users/${user.id}/keys`, { key: K }));
    const calls: [string, string, unknown?][] = [
      ["GET", "/api/users"],
      ["POST", "/api/users", { name: "Jiro", roles: { "*": "reader" } }],
      ["PATCH", `/api/users/${user.id}`, { roles: { "*": "reader" } }],
      ["DELETE", `/api/users/${user.id}`],
      ["POST", `/api/users/${user.id}/keys`, {}],
    ];
    for (const role of roles) {
      const key = await keyOf(role);
      for (const [method, path, body] of calls) {
        const res = await api(method, path, { key, body });
        expect(res.status, `${role} ${method} ${path}`).toBe(403);
        expect((await json(res)).error.code).toBe("forbidden");
      }
      // Their own keys only: another user's key is not theirs to revoke or to see.
      expect((await api("DELETE", `/api/keys/${info.id}`, { key })).status, `${role} DELETE key`).toBe(404);
    }
    for (const [method, path, body] of [...calls, ["GET", "/api/keys"], ["DELETE", `/api/keys/${info.id}`]] as [string, string, unknown?][]) {
      expect((await api(method, path, { body })).status, `${method} ${path}`).toBe(401);
    }
    // Nothing above changed anything.
    expect(await json(await api("GET", "/api/users", { key: K }))).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: user.id, roles: { "*": "editor" }, removedAt: null })]),
    });
    expect((await json(await api("GET", "/api/keys", { key: K }))).items.find((k: { id: string }) => k.id === info.id).revokedAt).toBeNull();
  });

  it("POST and PATCH /api/users take roles: a submitter table names its collections, a manager table has no other entry", async () => {
    const bad = await api("POST", "/api/users", { key: K, body: { name: "form", roles: { "*": "submitter" } } });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error.issues).toEqual([expect.objectContaining({ path: "roles.*" })]);
    const added = await api("POST", "/api/users", { key: K, body: { name: "form", roles: { inquiries: "submitter" } } });
    expect(added.status).toBe(201);
    expect((await json(added)).user).toMatchObject({ name: "form", roles: { inquiries: "submitter" } });
    const patched = await api("PATCH", "/api/users/form", { key: K, body: { roles: { inquiries: "submitter", orders: "submitter" } } });
    expect(patched.status).toBe(200);
    expect((await json(patched)).user.roles).toEqual({ inquiries: "submitter", orders: "submitter" });
    const key = await api("POST", "/api/users/form/keys", { key: K });
    expect((await json(key)).info.limits).not.toBeNull();
    const refused = await api("PATCH", "/api/users/form", { key: K, body: { roles: { "*": "editor" } } });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.hint).toBe("Revoke its keys first (keys revoke), then change the roles.");
    const manager = await api("POST", "/api/users", { key: K, body: { name: "boss", roles: { "*": "manager", news: "editor" } } });
    expect(manager.status).toBe(422);
    const mia = await userKey("manager", "mia");
    const reach = await api("PATCH", "/api/users/form", { key: mia, body: { name: "x" } });
    expect(reach.status).toBe(403);
    expect((await json(reach)).error.message).toBe("A manager cannot change a submitter");
  });

  it("role and collections in a user body are refused with the 0.36.0 hint", async () => {
    await api("POST", "/api/users", { key: K, body: { name: "a2", roles: { "*": "editor" } } });
    for (const [method, path, body, field] of [
      ["POST", "/api/users", { name: "a", role: "editor" }, "role"],
      ["PATCH", "/api/users/a2", { collections: ["news"] }, "collections"],
    ] as const) {
      const res = await api(method, path, { key: K, body });
      expect(res.status, `${method} ${path}`).toBe(422);
      const { error } = await json(res);
      expect(error.issues.map((i: { path: string }) => i.path)).toEqual([field]);
      expect(error.hint).toBe(ROLES_MOVED_HINT);
    }
    expect((await json(await api("GET", "/api/users", { key: K }))).items.map((u: { name: string }) => u.name).sort()).toEqual(["a2", "owner"]);
  });

  it("a manager key manages people over HTTP", async () => {
    const mia = await userKey("manager", "mia");
    const added = await api("POST", "/api/users", { key: mia, body: { name: "ed", roles: { "*": "editor" } } });
    expect(added.status).toBe(201);
    const ed = (await json(added)).user;
    const admin = await api("POST", "/api/users", { key: mia, body: { name: "x", roles: { "*": "admin" } } });
    expect(admin.status).toBe(403);
    expect((await json(admin)).error).toMatchObject({ code: "forbidden", message: "A manager cannot give the admin role" });
    const rename = await api("PATCH", "/api/users/owner", { key: mia, body: { name: "x" } });
    expect(rename.status).toBe(403);
    expect((await json(rename)).error).toMatchObject({
      code: "forbidden", message: "A manager cannot change an admin", hint: "Only an admin can change an admin. Ask the site's administrator.",
    });
    expect((await api("DELETE", "/api/users/owner", { key: mia })).status).toBe(403);
    const edKey = await api("POST", "/api/users/ed/keys", { key: mia });
    expect(edKey.status).toBe(201);
    const keys = (await json(await api("GET", "/api/keys", { key: mia }))).items as { user: { name: string } }[];
    expect(keys.map((k) => k.user.name).sort()).toEqual(["ed", "mia"]);
    const users = (await json(await api("GET", "/api/users", { key: mia }))).items as { id: string; name: string }[];
    expect(users.map((u) => u.name)).toEqual(expect.arrayContaining(["owner", "mia", "ed"]));
    expect(users.find((u) => u.id === "u_owner")).toMatchObject({ name: "owner", removedAt: null });
    expect(users.find((u) => u.id === ed.id)).toMatchObject({ roles: { "*": "editor" } });
  });

  it("POST /api/users returns { user, restored }; a removed name is revived and an active name is a conflict", async () => {
    const created = await api("POST", "/api/users", { key: K, body: { name: "  Hana ", roles: { "*": "contributor" } } });
    expect(created.status).toBe(201);
    const first = await json(created);
    expect(first).toEqual({
      user: {
        id: expect.stringMatching(/^u_[0-9a-z]{12}$/), name: "Hana", roles: { "*": "contributor" }, canInvite: false, invitedBy: null,
        createdAt: expect.any(String), removedAt: null,
      },
      restored: false,
    });

    const clash = await api("POST", "/api/users", { key: K, body: { name: "HANA", roles: { "*": "editor" } } });
    expect(clash.status).toBe(409);
    expect((await json(clash)).error).toMatchObject({ code: "conflict", hint: expect.stringContaining("users update Hana --roles <table>") });

    expect((await api("DELETE", `/api/users/${first.user.id}`, { key: K })).status).toBe(200);
    const revived = await api("POST", "/api/users", { key: K, body: { name: "hana", roles: { "*": "editor" } } });
    expect(revived.status).toBe(200);
    expect(await json(revived)).toMatchObject({ user: { id: first.user.id, roles: { "*": "editor" }, removedAt: null }, restored: true });

    for (const body of [{ roles: { "*": "editor" } }, { name: "x" }, { name: "x", roles: { "*": "boss" } }, { name: " ", roles: { "*": "reader" } }, { name: "x", roles: { "*": "member" } }]) {
      const res = await api("POST", "/api/users", { key: K, body });
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect((await json(res)).error.code).toBe("validation_failed");
    }
  });

  it("GET /api/users lists newest first with removed users included", async () => {
    const a = (await json(await api("POST", "/api/users", { key: K, body: { name: "Aki", roles: { "*": "reader" } } }))).user;
    const b = (await json(await api("POST", "/api/users", { key: K, body: { name: "Ben", roles: { "*": "editor" } } }))).user;
    await api("DELETE", `/api/users/${a.id}`, { key: K });
    const { items } = await json(await api("GET", "/api/users", { key: K }));
    expect(items.map((u: { id: string }) => u.id)).toEqual([b.id, a.id, "u_owner"]);
    expect(items[1]).toMatchObject({ name: "Aki", removedAt: expect.any(String) });
  });

  it("PATCH /api/users/Hana finds hana; the owner's role cannot change; DELETE is idempotent and the owner stays", async () => {
    const { user } = await json(await api("POST", "/api/users", { key: K, body: { name: "hana", roles: { "*": "contributor" } } }));
    const byName = await api("PATCH", "/api/users/Hana", { key: K, body: { roles: { "*": "editor" } } });
    expect(byName.status).toBe(200);
    expect(await json(byName)).toEqual({ user: { ...user, roles: { "*": "editor" } } });
    expect(await json(await api("PATCH", `/api/users/${user.id}`, { key: K, body: { name: "Hanako" } }))).toMatchObject({ user: { name: "Hanako", roles: { "*": "editor" } } });
    expect((await api("PATCH", "/api/users/Hanako", { key: K, body: {} })).status).toBe(400);
    expect((await api("PATCH", "/api/users/Hanako", { key: K, body: { name: "OWNER" } })).status).toBe(409);
    expect((await api("PATCH", "/api/users/nobody", { key: K, body: { roles: { "*": "reader" } } })).status).toBe(404);

    expect((await api("PATCH", "/api/users/u_owner", { key: K, body: { roles: { "*": "reader" } } })).status).toBe(409);
    const removeOwner = await api("DELETE", "/api/users/owner", { key: K });
    expect(removeOwner.status).toBe(409);
    expect((await json(removeOwner)).error.code).toBe("conflict");

    const removed = await api("DELETE", "/api/users/hanako", { key: K });
    expect(removed.status).toBe(200);
    const again = await json(await api("DELETE", `/api/users/${user.id}`, { key: K }));
    expect(again).toEqual({ user: expect.objectContaining({ id: user.id, removedAt: expect.any(String) }) });
    expect((await json(removed)).user.removedAt).toBe(again.user.removedAt);
    expect((await api("DELETE", "/api/users/nobody", { key: K })).status).toBe(404);
  });

  it("a removed user's key gets 401 at once", async () => {
    const { user } = await json(await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } }));
    const { key } = await json(await api("POST", `/api/users/${user.id}/keys`, { key: K }));
    expect((await api("GET", "/api/me", { key })).status).toBe(200);
    await api("DELETE", `/api/users/${user.id}`, { key: K });
    expect((await api("GET", "/api/me", { key })).status).toBe(401);
  });

  it("POST /api/users/:user/keys returns the plain key once; GET /api/keys lists, filters by user and never shows hashes", async () => {
    const { user } = await json(await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "reader" } } }));
    const created = await api("POST", "/api/users/Hana/keys", { key: K });
    expect(created.status).toBe(201);
    const { key, info } = await json(created);
    expect(key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(info).toMatchObject({ user: { id: user.id, name: "Hana" }, prefix: key.slice(0, 16), revokedAt: null, lastUsedAt: null });

    const all = await json(await api("GET", "/api/keys", { key: K }));
    expect(all.items).toHaveLength(2);
    expect(JSON.stringify(all)).not.toContain(key);
    expect(JSON.stringify(all)).not.toContain("hash");
    const mine = await json(await api("GET", "/api/keys?user=hana", { key: K }));
    expect(mine.items).toEqual([info]);
    expect((await api("GET", "/api/keys?user=nobody", { key: K })).status).toBe(404);

    expect((await api("GET", "/api/me", { key })).status).toBe(200);
    expect((await json(await api("DELETE", `/api/keys/${info.id}`, { key: K }))).revokedAt).toEqual(expect.any(String));
    expect((await api("GET", "/api/me", { key })).status).toBe(401);
    expect((await api("DELETE", "/api/keys/k_000000000000", { key: K })).status).toBe(404);
  });

  it("POST /api/users/:user/keys stores a trimmed label and returns it; GET /api/keys lists it; a bad label is 422", async () => {
    await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } });
    const created = await json(await api("POST", "/api/users/Hana/keys", { key: K, body: { label: " claude-code " } }));
    expect(created.info.label).toBe("claude-code");
    const plain = await json(await api("POST", "/api/users/Hana/keys", { key: K }));
    expect(plain.info.label).toBeNull();
    const blank = await json(await api("POST", "/api/users/Hana/keys", { key: K, body: { label: "" } }));
    expect(blank.info.label).toBeNull();
    const nul = await api("POST", "/api/users/Hana/keys", { key: K, body: { label: null } });
    expect(nul.status).toBe(201);
    expect((await json(nul)).info.label).toBeNull();
    const { items } = await json(await api("GET", "/api/keys?user=Hana", { key: K }));
    expect(items.map((k: { label: string | null }) => k.label)).toEqual([null, null, null, "claude-code"]);
    expect(items.find((k: { id: string }) => k.id === created.info.id)).toEqual(created.info);

    for (const label of ["x".repeat(65), "a\nb", 5]) {
      const bad = await api("POST", "/api/users/Hana/keys", { key: K, body: { label } });
      expect(bad.status).toBe(422);
      expect((await json(bad)).error.issues[0].path).toBe("label");
    }
    expect((await json(await api("GET", "/api/keys?user=Hana", { key: K }))).items).toHaveLength(4);
  });

  it("POST /api/users/:user/keys takes expiresAt and limits; bad ones are 422 on their path and write no key", async () => {
    await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } });
    const made = await api("POST", "/api/users/Hana/keys", { key: K, body: { expiresAt: "2999-01-31", limits: ["5/minute", "100/day"] } });
    expect(made.status).toBe(201);
    const { info } = await json(made);
    expect(info).toMatchObject({ expiresAt: "2999-02-01T00:00:00.000Z", expired: false, limits: ["5/minute", "100/day"] });
    const listed = (await json(await api("GET", "/api/keys?user=Hana", { key: K }))).items;
    expect(listed).toEqual([info]);
    for (const [body, path] of [
      [{ expiresAt: "2020-01-01" }, "expiresAt"], [{ expiresAt: 5 }, "expiresAt"], [{ limits: ["5/week"] }, "limits[0]"], [{ limits: "5/day" }, "limits"],
    ] as const) {
      const bad = await api("POST", "/api/users/Hana/keys", { key: K, body });
      expect(bad.status).toBe(422);
      expect((await json(bad)).error.issues[0].path).toBe(path);
    }
    expect((await json(await api("GET", "/api/keys?user=Hana", { key: K }))).items).toHaveLength(1);
    // The owner's keys cannot have limits.
    const owner = await api("POST", "/api/users/owner/keys", { key: K, body: { limits: ["5/minute"] } });
    expect(owner.status).toBe(400);
  });

  it("POST /api/users/:user/keys with replace revokes the others; an unknown user is 404 with the users add hint", async () => {
    await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } });
    const first = await json(await api("POST", "/api/users/Hana/keys", { key: K }));
    const second = await json(await api("POST", "/api/users/Hana/keys", { key: K, body: { replace: true } }));
    expect((await api("GET", "/api/me", { key: first.key })).status).toBe(401);
    expect((await api("GET", "/api/me", { key: second.key })).status).toBe(200);
    const { items } = await json(await api("GET", "/api/keys?user=Hana", { key: K }));
    expect(items.filter((k: { revokedAt: string | null }) => k.revokedAt === null).map((k: { id: string }) => k.id)).toEqual([second.info.id]);

    const unknown = await api("POST", "/api/users/Jiro/keys", { key: K });
    expect(unknown.status).toBe(404);
    expect((await json(unknown)).error).toMatchObject({ code: "not_found", hint: "Run users add Jiro --roles ... first." });
    expect((await json(await api("GET", "/api/users", { key: K }))).items.map((u: { name: string }) => u.name)).toEqual(["Hana", "owner"]);

    const bad = await api("POST", "/api/users/Hana/keys", { key: K, body: { replace: "yes" } });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error.issues[0].path).toBe("replace");
    expect((await api("POST", "/api/users/Hana/keys", { key: K, body: "{oops" })).status).toBe(400);
  });

  it("the owner's last active key cannot be revoked, but --replace on the owner works", async () => {
    const { items } = await json(await api("GET", "/api/keys", { key: K }));
    const refused = await api("DELETE", `/api/keys/${items[0].id}`, { key: K });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.hint).toContain("keys create owner --replace");
    const rotated = await json(await api("POST", "/api/users/owner/keys", { key: K, body: { replace: true } }));
    expect((await api("GET", "/api/me", { key: K })).status).toBe(401);
    expect((await api("GET", "/api/me", { key: rotated.key })).status).toBe(200);
  });

  it("users and me are reserved collection names", async () => {
    for (const name of ["users", "me"]) {
      const res = await api("POST", "/api/collections", { key: K, body: { name, fields: [{ name: "title", type: "text" }] } });
      expect(res.status, name).toBe(422);
      expect((await json(res)).error.issues[0]).toMatchObject({ path: "name", message: expect.stringContaining("reserved") });
    }
    // members stays free for content, and openapi.json is not reserved any more.
    expect((await api("POST", "/api/collections", { key: K, body: { name: "members", fields: [{ name: "title", type: "text" }] } })).status).toBe(201);
  });

  it("an expired key answers 401 key_expired; one expiring later works", async () => {
    const expired = await userKey("editor", "old");
    const later = await userKey("editor", "new");
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE user_id = 'u_old'").bind("2020-01-01T00:00:00.000Z").run();
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE user_id = 'u_new'").bind("2999-01-01T00:00:00.000Z").run();
    const res = await api("GET", "/api/me", { key: expired });
    expect([res.status, (await json(res)).error]).toEqual([
      401, { code: "key_expired", message: "This API key has expired", hint: "Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin." },
    ]);
    expect((await api("GET", "/api/me", { key: later })).status).toBe(200);
    expect((await json(await api("GET", "/api/me", { key: later }))).user).toEqual({ id: "u_new", name: "new", roles: { "*": "editor" }, canInvite: false, role: "editor" });
  });

  it("POST /api/keys makes a child key of the caller's own key, so a body for another user's key (name, role) is refused", async () => {
    const res = await api("POST", "/api/keys", { key: K, body: { name: "x", role: "reader" } });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { issues: { path: string; message: string }[] } }).error.issues.map((i) => i.path)).toEqual(["name", "role"]);
  });

  it("the calling key is on the context: its label, else its prefix; a connection key's label is its client name", async () => {
    const probe = new Hono<AuthEnv>().use(authMiddleware).get("/", async (c) => c.json((await ctxOf(c)).key ?? "none"));
    const keyOn = async (key?: string) =>
      (await probe.request("https://cms.test/", { headers: key ? { Authorization: `Bearer ${key}` } : {} }, env)).json();
    const owner = createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" });

    const labelled = await createKey(owner, "owner", { label: "claude-code" });
    expect(await keyOn(labelled.key)).toEqual({ id: labelled.info.id, connection: "claude-code", rootId: labelled.info.id, limits: null, expiresAt: null, where: null, ownWhere: null, hash: await hashKey(labelled.key) });
    const bare = await createKey(owner, "owner");
    expect(await keyOn(bare.key)).toEqual({ id: bare.info.id, connection: bare.info.prefix, rootId: bare.info.id, limits: null, expiresAt: null, where: null, ownWhere: null, hash: await hashKey(bare.key) });
    const child = (await issueChildKey(owner, { parentKeyId: bare.info.id, clientId: "client_1", label: "Claude" }))!;
    expect(await keyOn(child.key)).toEqual({ id: child.info.id, connection: "Claude", rootId: bare.info.id, limits: null, expiresAt: null, where: null, ownWhere: null, hash: await hashKey(child.key) });
    // The rule that applies from the root: a connection key's is its parent's; its own rule (none) is `ownWhere`.
    await env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind('{"host":["cms.test"]}', bare.info.id).run();
    expect(await keyOn(child.key)).toMatchObject({ id: child.info.id, where: { host: ["cms.test"] }, ownWhere: null });
    expect(await keyOn()).toBe("none");
  });
});

describe("a contributor or reader cannot change the public site over HTTP", () => {
  it("publish, unpublish, create published, edit published, trash or restore published, restore a revision, PUT a single, delete media: all 403", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/collections", { key: K, body: site });
    const live = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "live" }, slug: "live", status: "published" } }));
    await api("PATCH", `/api/news/${live.id}`, { key: K, body: { data: { title: "live 2" } } });
    const trashed = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "gone" }, status: "published" } }));
    await api("DELETE", `/api/news/${trashed.id}`, { key: K });
    const draft = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "draft" } } }));
    await api("PUT", "/api/site", { key: K, body: { data: { title: "home" }, status: "published" } });
    const media = await json(await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } }));
    const { items: revisions } = await json(await api("GET", `/api/news/${live.id}/revisions`, { key: K }));

    const attempts: [string, string, unknown?][] = [
      ["POST", `/api/news/${draft.id}/publish`],
      ["POST", `/api/news/${live.id}/unpublish`],
      ["POST", "/api/news", { data: { title: "x" }, status: "published" }],
      ["PATCH", `/api/news/${live.id}`, { data: { title: "hacked" } }],
      ["DELETE", `/api/news/${live.id}`],
      ["POST", `/api/trash/${trashed.id}/restore`],
      ["POST", `/api/news/${live.id}/revisions/${revisions[0].id}/restore`],
      ["PUT", "/api/site", { data: { title: "hacked" } }],
      ["POST", "/api/media/delete", { ids: [media.id] }],
    ];
    for (const role of ["contributor", "reader"] as const) {
      const key = await userKey(role, `${role}-user`);
      for (const [method, path, body] of attempts) {
        const res = await api(method, path, { key, body });
        expect(res.status, `${role} ${method} ${path}`).toBe(403);
      }
    }

    const list = await json(await api("GET", "/api/news"));
    expect(list.items.map((e: { slug: string; data: { title: string } }) => [e.slug, e.data.title])).toEqual([["live", "live 2"]]);
    expect(await json(await api("GET", "/api/site"))).toMatchObject({ data: { title: "home" } });
    expect((await json(await api("GET", `/api/news/${draft.id}`, { key: K }))).status).toBe("draft");
    expect((await json(await api("GET", "/api/media", { key: K }))).items).toHaveLength(1);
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
    expect(res.headers.get("access-control-allow-headers")).toBe("Authorization,Content-Type,Femtocms-Message");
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

  it("transient D1 error on a public read is 503 unavailable", async () => {
    const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
    const statement = { bind: () => statement, first: () => Promise.reject(new Error(OVERLOADED)), all: () => Promise.reject(new Error(OVERLOADED)) };
    const overloadedDb = { prepare: () => statement, batch: () => Promise.reject(new Error(OVERLOADED)) } as unknown as D1Database;
    const res = await app.request("https://cms.test/api/collections", {}, { ...env, DB: overloadedDb });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await json(res)).error).toMatchObject({ code: "unavailable", retrySafe: true });
  });

  it("a Cloudflare limit error on a public read is 429 limit_exceeded, not kept by caches", async () => {
    const LIMIT = "D1_ERROR: Too many API requests by single worker invocation.";
    const fail = () => Promise.reject(new Error(LIMIT));
    const statement = { bind: () => statement, first: fail, all: fail, run: fail, raw: fail };
    const limitedDb = { prepare: () => statement, batch: fail } as unknown as D1Database;
    const res = await app.request("https://cms.test/api/collections", {}, { ...env, DB: limitedDb });
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await json(res)).error).toMatchObject({ code: "limit_exceeded", message: LIMIT });
  });

  it("transient D1 error on a request with a key is 503 unavailable, safe to retry", async () => {
    const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
    const fail = () => Promise.reject(new Error(OVERLOADED));
    const statement = { bind: () => statement, first: fail, all: fail, run: fail, raw: fail };
    const overloadedDb = { prepare: () => statement, batch: fail } as unknown as D1Database;
    for (const [method, path] of [["GET", "/api/collections"], ["PATCH", "/api/news/e_000000000000"]] as const) {
      const res = await app.request(`https://cms.test${path}`, {
        method, headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json" },
        body: method === "PATCH" ? JSON.stringify({ data: { title: "x" } }) : undefined,
      }, { ...env, DB: overloadedDb });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("1");
      expect((await json(res)).error).toMatchObject({ code: "unavailable", retrySafe: true });
    }
  });
});

describe("export / import / reset", () => {
  const emptyHint = "Import works only into an empty site. Run femtocms dev --reset (local) or destroy and deploy (production) first.";

  it("export is admin only; an import restores an empty site and is refused otherwise; POST /api/reset (for destroy) needs no confirmation", async () => {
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

    expect((await api("POST", "/api/reset", { key: await userKey("manager", "mia") })).status).toBe(403);
    expect(await json(await api("POST", "/api/reset", { key: K }))).toEqual({ trashed: 1 });
    expect(await json(await api("POST", "/api/reset", { key: K, body: { confirm: "wrong" } }))).toEqual({ trashed: 0 }); // a stale confirm is ignored
    expect((await api("GET", "/api/news/winter")).status).toBe(404);
    expect((await api("DELETE", "/api/trash", { key: K })).status).toBe(200);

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
      format: "femtocms-export", version: 1, collections: [], entries: [], users: [], keys: [],
      media: [{ id, filename: "a.png", mimeType: "image/png", width: 1, height: 1, alt: "A", createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    expect(await json(await api("POST", "/api/import", { key: K, body: { data } }))).toEqual({ collections: 0, entries: 0, media: 1 });
    expect(await json(await api("GET", "/api/media", { key: K }))).toMatchObject({ hasMore: false, items: [{ id, alt: "A", size: fixtures.png.byteLength }] });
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
    expect(m.url).toBe(`https://cms.test/media/${m.id}/%EF%BF%BD.png?v=1`);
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
    await env.DB.prepare(
      "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, created_at) VALUES ('m_000000000bad', 1, 'media/m_000000000bad', ?, 'image/png', 1, 'now')",
    ).bind("a\udc00b.png").run();
    await env.MEDIA.put("media/m_000000000bad", fixtures.png);
    const url = /^https:\/\/cms\.test\/media\/m_000000000bad\/a(%EF%BF%BD)+b\.png\?v=1$/;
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
  const contributorKey = () => userKey("contributor", "hanako");

  it("POST /api/:c/:id/review returns the presented entry; status=pending lists it; DELETE is not a route", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const hanako = await contributorKey();
    const e = await json(await api("POST", "/api/news", { key: hanako, body: { data: { title: "a" } } }));
    expect(e).toMatchObject({ status: "draft", reviewRequested: false, createdBy: "hanako" });

    const requested = await api("POST", `/api/news/${e.id}/review`, { key: hanako });
    expect(requested.status).toBe(200);
    expect(await json(requested)).toMatchObject({ id: e.id, status: "draft", reviewRequested: true, createdBy: "hanako" });
    expect((await json(await api("GET", "/api/news?status=pending", { key: K }))).items.map((i: { id: string }) => i.id)).toEqual([e.id]);

    const withdrawn = await api("DELETE", `/api/news/${e.id}/review`, { key: hanako });
    expect(withdrawn.status).toBe(404);
    expect((await json(withdrawn)).error.code).toBe("not_found");
    expect((await json(await api("GET", "/api/news?status=pending", { key: K }))).items.map((i: { id: string }) => i.id)).toEqual([e.id]);
  });

  it("reader keys and anonymous callers get 401 or 403, a published entry gets 400, a missing entry 404", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const read = await userKey("reader", "rita");
    expect((await api("POST", `/api/news/${e.id}/review`)).status).toBe(401);
    expect((await api("POST", `/api/news/${e.id}/review`, { key: read })).status).toBe(403);
    expect((await api("POST", "/api/news/e_000000000000/review", { key: K })).status).toBe(404);
    await api("POST", `/api/news/${e.id}/publish`, { key: K });
    const res = await api("POST", `/api/news/${e.id}/review`, { key: K });
    expect(res.status).toBe(400);
    expect((await json(res)).error.hint).toBe("Only drafts can be sent for review.");
  });

  it("reviewRequested and createdBy are shown to contributor, editor and admin keys only", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, status: "published" } }));
    const read = await userKey("reader", "rita");
    const member = await contributorKey();
    const anonymous = await json(await api("GET", `/api/news/${e.id}`));
    expect(anonymous).not.toHaveProperty("reviewRequested");
    expect(anonymous).not.toHaveProperty("createdBy");
    expect((await json(await api("GET", "/api/news"))).items[0]).not.toHaveProperty("reviewRequested");
    expect(await json(await api("GET", `/api/news/${e.id}`, { key: read }))).not.toHaveProperty("createdBy");
    for (const key of [K, member]) {
      expect(await json(await api("GET", `/api/news/${e.id}`, { key }))).toMatchObject({ reviewRequested: false, createdBy: "owner" });
    }
  });
});

describe("revisions over HTTP", () => {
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
    expect(items[0]).toMatchObject({ status: "published", replacedBy: "owner", authoredBy: "owner" });
    expect(items[0]).not.toHaveProperty("data");

    const oldest = items[2];
    const read = await api("GET", `/api/news/${id}/revisions/${oldest.id}`, { key: K });
    expect(read.status).toBe(200);
    expect(await json(read)).toMatchObject({ id: oldest.id, entryId: id, status: "draft", slug: "first", data: { title: "a" } });

    const restored = await api("POST", `/api/news/${id}/revisions/${oldest.id}/restore`, { key: K });
    expect(restored.status).toBe(200);
    // Restoring keeps the status: the entry stays published.
    expect(await json(restored)).toMatchObject({ id, status: "published", data: { title: "a" }, updatedBy: "owner" });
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

  it("reader keys get 403 and anonymous callers 401 on both reads", async () => {
    const id = await entryWithHistory();
    const { items } = await json(await api("GET", `/api/news/${id}/revisions`, { key: K }));
    const read = await userKey("reader", "rita");
    for (const path of [`/api/news/${id}/revisions`, `/api/news/${id}/revisions/${items[0].id}`]) {
      expect((await api("GET", path, { key: read })).status).toBe(403);
      expect((await api("GET", path)).status).toBe(401);
    }
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`)).status).toBe(401);
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`, { key: read })).status).toBe(403);
  });

  it("a contributor reads revisions but cannot restore onto a published entry", async () => {
    const id = await entryWithHistory();
    const hanako = await userKey("contributor", "hanako");
    const { items } = await json(await api("GET", `/api/news/${id}/revisions`, { key: hanako }));
    expect(items).toHaveLength(3);
    expect((await api("GET", `/api/news/${id}/revisions/${items[0].id}`, { key: hanako })).status).toBe(200);
    expect((await api("POST", `/api/news/${id}/revisions/${items[0].id}/restore`, { key: hanako })).status).toBe(403);
    expect(await json(await api("GET", `/api/news/${id}`, { key: K }))).toMatchObject({ data: { title: "c" } });
  });

  it("updatedBy is shown to contributor, editor and admin keys only", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, status: "published" } }));
    const read = await userKey("reader", "rita");
    const member = await userKey("contributor", "hanako");
    expect(await json(await api("GET", `/api/news/${e.id}`))).not.toHaveProperty("updatedBy");
    expect((await json(await api("GET", "/api/news"))).items[0]).not.toHaveProperty("updatedBy");
    expect(await json(await api("GET", `/api/news/${e.id}`, { key: read }))).not.toHaveProperty("updatedBy");
    for (const key of [K, member]) {
      expect(await json(await api("GET", `/api/news/${e.id}`, { key }))).toMatchObject({ createdBy: "owner", updatedBy: "owner" });
    }
  });
});

describe("front-door results (0.5.0 behaviour)", () => {
  const ENTRY_KEYS = ["id", "status", "data"];

  it("POST creates a draft (201), PUT on a single replaces it (200, twice), GET shows each shape", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/collections", { key: K, body: site });

    const created = await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } });
    expect(created.status).toBe(201);
    expect(await json(created)).toMatchObject({ id: expect.stringMatching(/^e_/), status: "draft", data: { title: "a" } });

    for (const title of ["x", "y"]) {
      const put = await api("PUT", "/api/site", { key: K, body: { data: { title } } });
      expect(put.status).toBe(200);
      expect(await json(put)).toMatchObject({ id: expect.stringMatching(/^e_/), status: "draft", data: { title } });
    }

    const single = await json(await api("GET", "/api/site", { key: K }));
    expect(single).toHaveProperty("data");
    expect(single).not.toHaveProperty("items");
    expect(Object.keys(await json(await api("GET", "/api/news", { key: K }))).sort()).toEqual(["hasMore", "items", "limit", "offset"]);
  });

  it("PATCH, publish (empty body and {publishedAt}), unpublish, review and restore each give 200 with the entry", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const path = `/api/news/${e.id}`;

    const patched = await api("PATCH", path, { key: K, body: { data: { title: "b" } } });
    expect(patched.status).toBe(200);
    expect(await json(patched)).toMatchObject({ id: e.id, data: { title: "b" } });

    const requested = await api("POST", `${path}/review`, { key: K });
    expect(requested.status).toBe(200);
    expect(await json(requested)).toMatchObject({ id: e.id, reviewRequested: true });

    const published = await api("POST", `${path}/publish`, { key: K });
    expect(published.status).toBe(200);
    expect(await json(published)).toMatchObject({ id: e.id, status: "published" });
    const unpublished = await api("POST", `${path}/unpublish`, { key: K });
    expect(unpublished.status).toBe(200);
    expect(await json(unpublished)).toMatchObject({ id: e.id, status: "draft" });
    const dated = await api("POST", `${path}/publish`, { key: K, body: { publishedAt: "2026-01-02T03:04:05Z" } });
    expect(dated.status).toBe(200);
    expect(await json(dated)).toMatchObject({ id: e.id, status: "published", publishedAt: "2026-01-02T03:04:05.000Z" });

    const { items } = await json(await api("GET", `${path}/revisions`, { key: K }));
    const restored = await api("POST", `${path}/revisions/${items[items.length - 1].id}/restore`, { key: K });
    expect(restored.status).toBe(200);
    const restoredEntry = await json(restored);
    expect(restoredEntry).toMatchObject({ id: e.id, data: { title: "a" } });
    for (const k of ENTRY_KEYS) expect(restoredEntry).toHaveProperty(k);
  });

  it("an empty or whitespace body is {} on the optional-body routes", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    await api("POST", "/api/users", { key: K, body: { name: "Hana", roles: { "*": "editor" } } });

    for (const body of [undefined, "", "  \n "]) {
      expect((await api("POST", "/api/media/prune", { key: K, body })).status).toBe(200);
      expect((await api("POST", "/api/users/Hana/keys", { key: K, body })).status).toBe(201);
      expect((await api("POST", `/api/news/${e.id}/preview`, { key: K, body })).status).toBe(200);
      expect((await api("POST", "/api/reset", { key: K, body })).status).toBe(200);
      for (const item of (await json(await api("GET", "/api/trash", { key: K }))).items) { // put it back for the next round
        expect((await api("POST", `/api/trash/${item.id}/restore`, { key: K })).status).toBe(200);
      }
      expect((await api("POST", `/api/news/${e.id}/publish`, { key: K, body })).status).toBe(200);
    }
  });

  it("a JSON array body on an optional-body route is 400 bad_request", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const res = await api("POST", `/api/news/${e.id}/publish`, { key: K, body: [] });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({ code: "bad_request", message: "Request body must be a JSON object" });
  });
});

describe("publishing with references the public cannot see", () => {
  it("POST publish answers 200 with warnings next to the entry", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "facets", fields: [{ name: "n", type: "text" }] } });
    await api("POST", "/api/collections", { key: K, body: { name: "products", fields: [
      { name: "category", type: "reference", collection: "facets" },
    ] } });
    const facet = await json(await api("POST", "/api/facets", { key: K, body: { data: { n: "a" } } }));
    const product = await json(await api("POST", "/api/products", { key: K, body: { data: { category: facet.id } } }));
    expect(product.warnings).toBeUndefined();
    const res = await api("POST", `/api/products/${product.id}/publish`, { key: K });
    expect(res.status).toBe(200);
    const { warnings, ...entry } = await json(res);
    expect(warnings).toEqual([`data.category points at ${facet.id}, which the public cannot see (draft), so public pages show nothing for it.`]);
    expect(entry).toEqual(await json(await api("GET", `/api/products/${product.id}`, { key: K })));
  });
});

describe("renaming a field over HTTP", () => {
  it("POST creating a collection without a title field answers 201 with warnings next to the collection", async () => {
    const res = await api("POST", "/api/collections", { key: K, body: { name: "products", fields: [{ name: "name", type: "text" }] } });
    expect(res.status).toBe(201);
    const { warnings, ...collection } = await json(res);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Collection "products" has no field named "title"');
    expect(collection.name).toBe("products");
  });

  it("PATCH with renamedFrom answers 200 with renamed and warnings next to the collection", async () => {
    await api("POST", "/api/collections", { key: K, body: {
      name: "products", href: "https://x.test/p/{name}", fields: [{ name: "name", type: "text" }],
    } });
    const e = await json(await api("POST", "/api/products", { key: K, body: { data: { name: "A" } } }));
    const refused = await api("PATCH", "/api/collections/products", { key: K, body: {
      fields: [{ name: "label", type: "text", renamedFrom: "name" }],
    } });
    expect(refused.status).toBe(422);
    expect((await json(refused)).error).toMatchObject({
      code: "validation_failed",
      issues: [{ path: "href", message: 'href uses {name}, and this update renames that field to "label": change href in the same update to use {label}' }],
    });
    const res = await api("PATCH", "/api/collections/products", { key: K, body: {
      href: "https://x.test/p/{label}", fields: [{ name: "label", type: "text", renamedFrom: "name" }],
    } });
    expect(res.status).toBe(200);
    const { renamed, warnings, ...collection } = await json(res);
    expect(renamed).toEqual([{ from: "name", to: "label", entries: 1 }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Collection "products" has no field named "title"');
    expect(collection).toEqual(await json(await api("GET", "/api/collections/products", { key: K })));
    expect(collection.fields).toEqual([{ name: "label", type: "text" }]);
    expect((await json(await api("GET", `/api/products/${e.id}`, { key: K }))).data).toEqual({ label: "A" });
  });
});

describe("lists: hasMore, and ?total=", () => {
  it("an entry list answers hasMore; ?total=1 and ?total=true add total, ?total=0 does not, ?total=yes is 400", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    for (const title of ["a", "b", "c"]) await api("POST", "/api/news", { key: K, body: { data: { title }, status: "published" } });
    const plain = await json(await api("GET", "/api/news?limit=2"));
    expect(Object.keys(plain)).toEqual(["items", "limit", "offset", "hasMore", "nextOffset"]);
    expect(plain).toMatchObject({ limit: 2, offset: 0, hasMore: true, nextOffset: 2 });
    expect(await json(await api("GET", "/api/news?limit=2&offset=1"))).toMatchObject({ hasMore: false });
    const counted = await json(await api("GET", "/api/news?limit=2&total=1"));
    expect(Object.keys(counted)).toEqual(["items", "limit", "offset", "hasMore", "nextOffset", "total"]);
    expect(counted).toMatchObject({ hasMore: true, total: 3 });
    expect(await json(await api("GET", "/api/news?total=true&filter[title]=b"))).toMatchObject({ hasMore: false, total: 1 });
    expect(await json(await api("GET", "/api/news?total=0"))).not.toHaveProperty("total");
    expect(await json(await api("GET", "/api/news?total=false"))).not.toHaveProperty("total");
    const bad = await api("GET", "/api/news?total=yes");
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toMatchObject({ code: "bad_request", hint: "total is on or off: use total=1 (or true) for on, total=0 (or false) for off." });
  });

  it("GET /api/media the same", async () => {
    const base64 = btoa(String.fromCharCode(...fixtures.png));
    for (const filename of ["a.png", "b.png"]) await api("POST", "/api/media?new=1", { key: K, body: { base64, filename } });
    const plain = await json(await api("GET", "/api/media?limit=1", { key: K }));
    expect(Object.keys(plain)).toEqual(["items", "limit", "offset", "hasMore"]);
    expect(plain.hasMore).toBe(true);
    expect(await json(await api("GET", "/api/media?total=1", { key: K }))).toMatchObject({ hasMore: false, total: 2 });
    const bad = await api("GET", "/api/media?total=2", { key: K });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toMatchObject({ code: "bad_request", hint: "total is on or off: use total=1 (or true) for on, total=0 (or false) for off." });
  });
});

describe("on/off query parameters", () => {
  const onOffHint = (name: string) => `${name} is on or off: use ${name}=1 (or true) for on, ${name}=0 (or false) for off.`;
  const refusedValues = ["yes", "2", "", null]; // null: the bare name
  const withValue = (path: string, name: string, v: string | null) =>
    `${path}${path.includes("?") ? "&" : "?"}${v === null ? name : `${name}=${encodeURIComponent(v)}`}`;
  const expectRefused = async (res: Response, name: string, v: string | null) => {
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({ code: "bad_request", message: `Invalid ${name} (received "${v ?? ""}")`, hint: onOffHint(name) });
  };
  const png = () => btoa(String.fromCharCode(...fixtures.png));

  it("total and html on an entry list: 1 and true are on, 0 and false off, anything else 400", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    for (const title of ["a", "b"]) await api("POST", "/api/news", { key: K, body: { data: { title }, status: "published" } });
    for (const v of ["1", "true"]) expect(await json(await api("GET", `/api/news?total=${v}`))).toMatchObject({ total: 2 });
    for (const v of ["0", "false"]) expect(await json(await api("GET", `/api/news?total=${v}`))).not.toHaveProperty("total");
    for (const v of ["1", "true", "0", "false"]) expect((await api("GET", `/api/news?html=${v}`)).status).toBe(200);
    for (const name of ["total", "html"]) {
      for (const v of refusedValues) await expectRefused(await api("GET", withValue("/api/news", name, v)), name, v);
    }
    const e = (await json(await api("GET", "/api/news"))).items[0];
    for (const v of ["1", "true", "0", "false"]) expect((await api("GET", `/api/news/${e.id}?html=${v}`)).status).toBe(200);
    for (const v of refusedValues) await expectRefused(await api("GET", withValue(`/api/news/${e.id}`, "html", v)), "html", v);
  });

  it("total on the media list", async () => {
    await api("POST", "/api/media", { key: K, body: { base64: png(), filename: "a.png" } });
    for (const v of ["1", "true"]) expect(await json(await api("GET", `/api/media?total=${v}`, { key: K }))).toMatchObject({ total: 1 });
    for (const v of ["0", "false"]) expect(await json(await api("GET", `/api/media?total=${v}`, { key: K }))).not.toHaveProperty("total");
    for (const v of refusedValues) await expectRefused(await api("GET", withValue("/api/media", "total", v), { key: K }), "total", v);
  });

  it("new on POST /api/media", async () => {
    const post = (q: string) => api("POST", `/api/media${q}`, { key: K, body: { base64: png(), filename: "a.png" } });
    expect((await post("")).status).toBe(201);
    for (const v of ["0", "false"]) expect((await post(`?new=${v}`)).status).toBe(200);
    for (const v of ["1", "true"]) expect((await post(`?new=${v}`)).status).toBe(201);
    for (const v of refusedValues) await expectRefused(await post(withValue("", "new", v)), "new", v);
  });
});

describe("unknown query parameters are refused", () => {
  const takes = {
    list: "limit, offset, sort, filter[<field>], fields, expand, status, total, html, balance, stats",
    entry: "fields, expand, html, preview",
    media: "limit, offset, total",
  };
  const expectUnknown = async (res: Response, name: string, kind: keyof typeof takes) => {
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({
      code: "bad_request", message: `Unknown query parameter "${name}"`,
      hint: `This request takes: ${takes[kind]} (names that start with _ are ignored).`,
    });
  };

  it("a list, a single GET and the media list refuse names they do not know; names starting with _ are ignored", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, slug: "a", status: "published" } }));
    await expectUnknown(await api("GET", "/api/news?order=-publishedAt"), "order", "list");
    await expectUnknown(await api("GET", "/api/news/a?limit=1"), "limit", "entry");
    await expectUnknown(await api("GET", "/api/media?foo=1", { key: K }), "foo", "media");
    // md5 and size were a filter until 0.21.0: unknown now, with the hint any unknown name gets (0.35.0 dropped the old-CLI one)
    for (const [q, name] of [[`md5=${"0".repeat(32)}&size=1&limit=1`, "md5"], ["size=1", "size"]] as const) {
      const res = await api("GET", `/api/media?${q}`, { key: K });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toEqual({
        code: "bad_request", message: `Unknown query parameter "${name}"`,
        hint: `This request takes: ${takes.media} (names that start with _ are ignored).`,
      });
    }
    for (const q of ["_=123", "_cb=x"]) {
      expect((await api("GET", `/api/news?${q}`)).status).toBe(200);
      expect((await api("GET", `/api/news/a?${q}`)).status).toBe(200);
      expect((await api("GET", `/api/media?${q}`, { key: K })).status).toBe(200);
    }
    const draft = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "d" } } }));
    const { token } = await json(await api("POST", `/api/news/${draft.id}/preview`, { key: K }));
    expect((await api("GET", `/api/news/${draft.id}?preview=${token}&fields=title`)).status).toBe(200);
    await expectUnknown(await api("GET", `/api/news/${draft.id}?preview=${token}&order=x`), "order", "entry");
    expect(e.id).toBeTruthy();
  });

  it("the requests the shared renderer builds pass", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await api("POST", "/api/collections", { key: K, body: site });
    await api("POST", "/api/collections", { key: K, body: { name: "posts", fields: [{ name: "title", type: "text" }, { name: "author", type: "reference", collection: "news" }] } });
    await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, slug: "a", status: "published" } });
    await api("PUT", "/api/site", { key: K, body: { data: { title: "S" }, status: "published" } });
    const r = createRenderer({ document: null });
    const keys = [
      r.requestKey({ kind: "list", collection: "posts", limit: 5, sort: "-publishedAt", filter: [["filter[title]", "a"]], fields: ["author", "slug", "title"], expand: ["author"], pager: "", empty: false }),
      r.requestKey({ kind: "list", collection: "posts", limit: 5, sort: "-publishedAt", filter: [], fields: [], expand: [], pager: "", empty: false }),
      r.requestKey({ kind: "entry", collection: "news", key: "a", expand: [] }),
      r.requestKey({ kind: "entry", collection: "site", key: "", expand: [] }),
    ];
    for (const k of keys) expect([k, (await api("GET", k)).status]).toEqual([k, 200]);
  });
});

describe("the activity log over HTTP", () => {
  it("GET /api/activity lists what happened for staff; unknown parameters and a bad limit are refused", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    const res = await api("GET", "/api/activity", { key: K });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ limit: 50, offset: 0, hasMore: false, items: [{ action: "collection.create", targetType: "collection", label: "news", user: "owner", userId: "u_owner" }] });
    expect(body.items[0].keyId).toMatch(/^k_/);
    expect(await json(await api("GET", "/api/activity?action=entry.&_=1", { key: K }))).toMatchObject({ items: [] });

    const unknown = await api("GET", "/api/activity?order=x", { key: K });
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).error).toEqual({
      code: "bad_request", message: 'Unknown query parameter "order"',
      hint: "This request takes: since, until, user, action, collection, target, limit, offset, after (names that start with _ are ignored).",
    });
    const badLimit = await api("GET", "/api/activity?limit=abc", { key: K });
    expect(badLimit.status).toBe(400);
    expect((await json(badLimit)).error).toMatchObject({ code: "bad_request", message: 'limit must be an integer (received "abc")' });
    expect((await api("GET", "/api/activity?since=yesterday", { key: K })).status).toBe(400);
    expect((await api("GET", "/api/activity?user=nobody", { key: K })).status).toBe(404);

    const empty = await api("GET", "/api/activity?collection=", { key: K });
    expect(empty.status).toBe(400);
    expect((await json(empty)).error).toEqual({
      code: "bad_request", message: 'Invalid collection (received "")', hint: "collection is a collection name, such as news.",
    });

    expect((await api("GET", "/api/activity", { key: await userKey("manager", "mia") })).status).toBe(200);
    const byEditor = await api("GET", "/api/activity?collection=news", { key: await userKey("editor", "ed") });
    expect(byEditor.status).toBe(200);
    expect((await json(byEditor)).items[0]).toMatchObject({ action: "collection.create", label: "news", user: "owner", keyId: null, connection: null });
    expect((await api("GET", "/api/activity", { key: await userKey("contributor", "co", "u_co", { collections: ["other"] }) })).status).toBe(200);
    // A reader reads the rows about itself: here its key's creation.
    const byReader = await api("GET", "/api/activity", { key: await userKey("reader", "rita") });
    expect(byReader.status).toBe(200);
    expect((await json(byReader)).items.map((i: { action: string; detail: unknown }) => [i.action, i.detail])).toEqual([["key.create", { user: "rita" }]]);
    expect((await api("GET", "/api/activity", { key: await userKey("submitter", "sub", "u_sub", { collections: ["news"] }) })).status).toBe(403);
    expect((await api("GET", "/api/activity")).status).toBe(401);
  });
});

describe("entry write bodies refuse properties they do not take", () => {
  const CREATE = "data, slug, status, publishedAt, unpublishAt";
  const unknown = async (res: Response, path: string, accepted: string) => {
    expect(res.status).toBe(422);
    const error = (await json(res)).error;
    expect(error).toMatchObject({
      code: "validation_failed", issues: [{ path, message: "unknown property", expected: accepted }],
    });
    // Bodies that carry data say where field values go; the publish body has no data, so no hint.
    if (accepted.startsWith("data")) expect(error.hint).toBe('Field values go inside data, e.g. {"data": {"title": "..."}}.');
    else expect(error.hint).toBeUndefined();
  };
  const count = async () => (await json(await api("GET", "/api/news?status=all&total=1", { key: K }))).total;

  it("POST /api/:c: a body without data, or with a misspelled key, creates nothing", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "news", fields: [{ name: "title", type: "text" }] } });
    await unknown(await api("POST", "/api/news", { key: K, body: { title: "Hello" } }), "title", CREATE);
    await unknown(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, stauts: "published" } }), "stauts", CREATE);
    await unknown(await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, publishAt: "2026-12-01T00:00:00Z" } }), "publishAt", CREATE);
    expect(await count()).toBe(0);
    expect((await api("POST", "/api/news", { key: K, body: { data: { title: "a" }, slug: "a", status: "draft", publishedAt: "2026-12-01T00:00:00Z", unpublishAt: null } })).status).toBe(201);
  });

  it("PATCH /api/:c/:id, PUT /api/:c and publish: the same rule, and nothing changes", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "news", fields: [{ name: "title", type: "text" }] } });
    await api("POST", "/api/collections", { key: K, body: site });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    await unknown(await api("PATCH", `/api/news/${e.id}`, { key: K, body: { title: "b" } }), "title", "data, slug, publishedAt, unpublishAt");
    await unknown(await api("PATCH", `/api/news/${e.id}`, { key: K, body: { data: { title: "b" }, status: "published" } }), "status", "data, slug, publishedAt, unpublishAt");
    await unknown(await api("POST", `/api/news/${e.id}/publish`, { key: K, body: { publishAt: "2026-12-01T00:00:00Z" } }), "publishAt", "publishedAt, unpublishAt");
    expect(await json(await api("GET", `/api/news/${e.id}`, { key: K }))).toMatchObject({ status: "draft", data: { title: "a" } });
    await unknown(await api("PUT", "/api/site", { key: K, body: { title: "S" } }), "title", "data, status");
    expect((await api("GET", "/api/site", { key: K })).status).toBe(404);
    expect((await api("PATCH", `/api/news/${e.id}`, { key: K, body: { data: { title: "b" }, slug: "b", publishedAt: "2026-12-01T00:00:00Z", unpublishAt: null } })).status).toBe(200);
    expect((await api("POST", `/api/news/${e.id}/publish`, { key: K, body: { publishedAt: "2026-12-01T00:00:00Z", unpublishAt: null } })).status).toBe(200);
    expect((await api("PUT", "/api/site", { key: K, body: { data: { title: "S" }, status: "published" } })).status).toBe(200);
  });

  it("the caller, the collection and the entry are checked before the body's properties", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "news", fields: [{ name: "title", type: "text" }] } });
    const e = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "a" } } }));
    const body = { title: "x" };
    expect((await api("POST", "/api/news", { body })).status).toBe(401);
    expect((await api("POST", "/api/news", { key: await userKey("reader", "rita"), body })).status).toBe(403);
    expect((await api("POST", "/api/nope", { key: K, body })).status).toBe(404);
    expect((await api("PATCH", "/api/news/e_000000000000", { key: K, body })).status).toBe(404);
    expect((await api("POST", `/api/news/${e.id}/publish`, { key: await userKey("contributor", "hanako"), body: { publishAt: "x" } })).status).toBe(403);
  });

  it("several unknown properties are each named", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "news", fields: [{ name: "title", type: "text" }] } });
    const res = await api("POST", "/api/news", { key: K, body: { title: "a", body: "b" } });
    expect(res.status).toBe(422);
    expect((await json(res)).error.issues.map((i: { path: string }) => i.path)).toEqual(["title", "body"]);
  });
});

describe("public list with limit=1000", () => {
  it("answers items and hasMore with a weak ETag and a minute of caching; 304 on If-None-Match (Paid)", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    for (const title of ["a", "b", "c"]) await api("POST", "/api/news", { key: K, body: { data: { title }, status: "published" } });
    const res = await paidFetch("https://cms.test/api/news?limit=1000");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ limit: 1000, offset: 0, hasMore: false });
    expect(body.items).toHaveLength(3);
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^W\//);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await paidFetch("https://cms.test/api/news?limit=1000", { headers: { "If-None-Match": etag } })).status).toBe(304);
  });

  it("on Free, limit=1000 is lowered to 100", async () => {
    await api("POST", "/api/collections", { key: K, body: news });
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 149)
       INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at)
       SELECT printf('e_%012d', i), (SELECT id FROM collections WHERE name = 'news'), printf('n%d', i), 'published',
              json_object('title', printf('T%d', i)), ?, ?, ? FROM n`,
    ).bind(NOW, NOW, NOW).run();
    const body = await json(await api("GET", "/api/news?limit=1000"));
    expect(body).toMatchObject({ limit: 100, hasMore: true, nextOffset: 100 });
    expect(body.items).toHaveLength(100);
  });

  it("the media list keeps a maximum of 100", async () => {
    expect(await json(await api("GET", "/api/media?limit=500", { key: K }))).toMatchObject({ limit: 100 });
    expect(await json(await paidFetch("https://cms.test/api/media?limit=500", { headers: { Authorization: `Bearer ${K}` } })))
      .toMatchObject({ limit: 100 });
  });
});

describe("every page but the last is full", () => {
  /** 2,500 published posts (every tenth body 20 KB, the rest 1 KB), each referencing one tag. */
  async function seedPosts() {
    await api("POST", "/api/collections", { key: K, body: { name: "tags", fields: [{ name: "name", type: "text" }] } });
    await api("POST", "/api/collections", { key: K, body: { name: "posts", fields: [
      { name: "title", type: "text" }, { name: "body", type: "markdown" }, { name: "tag", type: "reference", collection: "tags" },
    ] } });
    const tag = await json(await api("POST", "/api/tags", { key: K, body: { data: { name: "t" }, status: "published" } }));
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2499)
       INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at)
       SELECT printf('e_%012d', i), (SELECT id FROM collections WHERE name = 'posts'), printf('p%d', i), 'published',
              json_object('title', printf('T%d', i), 'body', substr(replace(hex(zeroblob(20000)), '0', 'x'), 1, CASE WHEN i % 10 = 0 THEN 20000 ELSE 1000 END), 'tag', ?),
              ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('-%d minutes', i)) FROM n`,
    ).bind(tag.id, NOW, NOW, NOW).run();
  }

  /** The item counts and nextOffsets of every page of `path` from offset 0. */
  async function pages(get: (path: string) => Promise<Response>, path: string) {
    const counts: number[] = [];
    const next: number[] = [];
    const ids = new Set<string>();
    let offset = 0;
    for (;;) {
      const page = await json(await get(`${path}&offset=${offset}`));
      counts.push(page.items.length);
      for (const e of page.items) ids.add(e.id);
      if (!page.hasMore) {
        expect(page).not.toHaveProperty("nextOffset");
        break;
      }
      next.push(page.nextOffset);
      offset = page.nextOffset;
    }
    expect(ids.size).toBe(2500);
    return { counts, next };
  }

  it("pages of 1,000 on Paid: 1,000, 1,000, 500, also with html=1 and expand", { timeout: 120_000 }, async () => {
    await seedPosts();
    for (const extra of ["", "&html=1", "&expand=tag"]) {
      const got = await pages((p) => paidFetch(`https://cms.test${p}`), `/api/posts?limit=1000${extra}`);
      expect(got, extra).toEqual({ counts: [1000, 1000, 500], next: [1000, 2000] });
    }
  });

  it("on Free, limit=1000 gives 25 pages of 100", { timeout: 120_000 }, async () => {
    await seedPosts();
    const got = await pages((p) => api("GET", p), "/api/posts?limit=1000");
    expect(got.counts).toEqual(Array(25).fill(100));
    expect(got.next).toEqual(Array.from({ length: 24 }, (_, i) => (i + 1) * 100));
  });
});

describe("0.24.0 list filters", () => {
  it("now in a date filter is the time of the request: upcoming and past events", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "event", fields: [{ name: "title", type: "text" }, { name: "date", type: "datetime" }] } });
    await api("POST", "/api/event", { key: K, body: { data: { title: "Past", date: "2020-01-01T00:00:00Z" }, status: "published" } });
    await api("POST", "/api/event", { key: K, body: { data: { title: "Future", date: "2099-01-01T00:00:00Z" }, status: "published" } });
    const titles = async (q: string) => (await json(await api("GET", `/api/event?${q}`))).items.map((e: { data: { title: string } }) => e.data.title);
    expect(await titles("filter[date][gte]=now")).toEqual(["Future"]);
    expect(await titles("filter[date][lt]=now")).toEqual(["Past"]);
    expect(await titles("filter[publishedAt][lte]=now&sort=title")).toEqual(["Future", "Past"]);
    expect((await api("GET", "/api/event?filter[date][gte]=tomorrow")).status).toBe(400);
  });
  it("a multiple reference filters with contains; = is refused with a hint naming contains", async () => {
    await api("POST", "/api/collections", { key: K, body: { name: "tag", fields: [{ name: "title", type: "text" }] } });
    await api("POST", "/api/collections", { key: K, body: { name: "post", fields: [
      { name: "title", type: "text" }, { name: "tags", type: "reference", collection: "tag", multiple: true }] } });
    const red = await json(await api("POST", "/api/tag", { key: K, body: { data: { title: "Red" }, status: "published" } }));
    await api("POST", "/api/post", { key: K, body: { data: { title: "Tagged", tags: [red.id] }, status: "published" } });
    await api("POST", "/api/post", { key: K, body: { data: { title: "Plain", tags: [] }, status: "published" } });
    const hit = await json(await api("GET", `/api/post?filter[tags][contains]=${red.id}`));
    expect(hit.items.map((e: { data: { title: string } }) => e.data.title)).toEqual(["Tagged"]);
    const eq = await api("GET", `/api/post?filter[tags]=${red.id}`);
    expect(eq.status).toBe(400);
    expect((await json(eq)).error).toMatchObject({ code: "bad_request", hint: expect.stringContaining("contains") });
  });
});

describe("write limits", () => {
  beforeEach(pinClock); // every test here counts writes in fixed UTC windows
  afterEach(() => vi.useRealTimers());
  const code = async (res: Response) => [res.status, (await json(res)).error?.code];
  /** An editor's key that may write `limits` (such as "2/minute") and no more. */
  async function limitedKey(name: string, limits: string): Promise<string> {
    const key = await userKey("editor", name);
    const [count, per] = limits.split("/");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE user_id = ?").bind(JSON.stringify([{ count: Number(count), per }]), `u_${name}`).run();
    return key;
  }
  const entryCount = async (collection: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM entries e JOIN collections c ON c.id = e.collection_id WHERE c.name = ?").bind(collection).first<{ n: number }>())!.n;

  beforeEach(async () => {
    await api("POST", "/api/collections", { key: K, body: news });
  });

  it("a 2/minute key creates twice, then 429 rate_limited with Retry-After; reads never count", async () => {
    const key = await limitedKey("rita", "2/minute");
    for (let i = 0; i < 5; i++) expect((await api("GET", "/api/news", { key })).status).toBe(200);
    expect((await api("POST", "/api/news", { key, body: { data: { title: "a" } } })).status).toBe(201);
    expect((await api("POST", "/api/news", { key, body: { data: { title: "b" } } })).status).toBe(201);
    const res = await api("POST", "/api/news", { key, body: { data: { title: "c" } } });
    expect(await code(res)).toEqual([429, "rate_limited"]);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await entryCount("news")).toBe(2);
    // Reads still work when the writes are used up.
    expect((await api("GET", "/api/news", { key })).status).toBe(200);
  });

  it("isCountedWrite: writes on /api count, reads and the preview, upload step and batch routes do not", () => {
    for (const [m, p] of [["POST", "/api/news"], ["PUT", "/api/site"], ["PATCH", "/api/news/e_1"], ["DELETE", "/api/news/e_1"], ["POST", "/api/news/e_1/publish"],
      ["POST", "/api/media/uploads"], ["POST", "/api/media"], ["DELETE", "/api/trash"]]) expect(isCountedWrite(m, p), `${m} ${p}`).toBe(true);
    for (const [m, p] of [["GET", "/api/news"], ["HEAD", "/api/news"], ["POST", "/api/render"], ["POST", "/api/news/e_1/preview"],
      ["PUT", "/api/media/uploads/s_1/parts/2"], ["POST", "/api/media/uploads/s_1/complete"], ["DELETE", "/api/media/uploads/s_1"],
      ["POST", "/api/news/batch"], ["POST", "/api/media/m_0123456789ab/url"], ["POST", "/mcp"]]) expect(isCountedWrite(m, p), `${m} ${p}`).toBe(false);
  });

  it("a key without limits is never counted", async () => {
    const key = await userKey("editor", "free");
    for (let i = 0; i < 4; i++) expect((await api("POST", "/api/news", { key, body: { data: { title: `t${i}` } } })).status).toBe(201);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(0);
  });

  it("preview URLs and upload parts and completion do not count; starting an upload counts once", async () => {
    const entry = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "draft" } } }));
    const key = await limitedKey("pia", "1/minute");
    const started = await api("POST", "/api/media/uploads", { key, body: { filename: "dot.png", size: fixtures.png.length } });
    expect(started.status).toBe(201);
    const { uploadId } = await json(started);
    const part = await SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${key}` }, body: fixtures.png });
    expect(part.status).toBe(200);
    expect((await api("POST", `/api/media/uploads/${uploadId}/complete`, { key })).status).toBe(200);
    expect((await api("POST", `/api/news/${entry.id}/preview`, { key })).status).toBe(200);
    const second = await api("POST", "/api/media/uploads", { key, body: { filename: "b.bin", size: 10 } });
    expect(await code(second)).toEqual([429, "rate_limited"]);
    expect((await env.DB.prepare("SELECT count FROM key_counts").first<{ count: number }>())!.count).toBe(1);
    // Aborting an upload is not counted either: the missing session is told so, not refused for the limit.
    expect(await code(await api("DELETE", "/api/media/uploads/s_000000000000", { key }))).toEqual([404, "not_found"]);
  });

  it("a batch needing more than what is left is refused whole", async () => {
    const key = await limitedKey("bea", "3/hour");
    expect((await api("POST", "/api/news", { key, body: { data: { title: "one" } } })).status).toBe(201);
    const items = [1, 2, 3].map((i) => ({ slug: `n${i}`, create: true, data: { title: `n${i}` } }));
    const res = await api("POST", "/api/news/batch", { key, body: { items } });
    expect(await code(res)).toEqual([429, "rate_limited"]);
    expect(await entryCount("news")).toBe(1);
    // The refused batch used nothing: two more fit.
    const two = await api("POST", "/api/news/batch", { key, body: { items: items.slice(0, 2) } });
    expect(two.status).toBe(200);
    expect(await entryCount("news")).toBe(3);
  });

  it("a batch larger than a limit is refused with no Retry-After and counts nothing", async () => {
    const key = await userKey("editor", "agent");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE user_id = ?")
      .bind(JSON.stringify([{ count: 20, per: "hour" }, { count: 100, per: "day" }]), "u_agent").run();
    const items = Array.from({ length: 25 }, (_, i) => ({ slug: `n${i}`, create: true, data: { title: `n${i}` } }));
    const res = await api("POST", "/api/news/batch", { key, body: { items } });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect((await json(res)).error).toMatchObject({
      code: "rate_limited", message: "This request needs 25 writes but this key allows at most 20 per hour", hint: "Send at most 20 per batch.",
    });
    expect(await entryCount("news")).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(0);
  });

  it("an OAuth child and its parent share one counter", async () => {
    const parent = await limitedKey("pat", "2/minute");
    const owner = createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" });
    const parentId = (await env.DB.prepare("SELECT id FROM keys WHERE user_id = 'u_pat'").first<{ id: string }>())!.id;
    const child = (await issueChildKey(owner, { parentKeyId: parentId, clientId: "client_1", label: "Claude" }))!;
    expect((await api("POST", "/api/news", { key: parent, body: { data: { title: "p" } } })).status).toBe(201);
    expect((await api("POST", "/api/news", { key: child.key, body: { data: { title: "c" } } })).status).toBe(201);
    expect(await code(await api("POST", "/api/news", { key: child.key, body: { data: { title: "c2" } } }))).toEqual([429, "rate_limited"]);
    expect(await code(await api("POST", "/api/news", { key: parent, body: { data: { title: "p2" } } }))).toEqual([429, "rate_limited"]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(1);
  });
});
