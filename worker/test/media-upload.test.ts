import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCtx } from "../src/core/context";
import { guardedDb } from "../src/core/d1";
import { uploadMedia, uploadMediaBase64 } from "../src/core/media";
import { bootstrapSql } from "../src/core/key-format";
import {
  completeUpload, copyMedia, copyPartSize, importMediaFromUrl, putImportFile, putPart as corePutPart, startUpload, streamUpload, UPLOAD_PART_SIZE,
} from "../src/core/media-upload";
import { replaceMedia } from "../src/core/media-versions";
import { app } from "../src/index";
import { fixtures } from "./fixtures/images";
import { md5 } from "./fixtures/md5";
import { ctxOf, PDF, privateCollection, privateSite } from "./fixtures/private";
import { userKey } from "./fixtures/users";

// The owner (u_owner, admin) holds K; other users get their own keys.
const K = "fcms_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";
const MiB = 1024 * 1024;
const PART = 32 * MiB;

interface Opts { key?: string; body?: BodyInit; headers?: Record<string, string> }
const call = (method: string, path: string, { key = K, body, headers }: Opts = {}) =>
  SELF.fetch(`https://cms.test${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...headers }, body });
const postJson = (path: string, body: unknown, key = K) =>
  call("POST", path, { key, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const filled = (size: number, byte: number) => new Uint8Array(size).fill(byte);
const putPart = (uploadId: string, n: number, body: Uint8Array, key = K) =>
  call("PUT", `/api/media/uploads/${uploadId}/parts/${n}`, { key, body });
const sessionRows = async () => (await env.DB.prepare("SELECT * FROM media_uploads").all()).results;
const admin = () => createCtx(env, "https://cms.test", "admin");
/** A body without Content-Length, handed to the app in-process (through SELF the unread chunked body logs a pipe abort). */
async function chunked(method: string, path: string, bytes: Uint8Array, headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`https://cms.test${path}`, { method, headers: { Authorization: `Bearer ${K}`, ...headers }, body }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
});
afterEach(() => vi.restoreAllMocks());

describe("raw-body POST /api/media", () => {
  it("raw POST streams a file and returns the media record", async () => {
    const res = await call("POST", "/api/media?filename=dot.png&alt=%E7%82%B9", { body: fixtures.png, headers: { "Content-Type": "image/png" } });
    expect(res.status).toBe(201);
    const m = await json(res);
    expect(m).toMatchObject({ filename: "dot.png", alt: "点", mimeType: "image/png", size: fixtures.png.length, width: 1, height: 1, version: 1 });
    expect(new Uint8Array(await (await SELF.fetch(m.url)).arrayBuffer())).toEqual(fixtures.png);
    const v = await env.DB.prepare("SELECT r2_key, size, created_by FROM media_versions WHERE media_id = ?").bind(m.id).first();
    expect(v).toEqual({ r2_key: `media/${m.id}`, size: fixtures.png.length, created_by: "u_owner" });
  });

  it("with ?filename= any Content-Type is a raw file, JSON and HTML included", async () => {
    const text = '{"url":"https://example.com/a.png"}';
    const res = await call("POST", "/api/media?filename=data.json", { body: text, headers: { "Content-Type": "application/json" } });
    expect(res.status).toBe(201);
    const m = await json(res);
    expect(m).toMatchObject({ filename: "data.json", mimeType: "application/json", size: text.length });
    expect(await (await env.MEDIA.get(`media/${m.id}`))!.text()).toBe(text);
    const html = await call("POST", "/api/media?filename=page.html", { body: "<p>hi</p>", headers: { "Content-Type": "text/html; charset=utf-8" } });
    expect(await json(html)).toMatchObject({ filename: "page.html", mimeType: "text/html", size: 9 });
  });

  it("without a Content-Type the type comes from the filename", async () => {
    const res = await call("POST", "/api/media?filename=a.pdf", { body: new Uint8Array([1, 2, 3]) });
    expect(await json(res)).toMatchObject({ mimeType: "application/pdf", size: 3, width: null });
  });

  it("a form or empty Content-Type (curl --data-binary without -H) is ignored: the filename decides", async () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data", ""]) {
      const res = await call("POST", "/api/media?filename=photo.png&new=1", { body: fixtures.png, headers: type ? { "Content-Type": type } : {} });
      expect(res.status).toBe(201);
      expect(await json(res)).toMatchObject({ mimeType: "image/png", width: 1, height: 1 });
    }
  });

  it("the Content-Length hint shows how to send the type", async () => {
    const res = await chunked("POST", "/api/media?filename=dot.png", fixtures.png);
    expect((await json(res)).error.hint).toContain("-H 'Content-Type: ");
  });

  it("raw POST without filename is 400", async () => {
    const res = await call("POST", "/api/media", { body: fixtures.png, headers: { "Content-Type": "image/png" } });
    expect(res.status).toBe(400);
    const { error } = await json(res);
    expect(error.code).toBe("bad_request");
    expect(error.hint).toContain("POST /api/media?filename=");
  });

  it("raw POST without Content-Length is 400 bad_request", async () => {
    const res = await chunked("POST", "/api/media?filename=dot.png", fixtures.png, { "Content-Type": "image/png" });
    expect(res.status).toBe(400);
    const { error } = await json(res);
    expect(error.code).toBe("bad_request");
    expect(error.hint).toContain("curl --data-binary @");
    expect((await env.MEDIA.list()).objects).toEqual([]);
  });

  it("a raw POST larger than 20 MB is accepted", async () => {
    const size = 25 * MiB;
    const res = await call("POST", "/api/media?filename=big.bin", { body: filled(size, 7), headers: { "Content-Type": "application/octet-stream" } });
    expect(res.status).toBe(201);
    const m = await json(res);
    expect(m).toMatchObject({ size, mimeType: "application/octet-stream" });
    expect((await env.MEDIA.head(`media/${m.id}`))?.size).toBe(size);

    // The buffered input keeps the 20 MB cap.
    const base64 = await postJson("/api/media", { base64: "A".repeat((size / 3 + 1) * 4), filename: "big.bin" });
    expect(base64.status).toBe(413);
    expect((await json(base64)).error.code).toBe("payload_too_large");
  });

  it("a contributor may stream; a reader may not", async () => {
    const hanako = await userKey("contributor", "hanako");
    const ok = await call("POST", "/api/media?filename=a.png", { key: hanako, body: fixtures.png, headers: { "Content-Type": "image/png" } });
    expect(ok.status).toBe(201);
    const reader = await userKey("reader", "site");
    const no = await call("POST", "/api/media?filename=a.png", { key: reader, body: fixtures.png, headers: { "Content-Type": "image/png" } });
    expect(no.status).toBe(403);
  });
});

