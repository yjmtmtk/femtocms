import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { createCollection } from "../src/core/collections";
import { createEntry, updateEntry } from "../src/core/entries";
import { r2Key, uploadMedia } from "../src/core/media";
import { streamUpload } from "../src/core/media-upload";
import { pruneMedia } from "../src/core/media-usage";
import { updateUser } from "../src/core/users";
import { SWEEP_BATCH, sweepOrphanUploads } from "../src/core/media-delete";
import { emptyTrash, trashCollection, trashEntry } from "../src/core/trash";
import { api, K } from "./fixtures/ledger";
import { ctxOf, key, privateSite, PDF, PNG, snapshot, submitterKey, unchanged, uploadAs } from "./fixtures/private";
import { pinClock } from "./fixtures/clock";

afterEach(() => vi.useRealTimers());

// Uploads with `private=<collection>` and `for=<collection>.<field>`, and a submitter key uploading a file for a form field (0.28.0).
const json = async (res: Response) => (await res.json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const upload = (path: string, k: string, body: BodyInit, type = "application/pdf") =>
  SELF.fetch(`https://cms.test${path}`, { method: "POST", headers: { Authorization: `Bearer ${k}`, "Content-Type": type }, body });
const mediaRow = (id: string) => env.DB.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<{ collection: string | null; form_upload: number; created_by: string }>();
const PRIVATE_SHAPE_TEXT = "private is false (a public file) or the name of the collection the file belongs to";
const OVER = new Uint8Array(100001).fill(0x25);

describe("staff uploads", () => {
  it("private=<collection> marks the upload; a private key in a JSON body is refused", async () => {
    await privateSite();
    const raw = await upload("/api/media?filename=a.pdf&private=applications", K, PDF);
    expect(raw.status).toBe(201);
    expect(await mediaRow((await json(raw)).id)).toMatchObject({ collection: "applications" });
    expect(await mediaRow((await json(await upload("/api/media?filename=b.pdf", K, PDF))).id)).toMatchObject({ collection: null });

    const b64 = btoa(String.fromCharCode(...PNG));
    const viaJson = await upload("/api/media?private=applications", K, JSON.stringify({ base64: b64, filename: "c.png" }), "application/json");
    expect(viaJson.status).toBe(201);
    expect(await mediaRow((await json(viaJson)).id)).toMatchObject({ collection: "applications" });

    const before = await snapshot();
    const inBody = await upload("/api/media", K, JSON.stringify({ base64: b64, filename: "d.png", private: "applications" }), "application/json");
    expect(inBody.status).toBe(400);
    expect((await json(inBody)).error.message).toBe("Pass private=<collection> in the query, not in the body");
    const urlBody = await upload("/api/media", K, JSON.stringify({ url: "https://example.com/a.png", private: "applications" }), "application/json");
    expect(urlBody.status).toBe(400);
    await unchanged(before);
  });

  it("an upload session carries its collection, and a private that is not a name is refused", async () => {
    await privateSite();
    const start = (body: unknown) => api("POST", "/api/media/uploads", { key: K, body });
    const res = await start({ filename: "big.pdf", size: 3, private: "applications" });
    expect(res.status).toBe(201);
    const { uploadId } = await json(res);
    expect(await env.DB.prepare("SELECT collection FROM media_uploads WHERE id = ?").bind(uploadId).first()).toEqual({ collection: "applications" });
    const part = await SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: new Uint8Array([1, 2, 3]) });
    expect(part.status).toBe(200);
    const done = await json(await api("POST", `/api/media/uploads/${uploadId}/complete`, { key: K }));
    expect(await mediaRow(done.id)).toMatchObject({ collection: "applications" });

    const bad = await start({ filename: "x.pdf", size: 3, private: true });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error.issues[0].path).toBe("private");
  });

  it("private=<collection> stores the file in that collection; anything else is refused and stores nothing", async () => {
    await privateSite();
    const ok = await upload("/api/media?filename=a.pdf&private=applications", K, PDF);
    expect(ok.status).toBe(201);
    expect((await json(ok)).private).toBe("applications");
    const before = await snapshot();
    for (const [q, text] of [
      ["private=1", 'There is no collection "1"'], ["private=true", PRIVATE_SHAPE_TEXT], ["private=TRUE", 'There is no collection "TRUE"'],
      ["private=nope", 'There is no collection "nope"'], ["private=news", 'Collection "news" is public, so it cannot own private files'],
      ["private=", "private is false (a public file) or the name of the collection the file belongs to"],
    ]) {
      const r = await upload(`/api/media?filename=a.pdf&${q}`, K, PDF);
      expect(r.status, q).toBe(400);
      expect((await json(r)).error.message, q).toBe(text);
    }
    const outside = await upload("/api/media?filename=a.pdf&private=quotes", await key("sae"), PDF);
    expect(outside.status).toBe(403);
    await unchanged(before);
  });
  it("the string false is always a public file and true is always refused, in a query and in a session, whatever the collections", async () => {
    await privateSite();
    const flat = async (q: string) => upload(`/api/media?filename=${q.startsWith("t") ? "t" : "f"}.pdf&${q}`, K, PDF);
    const pub = await flat("private=false");
    expect(pub.status).toBe(201);
    const pubBody = await json(pub);
    expect(pubBody.private).toBe(false);
    expect(await mediaRow(pubBody.id)).toMatchObject({ collection: null });
    const before = await snapshot();
    const refused = await flat("private=true");
    expect(refused.status).toBe(400);
    const refusedError = (await json(refused)).error;
    expect(refusedError.message).toBe(PRIVATE_SHAPE_TEXT);
    expect(refusedError.hint).toContain("private=<collection>");
    await unchanged(before);
    const start = (body: unknown) => api("POST", "/api/media/uploads", { key: K, body });
    const sf = await start({ filename: "s.pdf", size: 3, private: "false" });
    expect(sf.status).toBe(201);
    expect(await env.DB.prepare("SELECT collection FROM media_uploads WHERE id = ?").bind((await json(sf)).uploadId).first()).toEqual({ collection: null });
    const st = await start({ filename: "s.pdf", size: 3, private: "true" });
    expect(st.status).toBe(400);
    expect((await json(st)).error.message).toBe(PRIVATE_SHAPE_TEXT);
    // A field of a private collection keeps its file private to that collection: private=false contradicts it.
    const field = await upload("/api/media?filename=a.pdf&private=false&for=applications.cv", K, PDF);
    expect(field.status).toBe(400);
    expect((await json(field)).error.message).toContain("private must be applications");
  });
  it("refuses for or private given more than once, as a submitter's upload does, and stores nothing", async () => {
    await privateSite();
    const before = await snapshot();
    for (const [q, name] of [
      ["private=applications&private=quotes", "private"], ["private=applications&private=applications", "private"],
      ["for=applications.cv&for=quotes.pdf", "for"],
    ]) {
      const r = await upload(`/api/media?filename=a.pdf&${q}`, K, PDF);
      expect(r.status, q).toBe(400);
      expect((await json(r)).error, q).toMatchObject({ message: `"${name}" is given more than once`, hint: "Send each parameter once." });
    }
    await unchanged(before);
  });

  it("for decides: private to a non-public collection, public for a public one; a different private is refused", async () => {
    await privateSite();
    expect((await json(await upload("/api/media?filename=a.pdf&for=applications.cv", K, PDF))).private).toBe("applications");
    expect((await json(await upload("/api/media?filename=a.png&for=news.image", K, PNG, "image/png"))).private).toBe(false);
    const before = await snapshot();
    const mismatch = await upload("/api/media?filename=a.pdf&for=applications.cv&private=quotes", K, PDF);
    expect(mismatch.status).toBe(400);
    expect((await json(mismatch)).error.message).toBe("for names a field of applications, so private must be applications or left out");
    const pubField = await upload("/api/media?filename=a.png&for=news.image&private=news", K, PNG, "image/png");
    expect((await json(pubField)).error.message).toBe('Collection "news" is public, so it cannot own private files');
    await unchanged(before);
  });
  it("an upload session carries the collection; true, an empty name and a public collection are refused", async () => {
    await privateSite();
    const start = (body: unknown) => api("POST", "/api/media/uploads", { key: K, body });
    expect((await start({ filename: "a.pdf", size: 10, private: "applications" })).status).toBe(201);
    expect(await env.DB.prepare("SELECT collection FROM media_uploads").first()).toEqual({ collection: "applications" });
    const before = await snapshot();
    const t = await start({ filename: "a.pdf", size: 10, private: true });
    expect(t.status).toBe(422);
    expect(JSON.stringify((await json(t)).error.issues)).toContain("private is false (a public file) or the name of the collection the file belongs to");
    const empty = await start({ filename: "a.pdf", size: 10, private: "" });
    expect(empty.status).toBe(422);
    expect((await json(empty)).error.issues[0]).toMatchObject({ path: "private", message: "private is false (a public file) or the name of the collection the file belongs to" });
    expect((await start({ filename: "a.pdf", size: 10, private: "news" })).status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_uploads").first<{ n: number }>())!.n).toBe(1);
    await unchanged(before);
  });
  it("a submitter uploads only into a non-public collection, always private to it", async () => {
    await privateSite();
    const sam = await submitterKey();
    const r = await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF);
    expect(r.status).toBe(201);
    const id = (await json(r)).id;
    expect((await mediaRow(id))!.collection).toBe("applications");
    // The upload is logged, by id, with no message: a submitter cannot send one.
    expect((await env.DB.prepare("SELECT action, target_id, collection, label, message, user_id FROM activity WHERE target_id = ?").bind(id).all()).results)
      .toEqual([{ action: "media.upload", target_id: id, collection: "applications", label: id, message: null, user_id: "u_sam" }]);
    expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=applications", sam, PDF)).status).toBe(201);
    expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=quotes", sam, PDF)).status).toBe(400);
    await createCollection(ctxOf("owner"), { name: "board", public: true, fields: [{ name: "att", type: "file", maxSize: 1000 }] });
    await updateUser(ctxOf("owner"), "u_sam", { collections: ["applications", "board"] });
    const before = await snapshot();
    const pubForm = await upload("/api/media?filename=a.pdf&for=board.att", sam, PDF);
    expect(pubForm.status).toBe(403);
    expect((await json(pubForm)).error.message).toBe("A form uploads only into a collection that is not public");
    await unchanged(before);
  });
  it("a collection made public during the upload refuses the row and deletes the object", async () => {
    await privateSite();
    const before = await snapshot();
    await env.DB.prepare("UPDATE collections SET public = 1 WHERE name = 'quotes'").run(); // the switch lands after the check
    await expect(uploadMedia(ctxOf("owner"), { bytes: PDF, filename: "q.pdf" }, { private: "quotes" })).rejects.toMatchObject({ code: "conflict" });
    await unchanged(before);
  });
  it("a session whose collection was trashed before it completes refuses the row and deletes the object", async () => {
    await privateSite();
    const { uploadId } = await json(await api("POST", "/api/media/uploads", { key: K, body: { filename: "a.pdf", size: 3, private: "staff" } }));
    await SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: new Uint8Array([1, 2, 3]) });
    await env.DB.prepare("UPDATE collections SET deleted_at = '2026-12-02T00:00:00.000Z' WHERE name = 'staff'").run();
    const before = await snapshot();
    const done = await api("POST", `/api/media/uploads/${uploadId}/complete`, { key: K });
    expect(done.status).toBe(409);
    expect((await json(done)).error.message).toBe('Collection "staff" was made public or moved to the trash while the file was being stored');
    await unchanged(before);
  });
  it("completing a session checks the caller's scope again: a collection it lost stores nothing", async () => {
    await privateSite();
    const sae = await key("sae");
    const { uploadId } = await json(await api("POST", "/api/media/uploads", { key: sae, body: { filename: "a.pdf", size: 3, private: "applications" } }));
    await SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${sae}` }, body: new Uint8Array([1, 2, 3]) });
    await updateUser(ctxOf("owner"), "u_sae", { collections: ["quotes"] });
    const before = await snapshot();
    const done = await api("POST", `/api/media/uploads/${uploadId}/complete`, { key: sae });
    expect(done.status).toBe(403);
    expect((await json(done)).error.message).toBe("This key works only in quotes");
    await unchanged(before);
    // Back in its scope, the same session completes.
    await updateUser(ctxOf("owner"), "u_sae", { collections: ["applications"] });
    const ok = await api("POST", `/api/media/uploads/${uploadId}/complete`, { key: sae });
    expect(ok.status).toBe(200);
    expect(await mediaRow((await json(ok)).id)).toMatchObject({ collection: "applications" });
  });
  it("an empty private is refused in the core too, never stored as a public file", async () => {
    await privateSite();
    const before = await snapshot();
    await expect(uploadMedia(ctxOf("owner"), { bytes: PDF, filename: "q.pdf" }, { private: "" })).rejects.toMatchObject({ code: "conflict" });
    await unchanged(before);
  });

  it("for checks maxSize, type and accept before anything is stored", async () => {
    await privateSite();
    const before = await snapshot();
    const over = await upload("/api/media?filename=cv.pdf&for=applications.cv", K, OVER);
    expect(over.status).toBe(413);
    expect((await json(over)).error.message).toBe("The file is larger than applications.cv allows (maxSize 100000 bytes)");
    await unchanged(before);

    const png = await upload("/api/media?filename=a.png&for=applications.cv", K, PNG, "image/png");
    expect(png.status).toBe(400);
    expect((await json(png)).error.message).toBe("The file does not match applications.cv's accept list (application/pdf)");
    const notImage = await upload("/api/media?filename=a.pdf&for=applications.photos", K, PDF);
    expect(notImage.status).toBe(400);
    expect((await json(notImage)).error.message).toBe("applications.photos takes images only");
    const noField = await upload("/api/media?filename=a.pdf&for=applications.nope", K, PDF);
    expect(noField.status).toBe(400);
    expect((await json(noField)).error.message).toBe("There is no field \"nope\" in applications");
    const text = await upload("/api/media?filename=a.pdf&for=applications.name", K, PDF);
    expect(text.status).toBe(400);
    expect((await json(text)).error.message).toBe("\"applications.name\" is not a file or image field");
    const noDot = await upload("/api/media?filename=a.pdf&for=nope", K, PDF);
    expect(noDot.status).toBe(400);
    expect((await json(noDot)).error.message).toBe("for must be <collection>.<field> (received \"nope\")");
    const noCollection = await upload("/api/media?filename=a.pdf&for=nope.cv", K, PDF);
    expect(noCollection.status).toBe(404);
    const viaUrl = await upload("/api/media?for=applications.cv", K, JSON.stringify({ url: "https://example.com/a.pdf" }), "application/json");
    expect(viaUrl.status).toBe(400);
    expect((await json(viaUrl)).error.message).toBe("for works with a raw body or an upload session");
    const viaBase64 = await upload("/api/media?for=applications.cv", K, JSON.stringify({ base64: "AAAA", filename: "a.pdf" }), "application/json");
    expect(viaBase64.status).toBe(400);
    await unchanged(before);

    // A file that fits is stored (the check stores nothing of its own).
    const ok = await upload("/api/media?filename=cv.pdf&for=applications.cv", K, PDF);
    expect(ok.status).toBe(201);
    expect((await snapshot()).rows).toBe(before.rows + 1);
  });

  it("for is checked at the start of an upload session", async () => {
    await privateSite();
    const before = await snapshot();
    const start = (body: Record<string, unknown>) => api("POST", "/api/media/uploads", { key: K, body: { filename: "cv.pdf", ...body } });
    const over = await start({ size: 100001, for: "applications.cv" });
    expect(over.status).toBe(413);
    expect((await start({ size: 5, mimeType: "image/png", for: "applications.cv" })).status).toBe(400);
    expect((await start({ size: 5, for: "applications.nope" })).status).toBe(400);
    expect((await start({ size: 5, for: 7 })).status).toBe(422);
    expect((await start({ size: 5, for: "applications.cv", replace: "m_000000000000" })).status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_uploads").first<{ n: number }>())!.n).toBe(0);
    await unchanged(before);
    expect((await start({ size: 5, for: "applications.cv" })).status).toBe(201);
  });

  it("a scoped staff user cannot name a field outside its scope", async () => {
    await privateSite();
    const sae = await key("sae");
    expect((await upload("/api/media?filename=q.pdf&for=quotes.pdf", sae, PDF)).status).toBe(403);
    expect((await upload("/api/media?filename=q.pdf&for=applications.cv", sae, PDF)).status).toBe(201);
  });
});

describe("replace refuses private and for", () => {
  it("in the query or the body, with wording that does not point at private=<collection>", async () => {
    const s = await privateSite();
    const b64 = btoa(String.fromCharCode(...PNG));
    const before = await snapshot();
    const send = (qs: string, body: BodyInit, type: string) => upload(`/api/media/${s.pub}/replace${qs}`, K, body, type);
    for (const qs of ["?filename=a.png&private=applications", "?filename=a.png&private=0"]) {
      const res = await send(qs, PNG, "image/png");
      expect(res.status).toBe(400);
      expect((await json(res)).error.message).toBe("private cannot be set on a replace");
    }
    const forRes = await send("?filename=a.png&for=news.image", PNG, "image/png");
    expect(forRes.status).toBe(400);
    expect((await json(forRes)).error.message).toBe("for cannot be used with a replace");
    const inBody = await send("", JSON.stringify({ base64: b64, filename: "a.png", private: "applications" }), "application/json");
    expect(inBody.status).toBe(400);
    const error = (await json(inBody)).error;
    expect(error.message).toBe("private cannot be set on a replace");
    expect(`${error.hint}`).not.toContain("private=<collection>");
    await unchanged(before);
    // The item keeps its mark and version.
    expect(await mediaRow(s.pub)).toMatchObject({ collection: null });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(s.pub).first<{ n: number }>())!.n).toBe(1);
    // A plain replace still works.
    expect((await send("?filename=a.png", PNG, "image/png")).status).toBe(200);
  });
});

describe("submitter uploads", () => {
  it("a submitter's upload answers only its id, and the file is private and its own", async () => {
    await privateSite();
    const sam = await submitterKey();
    const send = () => upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF);
    const res = await send();
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(Object.keys(body)).toEqual(["id"]);
    expect(await mediaRow(body.id)).toMatchObject({ collection: "applications", created_by: "u_sam" });
    expect(await env.MEDIA.head(`media/${body.id}`)).not.toBeNull();
    // The same bytes again: a second item, never deduped.
    const again = await json(await send());
    expect(again.id).not.toBe(body.id);
    expect(await mediaRow(again.id)).toMatchObject({ collection: "applications", created_by: "u_sam" });
    // private may name the same collection, and a cache-busting _name is ignored.
    expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=applications&_t=1", sam, PDF)).status).toBe(201);
  });

  it("the upload can then be put into the entry its form creates", async () => {
    await privateSite();
    const sam = await submitterKey();
    const { id } = await json(await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF));
    expect(id).toMatch(/^m_/);
    const made = await api("POST", "/api/applications", { key: sam, body: { data: { name: "Sam", cv: id } } });
    expect(made.status).toBe(201);
  });

  it("refuses what a form must not do, and stores nothing", async () => {
    await privateSite();
    const sam = await submitterKey();
    const before = await snapshot();
    const refused = async (res: Response, status: number, text: string) => {
      expect(res.status).toBe(status);
      const error = (await json(res)).error;
      expect(`${error.message} ${error.hint ?? ""}`).toContain(text);
    };
    // Not a raw body.
    await refused(
      await upload("/api/media?for=applications.cv", sam, JSON.stringify({ base64: "AAAA", filename: "a.pdf" }), "application/json"),
      403, "A submitter key uploads only the file itself as the body",
    );
    await refused(await upload("/api/media", sam, JSON.stringify({ url: "https://example.com/a.pdf" }), "application/json"), 403, "only the file itself");
    // No `for`, or a field it may not use.
    await refused(await upload("/api/media?filename=a.pdf", sam, PDF), 403, "A submitter key uploads a file only for a field: add for=<collection>.<field>");
    await refused(await upload("/api/media?filename=a.pdf&for=quotes.pdf", sam, PDF), 403, "This key works only in applications");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.photos", sam, PDF), 403, "has no maxSize");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.docs", sam, PDF), 400, "is not a file or image field");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.nope", sam, PDF), 400, "There is no field");
    // Only filename, for and private (the same collection).
    await refused(await upload("/api/media?filename=a.pdf&for=applications.cv&private=0", sam, PDF), 400, "private");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.cv&alt=x", sam, PDF), 400, "\"alt\" cannot be used by a submitter key");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.cv&new=1", sam, PDF), 400, "\"new\" cannot be used by a submitter key");
    await refused(await upload("/api/media?filename=a.pdf&for=applications.cv&for=applications.photos", sam, PDF), 400, "for");
    // Type, size.
    await refused(await upload("/api/media?filename=a.png&for=applications.cv", sam, PNG, "image/png"), 400, "accept list");
    await refused(await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, OVER), 413, "maxSize 100000 bytes");
    // Sessions and replace are not for a submitter.
    expect((await api("POST", "/api/media/uploads", { key: sam, body: { filename: "a.pdf", size: 5, for: "applications.cv" } })).status).toBe(403);
    expect((await api("POST", "/api/media/m_000000000000/replace?filename=a.pdf", { key: sam })).status).toBe(403);
    await unchanged(before);
  });

  it("a field without maxSize cannot be uploaded into by a form", async () => {
    await privateSite();
    const sam = await submitterKey();
    // A submitter in `quotes` too, whose `pdf` has no maxSize.
    expect((await api("PATCH", "/api/users/sam", { key: K, body: { collections: ["applications", "quotes"] } })).status).toBe(200);
    const before = await snapshot();
    const res = await upload("/api/media?filename=q.pdf&for=quotes.pdf", sam, PDF);
    expect(res.status).toBe(403);
    const error = (await json(res)).error;
    expect(error.message).toBe("\"quotes.pdf\" has no maxSize, so a form cannot upload into it");
    expect(error.hint).toBe("Set maxSize (bytes) on the field, so a form cannot fill the storage.");
    await unchanged(before);
  });

  it("a body without a declared length is refused before it is stored", async () => {
    await privateSite();
    const sam = await submitterKey();
    const before = await snapshot();
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(PDF); c.close(); } });
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("https://cms.test/api/media?filename=cv.pdf&for=applications.cv", { method: "POST", headers: { Authorization: `Bearer ${sam}`, "Content-Type": "application/pdf" }, body }),
      env, ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).toBe("Content-Length is required");
    await unchanged(before);
  });

  it("the core lets a submitter stream only a private new item for a field", async () => {
    const s = await privateSite();
    const sam = ctxOf("sam");
    const input = () => ({ body: new Blob([PDF]).stream(), size: PDF.byteLength, filename: "a.pdf", mimeType: "application/pdf" });
    const before = await snapshot();
    // Without a field, without the private mark, and as a replace: all forbidden, whatever else is wrong with them.
    await expect(streamUpload(sam, input())).rejects.toMatchObject({ code: "forbidden" });
    await expect(streamUpload(sam, input(), undefined, { field: "applications.cv" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(streamUpload(sam, input(), { replace: s.cv }, { private: "applications", field: "applications.cv" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(streamUpload(sam, input(), { replace: s.cv })).rejects.toMatchObject({ code: "forbidden" });
    await unchanged(before);
    expect((await streamUpload(sam, input(), undefined, { private: "applications", field: "applications.cv" })).media.id).toMatch(/^m_/);
  });

  it("each upload is one counted write", async () => {
    pinClock(); // both uploads in one UTC minute
    await privateSite();
    const sam = await submitterKey(["1/minute"]);
    expect((await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF)).status).toBe(201);
    const second = await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF);
    expect(second.status).toBe(429);
    expect((await json(second)).error.code).toBe("rate_limited");
  });

  it("other roles keep their upload rules: a reader still cannot upload", async () => {
    await privateSite();
    expect((await upload("/api/media?filename=a.pdf&for=applications.cv", await key("ria"), PDF)).status).toBe(403);
    expect((await upload("/api/media?filename=a.pdf", "", PDF)).status).toBe(401);
  });
});

describe("orphan sweep", () => {
  /** Of these ids, those with a media row, in the order given. */
  const present = async (ids: string[]) => {
    const rows = await env.DB.prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ id: string }>();
    const found = new Set(rows.results.map((r) => r.id));
    return ids.filter((id) => found.has(id));
  };
  const versionRows = async (ids: string[]) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).first<{ n: number }>())!.n;
  const form = (hoursAgo: number) => uploadAs("u_sam", { private: "applications", form: true, hoursAgo, bytes: PDF, filename: "cv.pdf" });
  const submitUpload = async (sam: string) => expect((await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF)).status).toBe(201);
  const owner = () => ctxOf("owner");
  /** Old form uploads, oldest first (they differ by a minute, so the order is known). */
  const olds = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await form(3 - i / 60));
    return ids;
  };

  it("deletes for good the form uploads no entry uses after an hour, 20 at a time", async () => {
    await privateSite();
    const old = await olds(25);
    const used = await form(2);
    await createEntry(owner(), "applications", { data: { name: "Sam", cv: used } });
    const young = await form(0);
    const staffOrphan = await uploadAs("u_hanako", { private: "applications", hoursAgo: 2 });
    const publicOrphan = await uploadAs("u_sam", { hoursAgo: 2 }); // a submitter's public file is no form upload
    expect(SWEEP_BATCH).toBe(20);
    await submitUpload(await submitterKey());
    // The 20 oldest are gone: rows, versions and objects. The other 5 wait for the next run.
    expect(await present(old)).toEqual(old.slice(20));
    expect(await versionRows(old.slice(0, 20))).toBe(0);
    expect(await versionRows(old.slice(20))).toBe(5);
    for (const id of old.slice(0, 20)) expect(await env.MEDIA.head(r2Key(id))).toBeNull();
    for (const id of old.slice(20)) expect(await env.MEDIA.head(r2Key(id))).not.toBeNull();
    for (const id of [used, young, staffOrphan, publicOrphan]) expect(await mediaRow(id)).not.toBeNull();
    expect(await env.MEDIA.head(r2Key(used))).not.toBeNull();
    // The next upload takes the rest.
    await submitUpload(await submitterKey());
    expect(await present(old)).toEqual([]);
    expect(await mediaRow(used)).not.toBeNull();
  });

  it("is decided by how the file was uploaded, never by the uploader's role today", async () => {
    await privateSite();
    // A staff user uploads a private file, is later changed to a submitter, and the file ages past an hour.
    const mine = await uploadAs("u_hanako", { private: "applications", hoursAgo: 3 });
    await env.DB.prepare("UPDATE users SET role = 'submitter' WHERE id = 'u_hanako'").run();
    expect(await sweepOrphanUploads(owner())).toEqual([]);
    await submitUpload(await submitterKey()); // a form upload sweeps too
    expect((await pruneMedia(owner(), { apply: true })).swept).toEqual([]);
    expect(await present([mine])).toEqual([mine]);
    expect(await mediaRow(mine)).toMatchObject({ form_upload: 0 });
    expect(await env.MEDIA.head(r2Key(mine))).not.toBeNull();
    // The other way: a form upload stays one when its uploader becomes staff, and is swept.
    const forms = await form(3);
    await env.DB.prepare("UPDATE users SET role = 'editor' WHERE id = 'u_sam'").run();
    expect(await sweepOrphanUploads(owner())).toEqual([forms]);
  });

  it("marks only a submitter's own upload as a form upload", async () => {
    await privateSite();
    const res = await upload("/api/media?filename=cv.pdf&for=applications.cv", await submitterKey(), PDF);
    expect(res.status).toBe(201);
    expect(await mediaRow((await json(res)).id)).toMatchObject({ form_upload: 1, collection: "applications" });
    // A staff key's private upload (even one sent for a field) is no form upload.
    const staff = await upload("/api/media?filename=cv.pdf&private=applications&for=applications.cv", K, PDF);
    expect(await mediaRow((await json(staff)).id)).toMatchObject({ form_upload: 0, collection: "applications" });
  });

  it("keeps a form upload a draft, a trashed entry, a kept revision or a field default still mentions", async () => {
    await privateSite();
    const [inDraft, inTrashed, inRevision, inDefault, free] = [await form(2), await form(2), await form(2), await form(2), await form(2)];
    await createEntry(owner(), "applications", { data: { name: "a", cv: inDraft }, status: "draft" });
    const trashed = await createEntry(owner(), "applications", { data: { name: "b", cv: inTrashed } });
    await trashEntry(owner(), "applications", trashed.id);
    const revised = await createEntry(owner(), "applications", { data: { name: "c", cv: inRevision } });
    await updateEntry(owner(), "applications", revised.id, { data: { name: "c", cv: null } }); // the revision keeps it
    await env.DB.prepare("UPDATE collections SET fields = fields || ? WHERE name = 'quotes'").bind(` ${inDefault}`).run();
    expect(await sweepOrphanUploads(owner())).toEqual([free]);
    expect(await present([inDraft, inTrashed, inRevision, inDefault, free])).toEqual([inDraft, inTrashed, inRevision, inDefault]);
    for (const id of [inDraft, inTrashed, inRevision, inDefault]) expect(await env.MEDIA.head(r2Key(id))).not.toBeNull();
  });

  it("never touches a staff user's private file, whoever runs it and however old", async () => {
    await privateSite();
    const staff = [await uploadAs("u_hanako", { private: "applications", hoursAgo: 99 }), await uploadAs("u_owner", { private: "applications", hoursAgo: 99 })];
    const mine = await form(2);
    for (const who of ["owner", "sam", "hanako"]) await sweepOrphanUploads(ctxOf(who));
    expect(await present(staff)).toEqual(staff);
    expect(await present([mine])).toEqual([]);
  });

  it("does nothing, and returns [], when a use appears between the read and the guarded UPDATE", async () => {
    await privateSite();
    const [a, b] = [await form(3), await form(2)];
    const e = await createEntry(owner(), "applications", { data: { name: "late" } });
    const base = owner();
    let reads = 0;
    const racing = {
      ...base,
      db: new Proxy(base.db, { get(t, p) {
        const v = Reflect.get(t, p) as unknown;
        if (p === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const out = await t.batch(stmts);
            // mentionsOf is the first batch: the entry starts using b right after it found both unused.
            if (reads++ === 0) await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind(JSON.stringify({ name: "late", cv: b }), e.id).run();
            return out;
          };
        }
        return typeof v === "function" ? v.bind(t) : v;
      } }),
    } as typeof base;
    expect(await sweepOrphanUploads(racing)).toEqual([]);
    expect(await present([a, b])).toEqual([a, b]);
    for (const id of [a, b]) expect(await env.MEDIA.head(r2Key(id))).not.toBeNull();
    expect(await versionRows([a, b])).toBe(2);
    // a was not moved to the trash either: nothing changed.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE id IN (?, ?) AND deleted_at IS NOT NULL").bind(a, b).first()).toEqual({ n: 0 });
    // The failed run left the cursor where it was, and the next run takes the one nothing uses.
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'sweep_cursor'").first()).toBeNull();
    expect(await sweepOrphanUploads(owner())).toEqual([a]);
  });

  it("files entries use never crowd out an orphan: the sweep walks on past them", async () => {
    await privateSite();
    // 41 applications, each with its file (they stay form uploads for good), all older than one orphan.
    const usedIds: string[] = [];
    for (let i = 0; i < 41; i++) {
      const id = await form(5 - i / 60);
      usedIds.push(id);
      await createEntry(owner(), "applications", { data: { name: `a${i}`, cv: id } });
    }
    const orphan = await form(2);
    // 42 candidates, 20 a run: the orphan is the last, so it is reached on the third run, not before.
    expect(Math.ceil(42 / SWEEP_BATCH)).toBe(3);
    expect(await sweepOrphanUploads(owner())).toEqual([]);
    expect(await sweepOrphanUploads(owner())).toEqual([]);
    expect(await present([orphan])).toEqual([orphan]);
    expect(await sweepOrphanUploads(owner())).toEqual([orphan]);
    expect(await present([orphan])).toEqual([]);
    expect(await present(usedIds)).toEqual(usedIds);
    // Nothing is left to delete; the next run starts a new lap and finds nothing.
    expect(await sweepOrphanUploads(owner())).toEqual([]);
    expect(await sweepOrphanUploads(owner())).toEqual([]);
  });

  it("starts a new lap when the walk reaches the end: a file whose entry is deleted later is swept", async () => {
    await privateSite();
    const ids: string[] = [];
    const entries: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = await form(5 - i / 60);
      ids.push(id);
      entries.push((await createEntry(owner(), "applications", { data: { name: `a${i}`, cv: id } })).id);
    }
    expect(await sweepOrphanUploads(owner())).toEqual([]); // 1-20
    expect(await sweepOrphanUploads(owner())).toEqual([]); // 21-25, the cursor is at the end
    // The third one's application is deleted for good: nothing mentions its file any more.
    await trashEntry(owner(), "applications", entries[2]!);
    await emptyTrash(owner());
    // Nothing after the cursor: the run wraps to the start in the same run and finds it.
    expect(await sweepOrphanUploads(owner())).toEqual([ids[2]]);
    expect(await present(ids)).toEqual(ids.filter((id) => id !== ids[2]));
  });

  it("a malformed sweep cursor counts as no cursor", async () => {
    await privateSite();
    for (const bad of ["not json", "null", "[]", "{}", '{"at":1,"id":2}', '"x"']) {
      const orphan = await form(2);
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('sweep_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(bad).run();
      expect(await sweepOrphanUploads(owner()), bad).toEqual([orphan]);
      expect(await present([orphan]), bad).toEqual([]);
    }
  });

  it("prune --apply answers swept [] and logs when the sweep fails; the pruning stands", async () => {
    await privateSite();
    const orphan = await form(2);
    const unused = await uploadAs("u_owner", { hoursAgo: 3 });
    const boom = vi.spyOn(env.MEDIA, "delete").mockRejectedValue(new Error("R2 is down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await pruneMedia(owner(), { apply: true });
      expect(res.swept).toEqual([]);
      expect(res.items.map((i) => i.id)).toContain(unused);
      expect(boom).toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("orphan sweep failed", "R2 is down");
    } finally {
      boom.mockRestore();
      log.mockRestore();
    }
    expect(await mediaRow(unused)).toMatchObject({ deleted_at: expect.any(String) });
    expect(await mediaRow(orphan)).not.toBeNull();
  });

  it("a failing sweep never fails the upload", async () => {
    await privateSite();
    const sam = await submitterKey();
    const orphan = await form(2);
    const boom = vi.spyOn(env.MEDIA, "delete").mockRejectedValue(new Error("R2 is down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF);
      expect(res.status).toBe(201);
      expect(Object.keys(await json(res))).toEqual(["id"]);
      expect(boom).toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("orphan sweep failed", "R2 is down");
    } finally {
      boom.mockRestore();
      log.mockRestore();
    }
    // The failed run left the item in the trash with its rows, so a later run need not (and cannot) find it live: no loss of data.
    expect(await mediaRow(orphan)).not.toBeNull();
  });
});

describe("a trashed target collection", () => {
  it("an upload or a copy into a trashed collection is refused", async () => {
    const s = await privateSite();
    await trashCollection(ctxOf("owner"), "staff");
    expect((await json(await upload("/api/media?filename=a.pdf&private=staff", K, PDF))).error.message).toBe('There is no collection "staff"');
    expect((await json(await api("POST", `/api/media/${s.photo}/copy`, { key: K, body: { private: "staff" } }))).error.message).toBe('There is no collection "staff"');
  });
});
