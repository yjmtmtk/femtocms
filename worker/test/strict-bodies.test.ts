import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fixtures } from "./fixtures/images";
import { userKey } from "./fixtures/users";
import { OWNER_KEY as K, json, withOwner } from "./fixtures/http";

// 0.34.1: every HTTP JSON body refuses a property it does not take (422 validation_failed naming it), as entry bodies and
// MCP tools always did, so a misspelled key is never dropped quietly.

const api = (method: string, path: string, body?: unknown, key = K) =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
const b64 = () => btoa(String.fromCharCode(...fixtures.png));

/** The refusal of an unknown property: 422, one issue naming it. */
async function unknown(res: Response, name: string) {
  expect(res.status).toBe(422);
  const { error } = await json(res);
  expect(error.code).toBe("validation_failed");
  expect(error.issues).toContainEqual(expect.objectContaining({ path: name, message: "unknown property" }));
  return error;
}

beforeEach(async () => {
  await withOwner();
});

describe("HTTP bodies refuse unknown properties", () => {
  it("POST /api/users with colections is refused and creates no user", async () => {
    const before = await count("SELECT COUNT(*) AS n FROM users");
    await unknown(await api("POST", "/api/users", { name: "hana", roles: { "*": "editor" }, colections: ["news"] }), "colections");
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(before);
  });

  it("POST /api/users from a reader is 403 before the body is looked at", async () => {
    const reader = await userKey("reader", "rio");
    const res = await api("POST", "/api/users", { name: "hana", roles: { "*": "editor" }, colections: ["news"] }, reader);
    expect(res.status).toBe(403);
  });

  it("PATCH /api/users/:user with a typo next to a valid key changes nothing", async () => {
    await userKey("editor", "hana");
    await unknown(await api("PATCH", "/api/users/hana", { roles: { "*": "contributor" }, colections: ["news"] }), "colections");
    expect(await count(`SELECT COUNT(*) AS n FROM users WHERE name = 'hana' AND roles = '{"*":"editor"}'`)).toBe(1);
  });

  it("POST /api/users/:user/keys with roles is refused with a hint that names child keys; another unknown key gets none", async () => {
    await userKey("editor", "hana");
    const before = await count("SELECT COUNT(*) AS n FROM keys");
    const hint = "roles narrow only a child key (keys create --child --roles); a user's table is set with users update.";
    expect((await unknown(await api("POST", "/api/users/hana/keys", { roles: { "*": "reader" } }), "roles")).hint).toBe(hint);
    expect((await unknown(await api("POST", "/api/users/hana/keys", { invitation: true, roles: { "*": "editor" } }), "roles")).hint).toBe(hint);
    expect((await unknown(await api("POST", "/api/users/hana/keys", { lable: "x" }), "lable")).hint).not.toBe(hint);
    expect(await count("SELECT COUNT(*) AS n FROM keys")).toBe(before);
  });

  it("POST /api/media JSON: an unknown key, new in the body, both url and base64, and base64 without filename", async () => {
    await unknown(await api("POST", "/api/media", { base64: b64(), filename: "a.png", mimetype: "image/png" }), "mimetype");
    const isNew = await unknown(await api("POST", "/api/media", { base64: b64(), filename: "a.png", new: true }), "new");
    expect(isNew.hint).toContain("query");
    const both = await api("POST", "/api/media", { url: "https://img.test/a.png", base64: b64(), filename: "a.png" });
    expect(both.status).toBe(400);
    expect((await json(both)).error).toMatchObject({ code: "bad_request", message: "Pass only one of url and base64" });
    const noName = await api("POST", "/api/media", { base64: b64() });
    expect(noName.status).toBe(400);
    expect((await json(noName)).error).toMatchObject({ code: "bad_request", message: "filename is required when base64 is used" });
    expect(await count("SELECT COUNT(*) AS n FROM media")).toBe(0);
  });

  it("POST /api/media/:id/replace JSON: alt and an unknown key are refused, the file stays", async () => {
    const id = (await json(await api("POST", "/api/media", { base64: b64(), filename: "a.png" }))).id as string;
    await unknown(await api("POST", `/api/media/${id}/replace`, { base64: b64(), filename: "b.png", alt: "x" }), "alt");
    await unknown(await api("POST", `/api/media/${id}/replace`, { base64: b64(), filename: "b.png", filenme: "c.png" }), "filenme");
    const both = await api("POST", `/api/media/${id}/replace`, { url: "https://img.test/a.png", base64: b64(), filename: "a.png" });
    expect((await json(both)).error).toMatchObject({ code: "bad_request", message: "Pass only one of url and base64" });
    expect(await count("SELECT COUNT(*) AS n FROM media_versions")).toBe(1);
  });

  it("on a replace, new and for in the body get the plain unknown-key refusal, not the upload's query hint", async () => {
    const id = (await json(await api("POST", "/api/media", { base64: b64(), filename: "a.png" }))).id as string;
    for (const extra of [{ new: true }, { for: "news.image" }]) {
      const error = await unknown(await api("POST", `/api/media/${id}/replace`, { base64: b64(), filename: "b.png", ...extra }), Object.keys(extra)[0]!);
      expect(error.hint).toBeUndefined();
    }
  });

  it("POST /api/media/uploads with mimetype is refused and starts no session", async () => {
    await unknown(await api("POST", "/api/media/uploads", { filename: "a.png", size: 10, mimetype: "image/png" }), "mimetype");
    expect(await count("SELECT COUNT(*) AS n FROM media_uploads")).toBe(0);
  });

  it("POST /api/media/delete with forse is refused and deletes nothing", async () => {
    const id = (await json(await api("POST", "/api/media", { base64: b64(), filename: "a.png" }))).id as string;
    await unknown(await api("POST", "/api/media/delete", { ids: [id], forse: true }), "forse");
    expect(await count("SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL")).toBe(1);
  });

  it("PUT /api/webhook with an unknown key is refused and sets nothing", async () => {
    await unknown(await api("PUT", "/api/webhook", { url: "https://hooks.test/build", secret: "x" }), "secret");
    expect((await json(await api("GET", "/api/webhook"))).url).toBeNull();
  });

  it("POST /api/import with an unknown key is refused and imports nothing", async () => {
    const data = { version: 1, collections: [{ name: "news", fields: [{ name: "title", type: "text" }] }], entries: [], media: [] };
    await unknown(await api("POST", "/api/import", { data, force: true }), "force");
    expect(await count("SELECT COUNT(*) AS n FROM collections")).toBe(0);
  });

  it("POST /api/import with an unknown key removes the files PUT ahead of it, as on any other import refusal", async () => {
    const id = "m_0123456789ab";
    const put = await SELF.fetch(`https://cms.test/api/media/${id}?filename=a.png`, {
      method: "PUT", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png", "Content-Length": String(fixtures.png.length) }, body: fixtures.png,
    });
    expect(put.status).toBe(200);
    expect(await env.MEDIA.head(`media/${id}`)).not.toBeNull();
    const data = { version: 1, collections: [], entries: [], media: [{ id, filename: "a.png", mimeType: "image/png", size: fixtures.png.length }] };
    await unknown(await api("POST", "/api/import", { data, force: true }), "force");
    expect(await env.MEDIA.head(`media/${id}`)).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM media")).toBe(0);
  });

  it("POST /api/:c/:id/preview with ttl is refused", async () => {
    await api("POST", "/api/collections", { name: "news", fields: [{ name: "title", type: "text" }] });
    const entry = await json(await api("POST", "/api/news", { data: { title: "a" } }));
    await unknown(await api("POST", `/api/news/${entry.id}/preview`, { ttl: 60 }), "ttl");
    expect((await api("POST", `/api/news/${entry.id}/preview`, { ttlSeconds: 60 })).status).toBe(200);
  });
});