describe("upload sessions", () => {
  it("session: start → parts → complete creates the item", async () => {
    const size = 2 * PART + 1000;
    const start = await postJson("/api/media/uploads", { filename: "clip.mp4", size, alt: "a clip" });
    expect(start.status).toBe(201);
    const s = await json(start);
    expect(s).toEqual({ uploadId: expect.stringMatching(/^s_[0-9a-z]{12}$/), partSize: PART, partCount: 3 });
    expect(UPLOAD_PART_SIZE).toBe(PART);

    // Parts may arrive in any order.
    for (const [n, body] of [[3, filled(1000, 3)], [1, filled(PART, 1)], [2, filled(PART, 2)]] as const) {
      const res = await putPart(s.uploadId, n, body);
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ n });
    }
    const done = await call("POST", `/api/media/uploads/${s.uploadId}/complete`);
    expect(done.status).toBe(200);
    const m = await json(done);
    expect(m).toMatchObject({ filename: "clip.mp4", mimeType: "video/mp4", size, alt: "a clip", version: 1, width: null });
    expect(await sessionRows()).toEqual([]);
    expect((await env.MEDIA.head(`media/${m.id}`))?.size).toBe(size);
    // The parts are joined in order: the bytes around each boundary come from the right parts.
    const edge = await SELF.fetch(m.stableUrl, { headers: { Range: `bytes=${PART - 1}-${PART}` } });
    expect([...new Uint8Array(await edge.arrayBuffer())]).toEqual([1, 2]);
    const tail = await SELF.fetch(m.stableUrl, { headers: { Range: `bytes=${2 * PART - 1}-${2 * PART}` } });
    expect([...new Uint8Array(await tail.arrayBuffer())]).toEqual([2, 3]);
    expect((await json(await call("GET", "/api/media"))).items).toHaveLength(1);
  });

  it("a session of one part takes a small file, and an image gets its dimensions", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "dot.png", size: fixtures.png.length }));
    expect(s.partCount).toBe(1);
    await putPart(s.uploadId, 1, fixtures.png);
    const m = await json(await call("POST", `/api/media/uploads/${s.uploadId}/complete`));
    expect(m).toMatchObject({ mimeType: "image/png", width: 1, height: 1, size: fixtures.png.length });
  });

  it("session status includes size and filename", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a\\clip one.mp4", size: PART + 10 }));
    expect(await json(await call("GET", `/api/media/uploads/${s.uploadId}`))).toMatchObject({ size: PART + 10, filename: "aclip one.mp4" });
  });

  it("session status lists stored parts so a client can resume", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: PART + 10 }));
    expect(await json(await call("GET", `/api/media/uploads/${s.uploadId}`))).toEqual({ uploadId: s.uploadId, partSize: PART, partCount: 2, parts: [], size: PART + 10, filename: "a.bin" });
    await putPart(s.uploadId, 2, filled(10, 9));
    expect((await json(await call("GET", `/api/media/uploads/${s.uploadId}`))).parts).toEqual([2]);
    await putPart(s.uploadId, 1, filled(PART, 8));
    // A part sent again replaces the stored one.
    await putPart(s.uploadId, 2, filled(10, 7));
    expect((await json(await call("GET", `/api/media/uploads/${s.uploadId}`))).parts).toEqual([1, 2]);
    const m = await json(await call("POST", `/api/media/uploads/${s.uploadId}/complete`));
    const last = await SELF.fetch(m.stableUrl, { headers: { Range: "bytes=-1" } });
    expect([...new Uint8Array(await last.arrayBuffer())]).toEqual([7]);
  });

  it("a middle part of the wrong size is 400 naming the expected size", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: PART + 10 }));
    const res = await putPart(s.uploadId, 1, filled(10, 1));
    expect(res.status).toBe(400);
    const { error } = await json(res);
    expect(error.code).toBe("bad_request");
    expect(error.message).toContain(String(PART));
    const last = await json(await putPart(s.uploadId, 2, filled(11, 1)));
    expect(last.error.message).toContain("10 bytes");
    expect((await json(await call("GET", `/api/media/uploads/${s.uploadId}`))).parts).toEqual([]);
  });

  it("part number above partCount is 400", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 10 }));
    for (const n of ["2", "0", "x"]) {
      const res = await call("PUT", `/api/media/uploads/${s.uploadId}/parts/${n}`, { body: filled(10, 1) });
      expect(res.status).toBe(400);
      expect((await json(res)).error.code).toBe("bad_request");
    }
  });

  it("a part without Content-Length is 400", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 3 }));
    const res = await chunked("PUT", `/api/media/uploads/${s.uploadId}/parts/1`, new Uint8Array([1, 2, 3]));
    expect(res.status).toBe(400);
    expect((await json(res)).error.hint).toContain("--data-binary");
  });

  it("complete with a missing part is 400 listing the missing parts", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 2 * PART + 10 }));
    await putPart(s.uploadId, 3, filled(10, 1));
    const res = await call("POST", `/api/media/uploads/${s.uploadId}/complete`);
    expect(res.status).toBe(400);
    const { error } = await json(res);
    expect(error.code).toBe("bad_request");
    expect(error.message).toContain("1, 2");
    expect(await sessionRows()).toHaveLength(1);
  });

  it("start validates its input", async () => {
    expect((await postJson("/api/media/uploads", { size: 10 })).status).toBe(422);
    expect((await postJson("/api/media/uploads", { filename: "a.bin" })).status).toBe(422);
    for (const size of [0, -1, 1.5, "10"]) {
      expect((await postJson("/api/media/uploads", { filename: "a.bin", size })).status).toBe(422);
    }
    const huge = await postJson("/api/media/uploads", { filename: "a.bin", size: PART * 10_000 + 1 });
    expect(huge.status).toBe(413);
    expect((await postJson("/api/media/uploads", { filename: "a.bin", size: 10, replace: "m_aaaaaaaaaaaa" })).status).toBe(404);
  });

  it("another user cannot use the session", async () => {
    const hanako = await userKey("contributor", "hanako");
    const taro = await userKey("contributor", "taro");
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 10 }, hanako));
    for (const [method, path, body] of [
      ["GET", `/api/media/uploads/${s.uploadId}`, undefined],
      ["PUT", `/api/media/uploads/${s.uploadId}/parts/1`, filled(10, 1)],
      ["POST", `/api/media/uploads/${s.uploadId}/complete`, undefined],
      ["DELETE", `/api/media/uploads/${s.uploadId}`, undefined],
    ] as const) {
      for (const key of [taro, K]) {
        const res = await call(method, path, { key, body });
        expect(res.status).toBe(404);
        expect((await json(res)).error.code).toBe("not_found");
      }
    }
    expect((await call("GET", `/api/media/uploads/${s.uploadId}`, { key: hanako })).status).toBe(200);
  });

  it("a reader cannot start a session; a replace session needs editor, manager or admin", async () => {
    const reader = await userKey("reader", "site");
    expect((await postJson("/api/media/uploads", { filename: "a.bin", size: 10 }, reader)).status).toBe(403);
    const m = await json(await call("POST", "/api/media?filename=a.bin", { body: filled(5, 1) }));
    const hanako = await userKey("contributor", "hanako");
    expect((await postJson("/api/media/uploads", { filename: "a.bin", size: 10, replace: m.id }, hanako)).status).toBe(403);
    const editor = await userKey("editor", "ed");
    expect((await postJson("/api/media/uploads", { filename: "a.bin", size: 10, replace: m.id }, editor)).status).toBe(201);
  });

  it("a replace session completes as a new version of the item", async () => {
    const m = await json(await call("POST", "/api/media?filename=a.txt", { body: "one", headers: { "Content-Type": "text/plain" } }));
    const s = await json(await postJson("/api/media/uploads", { filename: "b.txt", size: 3, replace: m.id }));
    await call("PUT", `/api/media/uploads/${s.uploadId}/parts/1`, { body: "two" });
    const v2 = await json(await call("POST", `/api/media/uploads/${s.uploadId}/complete`));
    expect(v2).toMatchObject({ id: m.id, version: 2, filename: "b.txt", size: 3 });
    expect(await (await SELF.fetch(v2.stableUrl)).text()).toBe("two");
    expect(await (await SELF.fetch(m.url)).text()).toBe("one");
    const row = await env.DB.prepare("SELECT r2_key FROM media_versions WHERE media_id = ? AND version = 2").bind(m.id).first<{ r2_key: string }>();
    expect(row!.r2_key).toBe(`media-v/${m.id}/${s.uploadId}`);
  });

  it("an import session writes media/<importId> only, into an empty site, for an admin", async () => {
    const id = "m_0123456789ab";
    const s = await json(await postJson("/api/media/uploads", { filename: "a.txt", size: 3, importId: id }));
    await call("PUT", `/api/media/uploads/${s.uploadId}/parts/1`, { body: "abc" });
    const done = await call("POST", `/api/media/uploads/${s.uploadId}/complete`);
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ id, size: 3 });
    expect(await (await env.MEDIA.get(`media/${id}`))!.text()).toBe("abc");
    // No row: POST /api/import writes the rows afterwards.
    expect((await json(await call("GET", "/api/media"))).items).toHaveLength(0);

    expect((await postJson("/api/media/uploads", { filename: "a.txt", size: 3, importId: "m_bad" })).status).toBe(400);
    const editor = await userKey("editor", "ed");
    expect((await postJson("/api/media/uploads", { filename: "a.txt", size: 3, importId: id }, editor)).status).toBe(403);
    await call("POST", "/api/media?filename=x.bin", { body: filled(1, 1) });
    expect((await postJson("/api/media/uploads", { filename: "a.txt", size: 3, importId: "m_aaaaaaaaaaaa" })).status).toBe(409);
  });

  it("two completes at once: exactly one succeeds and the stored file stays intact", async () => {
    // Core calls, so the two completes really interleave at every await.
    const ctx = admin();
    const s = await startUpload(ctx, { filename: "a.txt", size: 3 });
    await corePutPart(ctx, s.uploadId, 1, new Response("abc").body!, 3);
    const both = await Promise.allSettled([completeUpload(ctx, s.uploadId), completeUpload(ctx, s.uploadId)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const ok = (both.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ media: { id: string } }>).value.media;
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "not_found" });
    expect(await (await env.MEDIA.get(`media/${ok.id}`))!.text()).toBe("abc");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(1);
    expect(await sessionRows()).toEqual([]);
    // A retry after the first completed is not_found too, and changes nothing.
    await expect(completeUpload(ctx, s.uploadId)).rejects.toMatchObject({ code: "not_found" });
    expect(await (await env.MEDIA.get(`media/${ok.id}`))!.text()).toBe("abc");
  });

  it("an import session cannot complete once the site is no longer empty", async () => {
    const id = "m_0123456789ab";
    const s = await json(await postJson("/api/media/uploads", { filename: "a.txt", size: 3, importId: id }));
    await call("PUT", `/api/media/uploads/${s.uploadId}/parts/1`, { body: "new" });
    // Meanwhile a row comes to point at media/<id>.
    await env.MEDIA.put(`media/${id}`, "old");
    await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, 'a.txt', 'text/plain', 3, NULL, NULL, '', ?, NULL)")
      .bind(id, NOW).run();
    const res = await call("POST", `/api/media/uploads/${s.uploadId}/complete`);
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe("conflict");
    expect(await (await env.MEDIA.get(`media/${id}`))!.text()).toBe("old");
  });

  it("a replace session cannot complete after its owner lost the editor role", async () => {
    const m = await json(await call("POST", "/api/media?filename=a.txt", { body: "one", headers: { "Content-Type": "text/plain" } }));
    const editor = await userKey("editor", "ed");
    const s = await json(await postJson("/api/media/uploads", { filename: "b.txt", size: 3, replace: m.id }, editor));
    await call("PUT", `/api/media/uploads/${s.uploadId}/parts/1`, { key: editor, body: "two" });
    expect((await call("PATCH", "/api/users/ed", { body: JSON.stringify({ role: "contributor" }), headers: { "Content-Type": "application/json" } })).status).toBe(200);
    const res = await call("POST", `/api/media/uploads/${s.uploadId}/complete`, { key: editor });
    expect(res.status).toBe(403);
    expect(await (await SELF.fetch(m.stableUrl)).text()).toBe("one");
    expect((await json(await call("GET", "/api/media"))).items[0].version).toBe(1);
  });

  it("abort removes the session", async () => {
    const s = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 10 }));
    await putPart(s.uploadId, 1, filled(10, 1));
    const row = (await sessionRows())[0] as { r2_key: string; r2_upload_id: string };
    expect((await call("DELETE", `/api/media/uploads/${s.uploadId}`)).status).toBe(204);
    expect(await sessionRows()).toEqual([]);
    expect((await call("GET", `/api/media/uploads/${s.uploadId}`)).status).toBe(404);
    // The R2 upload is aborted too: completing it is refused.
    await expect(env.MEDIA.resumeMultipartUpload(row.r2_key, row.r2_upload_id).complete([])).rejects.toThrow();
    expect(await env.MEDIA.head(row.r2_key)).toBeNull();
  });

  it("an expired session is cleaned up when a new one starts", async () => {
    const old = await json(await postJson("/api/media/uploads", { filename: "a.bin", size: 10 }));
    await putPart(old.uploadId, 1, filled(10, 1));
    const row = (await sessionRows())[0] as { r2_key: string; r2_upload_id: string };
    await env.DB.prepare("UPDATE media_uploads SET expires_at = ? WHERE id = ?").bind("2000-01-01T00:00:00.000Z", old.uploadId).run();
    // An expired session can no longer be used.
    expect((await call("GET", `/api/media/uploads/${old.uploadId}`)).status).toBe(404);
    const fresh = await json(await postJson("/api/media/uploads", { filename: "b.bin", size: 10 }));
    expect((await sessionRows()).map((r) => r.id)).toEqual([fresh.uploadId]);
    await expect(env.MEDIA.resumeMultipartUpload(row.r2_key, row.r2_upload_id).complete([])).rejects.toThrow();
  });

  it("a session expires 24 hours after it starts", async () => {
    await postJson("/api/media/uploads", { filename: "a.bin", size: 10 });
    const row = (await sessionRows())[0] as { created_at: string; expires_at: string };
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(86_400_000);
  });
});

