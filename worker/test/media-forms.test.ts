import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { streamUpload } from "../src/core/media-upload";
import { api, K } from "./fixtures/ledger";
import { ctxOf, key, privateSite, PDF, PNG } from "./fixtures/private";

// Uploads with `private=1` and `for=<collection>.<field>`, and a submitter key uploading a file for a form field (0.28.0).
const json = async (res: Response) => (await res.json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const upload = (path: string, k: string, body: BodyInit, type = "application/pdf") =>
  SELF.fetch(`https://cms.test${path}`, { method: "POST", headers: { Authorization: `Bearer ${k}`, "Content-Type": type }, body });
const mediaRow = (id: string) => env.DB.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<{ private: number; created_by: string }>();
const mediaCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n;
const objectCount = async () => (await env.MEDIA.list()).objects.length;
/** Nothing new in D1 or R2 since `before`. */
const unchanged = async (before: { rows: number; objects: number }) => {
  expect(await mediaCount()).toBe(before.rows);
  expect(await objectCount()).toBe(before.objects);
};
const snapshot = async () => ({ rows: await mediaCount(), objects: await objectCount() });
/** A submitter key with room for many writes (the default is 5 a minute). */
const submitterKey = async (limits: string[] = ["1000/minute"]) =>
  (await json(await api("POST", "/api/users/sam/keys", { key: K, body: { limits } }))).key as string;
const OVER = new Uint8Array(100001).fill(0x25);

describe("staff uploads", () => {
  it("private=1 marks the upload; a private key in a JSON body is refused", async () => {
    await privateSite();
    const raw = await upload("/api/media?filename=a.pdf&private=1", K, PDF);
    expect(raw.status).toBe(201);
    expect(await mediaRow((await json(raw)).id)).toMatchObject({ private: 1 });
    expect(await mediaRow((await json(await upload("/api/media?filename=b.pdf", K, PDF))).id)).toMatchObject({ private: 0 });

    const b64 = btoa(String.fromCharCode(...PNG));
    const viaJson = await upload("/api/media?private=1", K, JSON.stringify({ base64: b64, filename: "c.png" }), "application/json");
    expect(viaJson.status).toBe(201);
    expect(await mediaRow((await json(viaJson)).id)).toMatchObject({ private: 1 });

    const before = await snapshot();
    const inBody = await upload("/api/media", K, JSON.stringify({ base64: b64, filename: "d.png", private: true }), "application/json");
    expect(inBody.status).toBe(400);
    expect((await json(inBody)).error.message).toBe("Pass private=1 in the query, not in the body");
    const urlBody = await upload("/api/media", K, JSON.stringify({ url: "https://example.com/a.png", private: true }), "application/json");
    expect(urlBody.status).toBe(400);
    await unchanged(before);
  });

  it("an upload session carries private: true, and a non-boolean is refused", async () => {
    await privateSite();
    const start = (body: unknown) => api("POST", "/api/media/uploads", { key: K, body });
    const res = await start({ filename: "big.pdf", size: 3, private: true });
    expect(res.status).toBe(201);
    const { uploadId } = await json(res);
    expect(await env.DB.prepare("SELECT private FROM media_uploads WHERE id = ?").bind(uploadId).first()).toEqual({ private: 1 });
    const part = await SELF.fetch(`https://cms.test/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: new Uint8Array([1, 2, 3]) });
    expect(part.status).toBe(200);
    const done = await json(await api("POST", `/api/media/uploads/${uploadId}/complete`, { key: K }));
    expect(await mediaRow(done.id)).toMatchObject({ private: 1 });

    const bad = await start({ filename: "x.pdf", size: 3, private: "yes" });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error.issues[0].path).toBe("private");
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
  it("in the query or the body, with wording that does not point at private=1", async () => {
    const s = await privateSite();
    const b64 = btoa(String.fromCharCode(...PNG));
    const before = await snapshot();
    const send = (qs: string, body: BodyInit, type: string) => upload(`/api/media/${s.pub}/replace${qs}`, K, body, type);
    for (const qs of ["?filename=a.png&private=1", "?filename=a.png&private=0"]) {
      const res = await send(qs, PNG, "image/png");
      expect(res.status).toBe(400);
      expect((await json(res)).error.message).toBe("private cannot be set on a replace");
    }
    const forRes = await send("?filename=a.png&for=news.image", PNG, "image/png");
    expect(forRes.status).toBe(400);
    expect((await json(forRes)).error.message).toBe("for cannot be used with a replace");
    const inBody = await send("", JSON.stringify({ base64: b64, filename: "a.png", private: true }), "application/json");
    expect(inBody.status).toBe(400);
    const error = (await json(inBody)).error;
    expect(error.message).toBe("private cannot be set on a replace");
    expect(`${error.hint}`).not.toContain("private=1");
    await unchanged(before);
    // The item keeps its mark and version.
    expect(await mediaRow(s.pub)).toMatchObject({ private: 0 });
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
    expect(await mediaRow(body.id)).toMatchObject({ private: 1, created_by: "u_sam" });
    expect(await env.MEDIA.head(`media/${body.id}`)).not.toBeNull();
    // The same bytes again: a second item, never deduped.
    const again = await json(await send());
    expect(again.id).not.toBe(body.id);
    expect(await mediaRow(again.id)).toMatchObject({ private: 1, created_by: "u_sam" });
    // private=1 is allowed (it is what every submitter upload is), and so is a cache-busting _name.
    expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=1&_t=1", sam, PDF)).status).toBe(201);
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
    // Only filename, for and private=1.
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
    await expect(streamUpload(sam, input(), { replace: s.cv }, { private: true, field: "applications.cv" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(streamUpload(sam, input(), { replace: s.cv })).rejects.toMatchObject({ code: "forbidden" });
    await unchanged(before);
    expect((await streamUpload(sam, input(), undefined, { private: true, field: "applications.cv" })).media.id).toMatch(/^m_/);
  });

  it("each upload is one counted write", async () => {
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
