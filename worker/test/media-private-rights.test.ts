import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createEntry } from "../src/core/entries";
import { deleteMedia, trashMediaMany } from "../src/core/media-delete";
import { restoreFromTrash } from "../src/core/trash";
import { api } from "./fixtures/ledger";
import { ctxOf, key, PNG, privateSite, uploadAs } from "./fixtures/private";
import { json } from "./fixtures/http";

// Who may change an existing file (0.28.0): a file private to a collection follows the caller's role in that collection, so
// a scoped editor acts as an editor on its collections' private files, uploaded by anyone. Public media keeps the gate of
// an editor, manager or admin without a scope (a scoped editor has a contributor's rights on it). A file the caller may
// not open answers like a missing id, before any rights refusal.
const MISSING = "m_000000000000";
const rawPost = (path: string, key: string, bytes: Uint8Array) =>
  SELF.fetch(`https://cms.test${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "image/png" }, body: bytes });
const trashedAt = async (id: string) =>
  (await env.DB.prepare("SELECT deleted_at FROM media WHERE id = ?").bind(id).first<{ deleted_at: string | null }>())!.deleted_at;

describe("media rights follow the owning collection", () => {
  it("a scoped editor acts as an editor on files private to its collections, uploaded by anyone", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    expect((await api("PATCH", `/api/media/${s.photo}`, { key: sae, body: { alt: "x" } })).status).toBe(200);
    expect((await rawPost(`/api/media/${s.photo}/replace?filename=p.png`, sae, PNG)).status).toBe(200);
    expect((await api("GET", `/api/media/${s.photo}/versions`, { key: sae })).status).toBe(200);
    expect((await api("POST", `/api/media/${s.photo}/versions/1/restore`, { key: sae })).status).toBe(200);
    expect((await api("POST", "/api/media/delete", { key: sae, body: { ids: [s.cv], force: true } })).status).toBe(200); // cv is held by an entry
    expect((await api("POST", `/api/trash/${s.cv}/restore`, { key: sae })).status).toBe(200);
    expect((await json(await api("PATCH", `/api/media/${s.photo}`, { key: sae, body: { private: false } }))).private).toBe(false);
  });

  it("a file private to a collection outside the scope answers like a missing id, for every action", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    for (const [method, path, body] of [
      ["PATCH", "/api/media/<id>", { alt: "x" }], ["GET", "/api/media/<id>/versions", undefined],
      ["POST", "/api/media/<id>/copy", { private: "applications" }],
    ] as const) {
      const hidden = await api(method, path.replace("<id>", s.quotePdf), { key: sae, body });
      const missing = await api(method, path.replace("<id>", MISSING), { key: sae, body });
      expect([hidden.status, missing.status]).toEqual([404, 404]);
    }
    // The routes that check before reading the body, and restoring a version, too.
    for (const send of [
      (id: string) => rawPost(`/api/media/${id}/replace?filename=p.png`, sae, PNG),
      (id: string) => api("POST", `/api/media/${id}/versions/1/restore`, { key: sae }),
      (id: string) => api("PATCH", `/api/media/${id}`, { key: sae, body: { private: false } }),
    ]) {
      expect([(await send(s.quotePdf)).status, (await send(MISSING)).status]).toEqual([404, 404]);
    }
    expect(await env.DB.prepare("SELECT alt, version, collection FROM media WHERE id = ?").bind(s.quotePdf).first())
      .toEqual({ alt: "", version: 1, collection: "quotes" });
  });

  it("a scoped editor replaces a file private to its collection with an upload session; public media is 403 at start and at complete", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    const start = (replace: string) => api("POST", "/api/media/uploads", { key: sae, body: { filename: "p.png", size: PNG.byteLength, replace } });
    const part = (uploadId: string) => SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${sae}` }, body: PNG });
    const complete = (uploadId: string) => api("POST", `/api/media/uploads/${uploadId}/complete`, { key: sae });
    // Allowed: the photo is private to applications, its scope.
    const ok = await start(s.photo);
    expect(ok.status).toBe(201);
    const { uploadId } = await json(ok);
    expect((await part(uploadId)).status).toBe(200);
    const done = await complete(uploadId);
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ id: s.photo, version: 2, private: "applications" });
    // Public media: refused at the start.
    const pub = await start(s.pub);
    expect(pub.status).toBe(403);
    // And at the complete, when the file was made public after the start.
    const late = await json(await start(s.photo));
    expect((await part(late.uploadId)).status).toBe(200);
    await api("PATCH", `/api/media/${s.photo}`, { key: sae, body: { private: false } });
    expect((await complete(late.uploadId)).status).toBe(403);
    expect(await env.DB.prepare("SELECT version, collection FROM media WHERE id = ?").bind(s.photo).first()).toEqual({ version: 2, collection: null });
    expect(await env.DB.prepare("SELECT version FROM media WHERE id = ?").bind(s.pub).first()).toEqual({ version: 1 });
  });

  it("a scoped editor keeps a contributor's rights on public media", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    expect((await api("PATCH", `/api/media/${s.pub}`, { key: sae, body: { alt: "x" } })).status).toBe(403);
    expect((await rawPost(`/api/media/${s.pub}/replace?filename=p.png`, sae, PNG)).status).toBe(403);
    expect((await api("POST", `/api/media/${s.pub}/versions/1/restore`, { key: sae })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: sae, body: { ids: [s.pub], force: true } })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: sae, body: { ids: [s.pub] } })).status).toBe(403); // not its own
    expect(await trashedAt(s.pub)).toBeNull();
  });

  it("a contributor keeps a contributor's rights on private files", async () => {
    const s = await privateSite();
    await createEntry(ctxOf("owner"), "applications", { data: { name: "B", photos: [s.photo] }, status: "published" }); // so it opens
    const hanako = await key("hanako");
    expect((await api("PATCH", `/api/media/${s.photo}`, { key: hanako, body: { alt: "x" } })).status).toBe(403);
    expect((await rawPost(`/api/media/${s.photo}/replace?filename=p.png`, hanako, PNG)).status).toBe(403);
    expect((await api("PATCH", `/api/media/${s.photo}`, { key: hanako, body: { private: false } })).status).toBe(403);
    expect((await api("POST", "/api/media/delete", { key: hanako, body: { ids: [s.photo] } })).status).toBe(403);
  });

  it("a batch decides each item: a private file of its collection with a public one it did not upload moves nothing", async () => {
    const s = await privateSite();
    const sae = ctxOf("sae");
    // force is a contributor's refusal as soon as one item is public.
    await expect(trashMediaMany(sae, [s.cv, s.pub], { force: true })).rejects.toMatchObject({ code: "forbidden" });
    // Without force, the public file someone else uploaded is named; the private one is not.
    const mixed = await trashMediaMany(sae, [s.photo, s.pub]).catch((e: Error) => e.message);
    expect(mixed).toContain(s.pub);
    expect(mixed).not.toContain(s.photo);
    expect(await trashedAt(s.photo)).toBeNull();
    // Its own public upload that nothing uses goes along with a private file someone else uploaded.
    const mine = await uploadAs("u_sae", { filename: "mine.png" });
    expect((await trashMediaMany(sae, [s.photo, mine])).trashed).toEqual([s.photo, mine]);
    // An in-use private file of its collection is a conflict it may force, not a refusal.
    await expect(trashMediaMany(sae, [s.cv])).rejects.toMatchObject({ code: "conflict" });
    expect((await trashMediaMany(sae, [s.cv], { force: true })).trashed).toEqual([s.cv]);
    // Restoring decides per item too: the private files come back though someone else uploaded them and an entry uses cv.
    expect((await restoreFromTrash(sae, s.cv)).id).toBe(s.cv);
    expect((await restoreFromTrash(sae, s.photo)).id).toBe(s.photo);
  });

  it("restoring public media it did not upload stays refused; deleting for good stays the uploader's", async () => {
    const s = await privateSite();
    const pub2 = await uploadAs("u_owner", { filename: "pub2.png" });
    await trashMediaMany(ctxOf("owner"), [pub2]);
    await expect(restoreFromTrash(ctxOf("sae"), pub2)).rejects.toMatchObject({ code: "forbidden" });
    await expect(deleteMedia(ctxOf("sae"), [s.photo], { permanent: true })).rejects.toMatchObject({
      code: "forbidden", hint: "To remove someone else's media, move it to the trash (delete without permanent); a manager or admin empties the trash.",
    });
    await expect(deleteMedia(ctxOf("sae"), [s.pub], { permanent: true })).rejects.toMatchObject({
      code: "forbidden", hint: "That media is not yours to remove: ask an editor, manager or admin to move it to the trash.",
    });
  });
});
