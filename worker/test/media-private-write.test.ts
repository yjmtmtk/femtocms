import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { api, K } from "./fixtures/ledger";
import { ctxOf, key, privateSite, submitterKey, uploadAs, PDF } from "./fixtures/private";
import { json } from "./fixtures/http";

// Putting files into entries (0.28.0): an entry holds public files and files private to its own collection, on every
// write path, and the answer for any other file is the answer for a missing one.
const MISSING = "m_000000000000";
const NOT_HERE = "media not found (missing, in the trash, private to another collection, or a file you may not open)";
const issues = async (res: Response) => JSON.stringify((await json(res)).error.issues.map((i: { path: string; message: string }) => [i.path, i.message]));

describe("putting files into entries", () => {
  it("an entry holds public files and files private to its own collection, on every write path", async () => {
    const s = await privateSite();
    await createCollection(ctxOf("owner"), { name: "profile", kind: "single", public: false, fields: [{ name: "doc", type: "file" }] });
    // The owner may open quotePdf, and still gets exactly the answer of a missing id.
    const same = async (send: (id: string) => Promise<Response>) => {
      const other = await send(s.quotePdf);
      const missing = await send(MISSING);
      expect([other.status, missing.status]).toEqual([422, 422]);
      const text = await issues(other);
      expect(text).toContain(NOT_HERE);
      expect(text).toBe(await issues(missing));
    };
    await same((id) => api("POST", "/api/applications", { key: K, body: { data: { name: "x", cv: id } } }));
    await same((id) => api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { cv: id } } }));
    await same((id) => api("POST", "/api/applications/batch", { key: K, body: { items: [{ id: s.app, data: { cv: id } }] } }));
    await same((id) => api("PUT", "/api/profile", { key: K, body: { data: { doc: id } } }));
    // A scoped editor who may not open quotePdf gets the same text.
    const sae = await key("sae");
    const r = await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", cv: s.quotePdf } } });
    expect(await issues(r)).toBe(await issues(await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", cv: MISSING } } })));
    // A revision holding a file that is now another collection's is refused the same way.
    await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: [s.photo] } } });
    await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: null } } });
    await env.DB.prepare("UPDATE media SET collection = 'quotes' WHERE id = ?").bind(s.photo).run();
    const rev = await env.DB.prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND data LIKE ?").bind(s.app, `%${s.photo}%`).first<{ id: string }>();
    const restore = await api("POST", `/api/applications/${s.app}/revisions/${rev!.id}/restore`, { key: K });
    expect(restore.status).toBe(422);
    expect(await issues(restore)).toContain(NOT_HERE);
    // Its own collection's files and public files pass, for a scoped editor too.
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "y", cv: s.cv, photos: [s.pub] } } })).status).toBe(201);
  });

  it("a public collection holds no private file, and no write answers with a private-file warning", async () => {
    const s = await privateSite();
    const r = await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.photo } } });
    expect(r.status).toBe(422);
    expect(await issues(r)).toContain(NOT_HERE);
    const ok = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.pub } } }));
    expect(ok.warnings).toBeUndefined();
  });

  it("a submitter may put its own upload and public files; no other file of its collection, nothing of another collection", async () => {
    const s = await privateSite();
    const sam = await submitterKey();
    const own = await uploadAs("u_sam", { private: "applications", form: true, bytes: PDF, filename: "cv.pdf" });
    const r = await api("POST", "/api/applications", { key: sam, body: { data: { name: "a", cv: own } } });
    expect(r.status).toBe(201);
    expect(Object.keys(await json(r))).toEqual(["id"]);
    expect((await api("POST", "/api/applications", { key: sam, body: { data: { name: "b", photos: [s.pub] } } })).status).toBe(201);
    const missing = await issues(await api("POST", "/api/applications", { key: sam, body: { data: { name: "c", cv: MISSING } } }));
    // The owner's cv.pdf (its collection's, 0.37.0: a file it may not open) and another collection's file: both as missing.
    for (const cv of [s.cv, s.quotePdf]) {
      expect(await issues(await api("POST", "/api/applications", { key: sam, body: { data: { name: "c", cv } } }))).toBe(missing);
    }
  });

  it("a file check on a private file names it to a submitter by its id only, never by its name, type or size", async () => {
    const s = await privateSite();
    const sam = await submitterKey();
    const received = async (k: string, data: Record<string, unknown>) =>
      ((await json(await api("POST", "/api/applications", { key: k, body: { data: { name: "a", ...data } } }))).error.issues as { path: string; received: unknown }[])
        .map((i) => [i.path, i.received]);
    // photo.png is not a PDF (the cv's accept); cv.pdf is not an image.
    expect(await received(sam, { cv: s.photo })).toEqual([["data.cv", s.photo]]);
    expect(await received(sam, { photos: [s.cv] })).toEqual([["data.photos[0]", s.cv]]);
    // Staff who may open them see what the file is.
    expect(await received(K, { cv: s.photo })).toEqual([["data.cv", "image/png (photo.png)"]]);
    expect(await received(K, { photos: [s.cv] })).toEqual([["data.photos[0]", "application/pdf"]]);
    // A public file is no secret: a submitter sees its type and name.
    expect(await received(sam, { cv: s.pub })).toEqual([["data.cv", "image/png (pub.png)"]]);
  });

  it("a field default follows the same rule when an entry is written", async () => {
    const s = await privateSite();
    await createCollection(ctxOf("owner"), { name: "intake", public: false, fields: [{ name: "pic", type: "image", default: s.photo }, { name: "t", type: "text" }] });
    const r = await api("POST", "/api/intake", { key: K, body: { data: { t: "x" } } });
    expect(r.status).toBe(422);
    expect(await issues(r)).toContain(NOT_HERE);
    const own = await uploadAs("u_owner", { private: "intake" });
    await updateCollection(ctxOf("owner"), "intake", { fields: [{ name: "pic", type: "image", default: own }, { name: "t", type: "text" }] });
    expect((await api("POST", "/api/intake", { key: K, body: { data: { t: "x" } } })).status).toBe(201);
  });
});