describe("copying inside R2", () => {
  it("a file larger than one part is copied in parts, every byte in place", async () => {
    await privateCollection("files");
    const size = 2 * PART + 1000;
    const src = await streamUpload(admin(), { body: new Blob([filled(size, 7)]).stream(), size, filename: "big.bin" }, undefined, { private: "files" });
    const c = await copyMedia(admin(), src.media.id, { private: false });
    expect(c.size).toBe(size);
    expect((await env.MEDIA.head(`media/${c.id}`))!.size).toBe(size);
    const at = async (k: string, offset: number) => new Uint8Array(await (await env.MEDIA.get(k, { range: { offset, length: 1 } }))!.arrayBuffer());
    for (const o of [0, PART - 1, PART, 2 * PART, size - 1]) expect(await at(`media/${c.id}`, o)).toEqual(await at(`media/${src.media.id}`, o));
    expect(await env.DB.prepare("SELECT md5 FROM media_versions WHERE media_id = ?").bind(c.id).first()).toEqual({ md5: null }); // went up in parts
  });

  it("a copy into a collection made public meanwhile is refused and leaves no object", async () => {
    const s = await privateSite();
    const before = (await env.MEDIA.list({ prefix: "media/" })).objects.length;
    // The switch lands after the check: the copy's put flips staff to public before the row is written.
    const bucket = new Proxy(env.MEDIA, {
      get(target, prop) {
        if (prop === "put") {
          return async (...args: Parameters<R2Bucket["put"]>) => {
            await env.DB.prepare("UPDATE collections SET public = 1 WHERE name = 'staff'").run();
            return target.put(...args);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(copyMedia({ ...ctxOf("owner"), bucket }, s.cv, { private: "staff" })).rejects.toMatchObject({ code: "conflict" });
    expect((await env.MEDIA.list({ prefix: "media/" })).objects.length).toBe(before);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE action = 'media.copy'").first<{ n: number }>())!.n).toBe(0);
  });

  it("parts grow past 400 of them; a file whose part would pass R2's largest is refused before anything is stored", async () => {
    expect(copyPartSize(0)).toBe(PART);
    expect(copyPartSize(400 * PART)).toBe(PART);
    expect(copyPartSize(400 * PART + 1)).toBe(PART + MiB);
    const s = await privateSite();
    const huge = 400 * 5 * 1024 * MiB + 1;
    await env.DB.prepare("UPDATE media_versions SET size = ? WHERE media_id = ?").bind(huge, s.cv).run();
    await env.DB.prepare("UPDATE media SET size = ? WHERE id = ?").bind(huge, s.cv).run();
    const before = (await env.MEDIA.list()).objects.length;
    await expect(copyMedia(ctxOf("owner"), s.cv, { private: false })).rejects.toMatchObject({
      code: "payload_too_large", hint: "Upload it again instead (an upload session has no such limit).",
    });
    expect((await env.MEDIA.list()).objects.length).toBe(before);
  });

  it("a source whose object is missing from R2 answers as a missing id, and stores nothing", async () => {
    const s = await privateSite();
    await env.MEDIA.delete(`media/${s.photo}`);
    const rows = (await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n;
    await expect(copyMedia(ctxOf("owner"), s.photo, { private: false })).rejects.toMatchObject({ code: "not_found", message: `Media "${s.photo}" not found` });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(rows);
  });
});

describe("streamed URL import", () => {
  it("URL import streams a large file", async () => {
    const size = 30 * MiB;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(filled(size, 5), { headers: { "content-type": "video/mp4", "content-length": String(size) } }));
    const { media: m } = await importMediaFromUrl(admin(), { url: "https://example.com/v/clip.mp4" });
    expect(m).toMatchObject({ filename: "clip.mp4", mimeType: "video/mp4", size });
    expect((await env.MEDIA.head(`media/${m.id}`))?.size).toBe(size);
  });

  it("without a Content-Length a large file goes up in parts, in order", async () => {
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (i === 40) c.close(); else c.enqueue(filled(MiB, i++)); },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body));
    const { media: m } = await importMediaFromUrl(admin(), { url: "https://example.com/big.bin" });
    expect(m.size).toBe(40 * MiB);
    const obj = await env.MEDIA.get(`media/${m.id}`, { range: { offset: PART - 1, length: 2 } });
    expect([...new Uint8Array(await obj!.arrayBuffer())]).toEqual([31, 32]);
  });

  it("without a Content-Length a small image is stored in one piece with its dimensions", async () => {
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(fixtures.png.slice(0, 10)); c.enqueue(fixtures.png.slice(10)); c.close(); } });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body, { headers: { "content-type": "image/png" } }));
    const { media: m } = await importMediaFromUrl(admin(), { url: "https://example.com/dot.png" });
    expect(m).toMatchObject({ size: fixtures.png.length, width: 1, height: 1 });
  });

  it("a Content-Length that does not match the body is bad_request and stores nothing", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(new ReadableStream({ start(c) { c.enqueue(filled(100, 1)); c.close(); } }), { headers: { "content-length": "10" } }));
    await expect(importMediaFromUrl(admin(), { url: "https://example.com/a.bin" })).rejects.toMatchObject({ code: "bad_request" });
    expect((await env.MEDIA.list()).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("streams stay native (Free plan CPU)", () => {
  /** A stream that hands out `sizes` as chunks, like a body arriving in pieces. */
  const pieces = (sizes: number[], byte = 1) => {
    let i = 0;
    return new ReadableStream<Uint8Array>({ pull(c) { if (i === sizes.length) c.close(); else c.enqueue(filled(sizes[i++], byte)); } });
  };
  const nativeBody = (bytes: Uint8Array) => new Response(bytes).body!;

  it("a streamed body of known length reaches R2 without a JS stream in between, for images too", async () => {
    const transform = vi.spyOn(globalThis, "TransformStream");
    const readable = vi.spyOn(globalThis, "ReadableStream");
    const ctx = admin();
    const { media: file } = await streamUpload(ctx, { body: nativeBody(filled(5 * MiB, 7)), size: 5 * MiB, filename: "a.bin" });
    const { media: image } = await streamUpload(ctx, { body: nativeBody(fixtures.png), size: fixtures.png.length, filename: "dot.png" });
    const s = await startUpload(ctx, { filename: "b.bin", size: 10 });
    await corePutPart(ctx, s.uploadId, 1, nativeBody(filled(10, 2)), 10);
    expect(transform).not.toHaveBeenCalled();
    expect(readable).not.toHaveBeenCalled();
    expect(file.size).toBe(5 * MiB);
    expect(image).toMatchObject({ width: 1, height: 1 }); // the head is still read for the dimensions
    expect((await env.MEDIA.head(`media/${file.id}`))?.size).toBe(5 * MiB);
  });

  it("an import file of known length reaches R2 without a JS stream in between", async () => {
    const transform = vi.spyOn(globalThis, "TransformStream");
    await putImportFile(admin(), "m_0123456789ab", { body: nativeBody(filled(10, 3)), size: 10, filename: "a.bin" });
    expect(transform).not.toHaveBeenCalled();
    expect((await env.MEDIA.head("media/m_0123456789ab"))?.size).toBe(10);
  });

  it("a body longer or shorter than declared stores nothing, however it is cut into chunks", async () => {
    const ctx = admin();
    const cases: [number[], number][] = [[[100], 10], [[10, 90], 10], [[4, 6, 1], 10], [[5], 10], [[], 10]];
    for (const [sizes, size] of cases) {
      for (const filename of ["a.bin", "dot.png"]) {
        await expect(streamUpload(ctx, { body: pieces(sizes), size, filename }), JSON.stringify(sizes)).rejects.toMatchObject({ code: "bad_request" });
      }
      await expect(putImportFile(ctx, "m_0123456789ab", { body: pieces(sizes), size, filename: "a.bin" })).rejects.toMatchObject({ code: "bad_request" });
      const s = await startUpload(ctx, { filename: "a.bin", size });
      await expect(corePutPart(ctx, s.uploadId, 1, pieces(sizes), size)).rejects.toMatchObject({ code: "bad_request" });
      // A part that was refused is not recorded, so complete cannot use it.
      expect((await env.DB.prepare("SELECT parts FROM media_uploads WHERE id = ?").bind(s.uploadId).first<{ parts: string }>())!.parts).toBe("[]");
    }
    expect((await env.MEDIA.list()).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(0);
  });

  it("an unknown-length body goes up in parts without its bytes being copied in JS", async () => {
    const set = vi.spyOn(Uint8Array.prototype, "set");
    // Chunks that do not line up with the part size: 9 × (5 MiB + 7) = 45 MiB + 63, so one cut falls inside a chunk.
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (i === 9) c.close(); else c.enqueue(filled(5 * MiB + 7, ++i)); },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body));
    const { media: m } = await importMediaFromUrl(admin(), { url: "https://example.com/big.bin" });
    const copied = set.mock.calls.reduce((n, [src]) => n + ((src as ArrayLike<number>).length ?? 0), 0);
    set.mockRestore();
    expect(copied).toBeLessThan(MiB);
    const size = 9 * (5 * MiB + 7);
    expect(m.size).toBe(size);
    expect((await env.MEDIA.head(`media/${m.id}`))?.size).toBe(size);
    // Chunk 7 holds byte PART: 6 × (5 MiB + 7) = 30 MiB + 42 < PART < 7 × (5 MiB + 7).
    const edge = await env.MEDIA.get(`media/${m.id}`, { range: { offset: PART - 1, length: 2 } });
    expect([...new Uint8Array(await edge!.arrayBuffer())]).toEqual([7, 7]);
    const tail = await env.MEDIA.get(`media/${m.id}`, { range: { offset: size - 2, length: 2 } });
    expect([...new Uint8Array(await tail!.arrayBuffer())]).toEqual([9, 9]);
    const seam = await env.MEDIA.get(`media/${m.id}`, { range: { offset: 5 * MiB + 6, length: 2 } });
    expect([...new Uint8Array(await seam!.arrayBuffer())]).toEqual([1, 2]);
  });
});