describe("a replace keeps the item's alt: alt is refused on every form of it, with one hint", () => {
  const HINT = "A replace keeps the item's alt. Change it with PATCH /api/media/<id> {\"alt\"} (MCP update_media, CLI media update --alt).";
  it("raw ?alt=, JSON alt and an upload session with replace and alt are refused; the item keeps its alt", async () => {
    const id = (await json(await api("POST", "/api/media", { base64: b64(), filename: "a.png", alt: "kept" }))).id as string;
    const raw = await SELF.fetch(`https://cms.test/api/media/${id}/replace?filename=b.png&alt=new`, {
      method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png", "Content-Length": String(fixtures.png.length) }, body: fixtures.png,
    });
    expect(raw.status).toBe(400);
    expect((await json(raw)).error).toMatchObject({ code: "bad_request", message: "alt cannot be set on a replace", hint: HINT });
    const body = await unknown(await api("POST", `/api/media/${id}/replace`, { base64: b64(), filename: "b.png", alt: "new" }), "alt");
    expect(body.hint).toBe(HINT);
    const session = await api("POST", "/api/media/uploads", { filename: "b.png", size: 10, replace: id, alt: "new" });
    expect(session.status).toBe(400);
    expect((await json(session)).error).toMatchObject({ code: "bad_request", message: "alt cannot be set on a replace", hint: HINT });
    expect(await count("SELECT COUNT(*) AS n FROM media_versions")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM media_uploads")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM media WHERE alt = 'kept'")).toBe(1);
  });
});

describe("the preview route checks the scope before the role, as the core does", () => {
  it("a reader of another collection hears the no-role refusal", async () => {
    await api("POST", "/api/collections", { name: "news", fields: [{ name: "title", type: "text" }] });
    await api("POST", "/api/collections", { name: "events", fields: [{ name: "title", type: "text" }] });
    const entry = await json(await api("POST", "/api/news", { data: { title: "a" } }));
    const reader = await userKey("reader", "rio", "u_rio", { collections: ["events"] });
    const res = await api("POST", `/api/news/${entry.id}/preview`, undefined, reader);
    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toBe('This key has no role in "news"');
    // In its scope a reader is still refused for its role.
    const inScope = await api("POST", `/api/events/${entry.id}/preview`, undefined, reader);
    expect((await json(inScope)).error.message).toBe("This operation requires the contributor, editor, manager or admin role");
  });
});