describe("complete reads only the head it needs and leaves no orphan", () => {
  it("the head read of a small image asks for no more than the file", async () => {
    const ctx = admin();
    const s = await startUpload(ctx, { filename: "dot.png", size: fixtures.png.length });
    await corePutPart(ctx, s.uploadId, 1, new Response(fixtures.png).body!, fixtures.png.length);
    const get = vi.spyOn(env.MEDIA, "get");
    const { media: m } = await completeUpload(ctx, s.uploadId);
    expect(m).toMatchObject({ width: 1, height: 1 });
    const ranges = get.mock.calls.map(([, o]) => (o as R2GetOptions | undefined)?.range as { length?: number } | undefined);
    expect(ranges).toContainEqual(expect.objectContaining({ length: fixtures.png.length }));
    expect(ranges.every((r) => r === undefined || (r.length ?? 0) <= fixtures.png.length)).toBe(true);
  });

  it("a failure after the session is claimed deletes the joined object", async () => {
    const ctx = admin();
    const s = await startUpload(ctx, { filename: "dot.png", size: fixtures.png.length });
    await corePutPart(ctx, s.uploadId, 1, new Response(fixtures.png).body!, fixtures.png.length);
    vi.spyOn(env.MEDIA, "get").mockRejectedValue(new Error("R2 is down"));
    await expect(completeUpload(ctx, s.uploadId)).rejects.toThrow("R2 is down");
    vi.restoreAllMocks();
    expect((await env.MEDIA.list()).objects).toEqual([]);
    expect(await sessionRows()).toEqual([]);
  });

  it("a new item whose row cannot be written leaves no object", async () => {
    const ctx = admin();
    const s = await startUpload(ctx, { filename: "a.bin", size: 3 });
    await corePutPart(ctx, s.uploadId, 1, new Response("abc").body!, 3);
    // An item with the session's media id already exists, so the insert fails.
    const row = await env.DB.prepare("SELECT media_id FROM media_uploads WHERE id = ?").bind(s.uploadId).first<{ media_id: string }>();
    await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, 'x', 'x', 1, 'now')").bind(row!.media_id).run();
    await expect(completeUpload(ctx, s.uploadId)).rejects.toThrow();
    expect(await env.MEDIA.head(`media/${row!.media_id}`)).toBeNull();
  });

  /** An admin ctx whose D1 loses the connection on a batch, after it committed or before. */
  const lostBatch = (when: "after" | "before") => {
    const raw = new Proxy(env.DB, { get(t, p) {
      if (p === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (when === "after") await t.batch(stmts);
          throw new Error("D1_ERROR: Network connection lost.");
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    } });
    return { ...admin(), db: guardedDb(raw) };
  };
  const stream = (bytes: Uint8Array) => ({ body: new Response(bytes).body!, size: bytes.byteLength, filename: "dot.png", mimeType: "image/png" });
  const keys = async () => (await env.MEDIA.list()).objects.map((o) => o.key).sort();

  it("a streamed item whose batch lost its connection after committing keeps its object and serves", async () => {
    await expect(streamUpload(lostBatch("after"), stream(fixtures.png))).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    const row = await env.DB.prepare("SELECT id FROM media").first<{ id: string }>();
    expect(await keys()).toEqual([`media/${row!.id}`]);
    const res = await SELF.fetch(`https://cms.test/media/${row!.id}/dot.png`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
  });

  it("a streamed item whose batch lost its connection before committing leaves no object", async () => {
    await expect(streamUpload(lostBatch("before"), stream(fixtures.png))).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(await keys()).toEqual([]);
  });

  it("a replace whose batch lost its connection after committing keeps the new version's object", async () => {
    const { media: m } = await streamUpload(admin(), stream(fixtures.png));
    const gif = { body: new Response(fixtures.gif).body!, size: fixtures.gif.length, filename: "dot.gif", mimeType: "image/gif" };
    await expect(streamUpload(lostBatch("after"), gif, { replace: m.id })).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    const v2 = await env.DB.prepare("SELECT r2_key FROM media_versions WHERE media_id = ? AND version = 2").bind(m.id).first<{ r2_key: string }>();
    expect(await keys()).toEqual([`media/${m.id}`, v2!.r2_key].sort());
    const res = await SELF.fetch(`https://cms.test/media/${m.id}/dot.gif`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.gif);
  });

  it("a replace whose batch lost its connection before committing leaves no new object", async () => {
    const { media: m } = await streamUpload(admin(), stream(fixtures.png));
    const gif = { body: new Response(fixtures.gif).body!, size: fixtures.gif.length, filename: "dot.gif", mimeType: "image/gif" };
    await expect(streamUpload(lostBatch("before"), gif, { replace: m.id })).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(await keys()).toEqual([`media/${m.id}`]);
  });
});

describe("same bytes, same file (POST /api/media)", () => {
  const mediaCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n;
  const objects = async () => (await env.MEDIA.list({ prefix: "media/" })).objects.map((o) => o.key);
  const rawPng = (query = "", alt?: string) =>
    call("POST", `/api/media?filename=dot.png${alt ? `&alt=${alt}` : ""}${query}`, { body: fixtures.png, headers: { "Content-Type": "image/png" } });
  const base64 = () => postJson("/api/media", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "dot.png" });
  const fromUrl = () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(fixtures.png, { headers: { "content-type": "image/png", "content-length": String(fixtures.png.length) } }));
    return postJson("/api/media", { url: "https://example.com/dot.png" });
  };

  for (const [name, send] of [["raw stream", () => rawPng()], ["base64", base64], ["url with a known length", fromUrl]] as const) {
    it(`uploading the same bytes again returns the existing item (${name})`, async () => {
      const first = await send();
      expect(first.status).toBe(201);
      const a = await json(first);
      expect(a).not.toHaveProperty("existing");
      const again = await send();
      expect(again.status).toBe(200);
      expect(await json(again)).toEqual({ ...a, existing: true });
      expect(await mediaCount()).toBe(1);
      expect(await objects()).toEqual([`media/${a.id}`]);
    });
  }

  it("the three ways of sending find each other's items", async () => {
    const a = await json(await rawPng());
    for (const send of [base64, fromUrl]) expect(await json(await send())).toMatchObject({ id: a.id, existing: true });
    expect(await mediaCount()).toBe(1);
  });

  it("?new=1 makes a new item", async () => {
    const a = await json(await rawPng());
    const res = await rawPng("&new=1");
    expect(res.status).toBe(201);
    const b = await json(res);
    expect(b.id).not.toBe(a.id);
    expect(b).not.toHaveProperty("existing");
    // With two matches, the oldest is the answer.
    expect((await json(await rawPng())).id).toBe(a.id);
  });

  it("same bytes as a trashed item make a new item", async () => {
    const a = await json(await rawPng());
    expect((await postJson("/api/media/delete", { ids: [a.id] })).status).toBe(200);
    const res = await rawPng();
    expect(res.status).toBe(201);
    const b = await json(res);
    expect(b.id).not.toBe(a.id);
    // The trashed item stays in the trash.
    expect((await env.DB.prepare("SELECT deleted_at FROM media WHERE id = ?").bind(a.id).first<{ deleted_at: string | null }>())!.deleted_at).not.toBeNull();
  });

  it("only the current version counts", async () => {
    const a = await json(await rawPng());
    const replaced = await call("POST", `/api/media/${a.id}/replace?filename=dot.gif`, { body: fixtures.gif, headers: { "Content-Type": "image/gif" } });
    expect(replaced.status).toBe(200);
    const res = await rawPng();
    expect(res.status).toBe(201);
    expect((await json(res)).id).not.toBe(a.id);
    // The replacement's bytes find the item.
    const gif = await call("POST", "/api/media?filename=x.gif", { body: fixtures.gif, headers: { "Content-Type": "image/gif" } });
    expect(gif.status).toBe(200);
    expect(await json(gif)).toMatchObject({ id: a.id, version: 2, existing: true });
  });

  it("a duplicate upload keeps the existing alt", async () => {
    const a = await json(await rawPng("", "first"));
    expect(a.alt).toBe("first");
    expect(await json(await rawPng("", "second"))).toMatchObject({ id: a.id, alt: "first", filename: "dot.png", existing: true });
    expect((await env.DB.prepare("SELECT alt FROM media WHERE id = ?").bind(a.id).first<{ alt: string }>())!.alt).toBe("first");
  });

  it("md5 is stored for every new upload; a session stores null and two identical sessions make two items", async () => {
    const a = await json(await rawPng());
    const stored = await env.DB.prepare("SELECT md5 FROM media_versions WHERE media_id = ?").bind(a.id).first<{ md5: string | null }>();
    expect(stored!.md5).toBe(await md5(fixtures.png));
    const session = async () => {
      const s = await json(await postJson("/api/media/uploads", { filename: "dot.png", size: fixtures.png.length }));
      await putPart(s.uploadId, 1, fixtures.png);
      const done = await call("POST", `/api/media/uploads/${s.uploadId}/complete`);
      expect(done.status).toBe(200);
      return json(done);
    };
    const s1 = await session();
    const s2 = await session();
    expect(new Set([a.id, s1.id, s2.id]).size).toBe(3);
    const rows = (await env.DB.prepare("SELECT media_id, md5 FROM media_versions WHERE media_id IN (?, ?)").bind(s1.id, s2.id).all()).results;
    expect(rows.map((r) => r.md5)).toEqual([null, null]);
  });

  it("an unknown-length URL import that fits one put stores its md5 and is deduplicated", async () => {
    const a = await json(await rawPng());
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(new ReadableStream({ start(c) { c.enqueue(fixtures.png); c.close(); } }), { headers: { "content-type": "image/png" } }));
    const res = await postJson("/api/media", { url: "https://example.com/dot.png" });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id: a.id, existing: true });
    expect(await objects()).toEqual([`media/${a.id}`]);
  });
});

describe("private uploads", () => {
  const PNG = fixtures.png;
  const collectionOf = async (id: string) => (await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(id).first<{ collection: string | null }>())!.collection;
  const urlResponse = (headers: Record<string, string>) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(PNG, { headers: { "content-type": "image/png", ...headers } }));

  it("raw body, base64, URL and sessions store the collection; it reads back as private: <its name>", async () => {
    const files = await privateCollection();
    const ids: string[] = [];
    const take = (m: { id: string; private: false | string }) => {
      expect(m.private).toBe("files");
      ids.push(m.id);
    };
    take((await streamUpload(admin(), { body: new Response(PNG).body!, size: PNG.length, filename: "raw.png" }, undefined, { private: files })).media);
    take(await uploadMedia(admin(), { bytes: PNG, filename: "buffered.png" }, { private: files }));
    take(await uploadMediaBase64(admin(), { base64: btoa(String.fromCharCode(...PNG)), filename: "b64.png" }, { private: files }));
    urlResponse({ "content-length": String(PNG.length) });
    take((await importMediaFromUrl(admin(), { url: "https://example.com/known.png" }, undefined, { private: files })).media);
    urlResponse({}); // no length: the unknown-length path
    take((await importMediaFromUrl(admin(), { url: "https://example.com/unknown.png" }, undefined, { private: files })).media);
    const s = await startUpload(admin(), { filename: "session.png", size: PNG.length, private: files });
    expect(await sessionRows()).toEqual([expect.objectContaining({ collection: "files" })]);
    await corePutPart(admin(), s.uploadId, 1, new Response(PNG).body!, PNG.length);
    take((await completeUpload(admin(), s.uploadId)).media);

    expect(ids).toHaveLength(6);
    for (const id of ids) expect(await collectionOf(id)).toBe("files");
  });

  it("a private upload reads back as private: <its collection>, a public one as private: false", async () => {
    const files = await privateCollection();
    const priv = await uploadMedia(admin(), { bytes: PDF, filename: "a.pdf" }, { private: files });
    const pub = await uploadMedia(admin(), { bytes: PNG, filename: "b.png" });
    expect(priv.private).toBe("files");
    expect(pub.private).toBe(false);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(priv.id).first()).toEqual({ collection: "files" });
  });

  it("without the option every path stores a public item", async () => {
    const pub = [
      (await streamUpload(admin(), { body: new Response(PNG).body!, size: PNG.length, filename: "raw.png" })).media,
      await uploadMedia(admin(), { bytes: PNG, filename: "buffered.png" }),
      await uploadMediaBase64(admin(), { base64: btoa(String.fromCharCode(...PNG)), filename: "b64.png" }),
    ];
    const s = await startUpload(admin(), { filename: "session.png", size: PNG.length });
    expect(await sessionRows()).toEqual([expect.objectContaining({ collection: null })]);
    await corePutPart(admin(), s.uploadId, 1, new Response(PNG).body!, PNG.length);
    pub.push((await completeUpload(admin(), s.uploadId)).media);
    for (const m of pub) {
      expect(m.private).toBe(false);
      expect(await collectionOf(m.id)).toBeNull();
    }
  });

  it("dedupe never crosses the mark", async () => {
    const files = await privateCollection();
    const priv = await uploadMedia(admin(), { bytes: PNG, filename: "a.png" }, { private: files });
    const pub = await uploadMedia(admin(), { bytes: PNG, filename: "b.png" }, { dedupe: true });
    expect(pub.id).not.toBe(priv.id);
    expect(pub.existing).toBeUndefined();
    const again = await uploadMedia(admin(), { bytes: PNG, filename: "c.png" }, { dedupe: true, private: files });
    expect([priv.id, pub.id]).not.toContain(again.id);
    expect(again.existing).toBeUndefined();
    expect((await uploadMedia(admin(), { bytes: PNG, filename: "d.png" }, { dedupe: true })).id).toBe(pub.id); // public↔public still dedupes
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(3);
  });

  it("a replace keeps the item's mark", async () => {
    const files = await privateCollection();
    const priv = await uploadMedia(admin(), { bytes: PNG, filename: "a.png" }, { private: files });
    const replaced = await replaceMedia(admin(), priv.id, { bytes: fixtures.gif, filename: "a.gif", mimeType: "image/gif" });
    expect(replaced.media).toMatchObject({ id: priv.id, version: 2, private: "files" });
    expect(await collectionOf(priv.id)).toBe("files");
    const pub = await uploadMedia(admin(), { bytes: PNG, filename: "p.png" });
    const replacedPub = await replaceMedia(admin(), pub.id, { bytes: fixtures.gif, filename: "p.gif", mimeType: "image/gif" });
    expect(replacedPub.media).toMatchObject({ id: pub.id, version: 2, private: false });
    expect(await collectionOf(pub.id)).toBeNull();
  });

  it("private on a replace, or on an import session, is refused, not ignored", async () => {
    const files = await privateCollection();
    const pub = await uploadMedia(admin(), { bytes: PNG, filename: "p.png" });
    const body = () => new Response(fixtures.gif).body!;
    await expect(streamUpload(admin(), { body: body(), size: fixtures.gif.length, filename: "p.gif" }, { replace: pub.id }, { private: files })).rejects.toMatchObject({ code: "bad_request" });
    await expect(startUpload(admin(), { filename: "p.gif", size: 10, replace: pub.id, private: files })).rejects.toMatchObject({ code: "bad_request" });
    await expect(startUpload(admin(), { filename: "p.gif", size: 10, importId: "m_0123456789ab", private: files })).rejects.toMatchObject({ code: "bad_request" });
    expect(await collectionOf(pub.id)).toBeNull();
    expect(await sessionRows()).toEqual([]);
    expect((await env.MEDIA.list({ prefix: "media-v/" })).objects).toEqual([]);
  });
});
