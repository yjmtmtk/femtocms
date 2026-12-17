import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCtx } from "../src/core/context";
import { guardedDb } from "../src/core/d1";
import {
  getMediaRecord, listMedia, md5Hex, serveMedia, updateMedia, uploadMedia, uploadMediaBase64,
} from "../src/core/media";
import { importMediaFromUrl } from "../src/core/media-upload";
import { mediaStableUrl, mediaUrl } from "../src/core/present";
import { trashMediaMany } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { md5 } from "./fixtures/md5";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");
const hanako = () => userCtx("contributor", "u_hanako", "hanako");
const MB20 = 20 * 1024 * 1024;
const noReq = { version: null, range: null, ifRange: null, ifNoneMatch: null };
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

afterEach(() => vi.restoreAllMocks());

describe("uploadMedia", () => {
  it("can be uploaded and served (Japanese filename)", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "お知らせ 画像.png", alt: "冬" });
    expect(m).toMatchObject({ width: 1, height: 1, mimeType: "image/png", alt: "冬", filename: "お知らせ 画像.png", size: fixtures.png.length });
    expect(m.id).toMatch(/^m_[0-9a-z]{12}$/);
    const res = await SELF.fetch(mediaUrl("https://cms.test", m));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename*=UTF-8''${encodeURIComponent("お知らせ 画像.png")}`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
  });
  it("the R2 key is media/<id>", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.gif, filename: "a.gif" });
    expect(await env.MEDIA.head(`media/${m.id}`)).not.toBeNull();
  });
  it("upload writes version 1", async () => {
    const m = await uploadMedia(hanako(), { bytes: fixtures.png, filename: "a.png" });
    expect(m.version).toBe(1);
    expect((await env.DB.prepare("SELECT * FROM media_versions WHERE media_id = ?").bind(m.id).all()).results).toEqual([
      {
        media_id: m.id, version: 1, r2_key: `media/${m.id}`, filename: "a.png", mime_type: "image/png", size: fixtures.png.length,
        width: 1, height: 1, created_at: m.createdAt, created_by: "u_hanako", md5: await md5(fixtures.png),
      },
    ]);
    expect((await getMediaRecord(admin(), m.id)).version).toBe(1);
  });
  it("over 20MB gives payload_too_large", async () => {
    await expect(uploadMedia(admin(), { bytes: new Uint8Array(MB20 + 1), filename: "big.bin" }))
      .rejects.toMatchObject({ code: "payload_too_large" });
  });
  it("exactly 20MB is accepted", async () => {
    const m = await uploadMedia(admin(), { bytes: new Uint8Array(MB20), filename: "big.bin" });
    expect(m.size).toBe(MB20);
  });
  it("public cannot upload", async () => {
    await expect(uploadMedia(pub(), { bytes: fixtures.png, filename: "a.png" })).rejects.toMatchObject({ code: "unauthorized" });
  });
  it("the read role gets forbidden", async () => {
    await expect(uploadMedia(reader(), { bytes: fixtures.png, filename: "a.png" })).rejects.toMatchObject({ code: "forbidden" });
  });
  it("without mimeType it is inferred from the extension, and octet-stream if unknown", async () => {
    expect((await uploadMedia(admin(), { bytes: fixtures.jpeg, filename: "x.JPG" })).mimeType).toBe("image/jpeg");
    expect((await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: "x.unknownext" })).mimeType).toBe("application/octet-stream");
    expect((await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: "noext" })).mimeType).toBe("application/octet-stream");
  });
  it("mimeType is lowercased and its parameters are dropped; if its format is invalid it is inferred from the extension", async () => {
    expect((await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: "a.txt", mimeType: "Text/Plain; charset=utf-8" })).mimeType).toBe("text/plain");
    expect((await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", mimeType: "nonsense" })).mimeType).toBe("image/png");
  });
  it("width/height are null for non-images", async () => {
    const m = await uploadMedia(admin(), { bytes: new Uint8Array([1, 2]), filename: "a.pdf" });
    expect(m).toMatchObject({ mimeType: "application/pdf", width: null, height: null, alt: "" });
  });
  it("path separators and control characters are removed from the filename, Japanese is kept, and it is truncated to 200 characters", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a/b\\c\u0000\n.png" });
    expect(a.filename).toBe("abc.png");
    const j = await uploadMedia(admin(), { bytes: fixtures.png, filename: "日本語のファイル.png" });
    expect(j.filename).toBe("日本語のファイル.png");
    const long = await uploadMedia(admin(), { bytes: fixtures.png, filename: `${"あ".repeat(300)}.png` });
    expect([...long.filename]).toHaveLength(200);
    expect(long.filename.endsWith(".png")).toBe(true);
    expect((await uploadMedia(admin(), { bytes: fixtures.png, filename: "///" })).filename).toBe("file");
    expect((await uploadMedia(admin(), { bytes: fixtures.png, filename: ".." })).filename).toBe("file");
  });
  it("an unpaired surrogate is replaced with U+FFFD (a paired emoji is kept)", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "\ud800x\udc00😀.png" });
    expect(m.filename).toBe("\ufffdx\ufffd😀.png");
  });
});

describe("uploadMedia: when the D1 write fails (no orphan is left in R2)", () => {
  /** An admin ctx whose INSERT INTO media fails. */
  const failingInsert = () => {
    const ctx = admin();
    const db = new Proxy(ctx.db, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "prepare") {
        return (sql: string) => {
          if (/^INSERT INTO media/i.test(sql)) throw new Error("D1_ERROR: simulated");
          return t.prepare(sql);
        };
      }
      return typeof v === "function" ? v.bind(t) : v;
    } });
    return { ...ctx, db } as typeof ctx;
  };
  const keys = async () => (await env.MEDIA.list({ prefix: "media/" })).objects.map((o) => o.key);

  it("the R2 object is deleted and then the original error is thrown", async () => {
    await expect(uploadMedia(failingInsert(), { bytes: fixtures.png, filename: "a.png" })).rejects.toThrow("simulated");
    expect(await keys()).toEqual([]);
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

  it("a lost connection after the batch committed keeps the object, and the item serves", async () => {
    const e = await uploadMedia(lostBatch("after"), { bytes: fixtures.png, filename: "a.png" }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "unavailable", retrySafe: false });
    const [row] = (await env.DB.prepare("SELECT id FROM media").all<{ id: string }>()).results;
    expect(await keys()).toEqual([`media/${row.id}`]);
    const m = await getMediaRecord(admin(), row.id);
    const res = await SELF.fetch(mediaUrl("https://cms.test", m));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
  });

  it("a lost connection before the batch committed deletes the object", async () => {
    await expect(uploadMedia(lostBatch("before"), { bytes: fixtures.png, filename: "a.png" })).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(await keys()).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(0);
  });

  it("a duplicate whose batch lost its connection after committing still deletes the new object", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await expect(uploadMedia(lostBatch("after"), { bytes: fixtures.png, filename: "b.png" }, { dedupe: true })).rejects.toMatchObject({ code: "unavailable" });
    expect(await keys()).toEqual([`media/${a.id}`]);
  });

  it("when the check after a lost connection fails too, the object is kept", async () => {
    const ctx = lostBatch("before");
    const prepare = ctx.db.prepare.bind(ctx.db);
    ctx.db = new Proxy(ctx.db, { get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          if (/^SELECT 1 FROM media WHERE id/i.test(sql)) throw new Error("D1_ERROR: simulated");
          return prepare(sql);
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    } });
    await expect(uploadMedia(ctx, { bytes: fixtures.png, filename: "a.png" })).rejects.toMatchObject({ code: "unavailable" });
    expect(await keys()).toHaveLength(1);
  });
});

describe("uploadMediaBase64", () => {
  it("can be saved from base64", async () => {
    const m = await uploadMediaBase64(admin(), { base64: b64(fixtures.png), filename: "a.png" });
    expect(m).toMatchObject({ width: 1, height: 1, mimeType: "image/png", size: fixtures.png.length });
  });
  it("accepts a data URL prefix and line breaks, and picks up the mime type", async () => {
    const m = await uploadMediaBase64(admin(), { base64: `data:image/gif;base64,${b64(fixtures.gif).replace(/(.{20})/g, "$1\n")}`, filename: "noext" });
    expect(m).toMatchObject({ mimeType: "image/gif", width: 1, height: 1 });
  });
  it("invalid base64 gives bad_request", async () => {
    await expect(uploadMediaBase64(admin(), { base64: "***not base64***", filename: "a.png" })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("base64 with broken padding gives bad_request, not 500", async () => {
    for (const base64 of ["AA=", "A==", "AAAAA==", "A", "AAAAA"]) {
      await expect(uploadMediaBase64(admin(), { base64, filename: "a.bin" })).rejects.toMatchObject({ code: "bad_request" });
    }
  });
  it("base64 without padding is accepted", async () => {
    const m = await uploadMediaBase64(admin(), { base64: "AAA", filename: "a.bin" });
    expect(m.size).toBe(2);
  });
  it("base64 over 20MB gives payload_too_large", async () => {
    await expect(uploadMediaBase64(admin(), { base64: "A".repeat(Math.ceil(((MB20 + 1) * 4) / 3) + 4), filename: "big.bin" }))
      .rejects.toMatchObject({ code: "payload_too_large" });
  });
  it("not allowed for public", async () => {
    await expect(uploadMediaBase64(pub(), { base64: b64(fixtures.png), filename: "a.png" })).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("importMediaFromUrl", () => {
  const mockFetch = (res: Response | (() => Response)) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => (typeof res === "function" ? res() : res));
  const png = () => new Response(fixtures.png, { headers: { "content-type": "image/png" } });

  it("imports from a URL; the filename is the last segment of the URL (decoded)", async () => {
    const spy = mockFetch(png);
    const { media: m } = await importMediaFromUrl(admin(), { url: "https://example.com/img/%E5%86%AC%E3%81%AE%E7%94%BB%E5%83%8F.png?x=1", alt: "冬" });
    expect(spy).toHaveBeenCalledOnce();
    expect(m).toMatchObject({ filename: "冬の画像.png", mimeType: "image/png", width: 1, height: 1, alt: "冬" });
    expect((await env.MEDIA.head(`media/${m.id}`))?.size).toBe(fixtures.png.length);
  });
  it("an explicit filename wins, and without a last segment it is file", async () => {
    mockFetch(png);
    expect((await importMediaFromUrl(admin(), { url: "https://example.com/a.png", filename: "mine.png" })).media.filename).toBe("mine.png");
    expect((await importMediaFromUrl(admin(), { url: "https://example.com/" })).media.filename).toBe("file");
  });
  it("with no or a generic Content-Type, it is inferred from the extension", async () => {
    mockFetch(() => new Response(fixtures.jpeg, { headers: { "content-type": "application/octet-stream" } }));
    expect((await importMediaFromUrl(admin(), { url: "https://example.com/a.jpg" })).media.mimeType).toBe("image/jpeg");
  });
  it("Content-Type parameters are dropped", async () => {
    mockFetch(() => new Response("hi", { headers: { "content-type": "text/plain; charset=utf-8" } }));
    expect((await importMediaFromUrl(admin(), { url: "https://example.com/a.txt" })).media.mimeType).toBe("text/plain");
  });
  it("anything other than http/https gives bad_request (no fetch)", async () => {
    const spy = mockFetch(png);
    for (const url of ["ftp://example.com/a.png", "file:///etc/passwd", "not a url"]) {
      await expect(importMediaFromUrl(admin(), { url })).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(spy).not.toHaveBeenCalled();
  });
  it("a failed fetch gives bad_request, with the status in the hint", async () => {
    mockFetch(() => new Response("nope", { status: 404 }));
    await expect(importMediaFromUrl(admin(), { url: "https://example.com/a.png" }))
      .rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("404") });
  });
  it("a network error also gives bad_request", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("boom"));
    await expect(importMediaFromUrl(admin(), { url: "https://example.com/a.png" }))
      .rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("boom") });
  });
  it("not allowed for public (no fetch)", async () => {
    const spy = mockFetch(png);
    await expect(importMediaFromUrl(pub(), { url: "https://example.com/a.png" })).rejects.toMatchObject({ code: "unauthorized" });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("same bytes, same file (core)", () => {
  it("R2 gives the MD5 of a single-part put", async () => {
    const bytes = new TextEncoder().encode("hello world");
    const expected = await md5(bytes);
    expect(expected).toBe("5eb63bbbe01eeed093cb22bb8f5acdc3");
    expect(md5Hex(await env.MEDIA.put("probe/a", bytes))).toBe(expected);
    const fixed = new FixedLengthStream(bytes.byteLength);
    const writing = (async () => {
      const w = fixed.writable.getWriter();
      await w.write(bytes);
      await w.close();
    })();
    expect(md5Hex(await env.MEDIA.put("probe/b", fixed.readable))).toBe(expected);
    await writing;
    // list() objects carry it too: import reads it from there.
    expect((await env.MEDIA.list({ prefix: "probe/" })).objects.map(md5Hex)).toEqual([expected, expected]);
    // A multipart object has none.
    const mp = await env.MEDIA.createMultipartUpload("probe/m");
    expect(md5Hex(await mp.complete([await mp.uploadPart(1, bytes)]))).toBeNull();
    expect(md5Hex(null)).toBeNull();
  });

  it("without dedupe (the default) the same bytes make a new item", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const b = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png" });
    expect(b.id).not.toBe(a.id);
    expect(b).not.toHaveProperty("existing");
  });

  it("with dedupe the same bytes return the existing item, its alt and filename kept, and the new object is deleted", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", alt: "first" });
    const b = await uploadMediaBase64(admin(), { base64: b64(fixtures.png), filename: "b.png", alt: "second" }, { dedupe: true });
    expect(b).toEqual({ ...a, existing: true });
    expect((await env.MEDIA.list({ prefix: "media/" })).objects.map((o) => o.key)).toEqual([`media/${a.id}`]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions").first<{ n: number }>())!.n).toBe(1);
    // Other bytes are a new item.
    const c = await uploadMedia(admin(), { bytes: fixtures.gif, filename: "c.gif" }, { dedupe: true });
    expect(c.id).not.toBe(a.id);
    expect(c).not.toHaveProperty("existing");
  });

  it("listMedia with md5 and size lists live media whose current version matches", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const b = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png" });
    await uploadMedia(admin(), { bytes: fixtures.gif, filename: "c.gif" });
    await trashMediaMany(admin(), [b.id]);
    const hex = await md5(fixtures.png);
    const r = await listMedia(admin(), { md5: hex, size: fixtures.png.length });
    expect(r).toMatchObject({ hasMore: false });
    expect(r.items.map((m) => m.id)).toEqual([a.id]);
    expect((await listMedia(admin(), { md5: hex, size: fixtures.png.length + 1 })).items).toEqual([]);
    expect((await listMedia(admin(), { md5: hex.toUpperCase(), size: fixtures.png.length })).items).toHaveLength(1);
  });

  it("listMedia echoes the applied md5 (lower case) and size, and an unfiltered list has neither key", async () => {
    await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const hex = await md5(fixtures.png);
    const filtered = await listMedia(admin(), { md5: hex.toUpperCase(), size: fixtures.png.length });
    expect(filtered).toMatchObject({ md5: hex, size: fixtures.png.length });
    expect(await listMedia(admin(), { md5: hex, size: fixtures.png.length + 1 })).toMatchObject({ items: [], md5: hex, size: fixtures.png.length + 1 });
    const plain = await listMedia(admin(), {});
    expect(Object.keys(plain).sort()).toEqual(["hasMore", "items", "limit", "offset"]);
  });

  it("listMedia refuses an md5 without a size, a size without an md5, and a malformed md5", async () => {
    const issues = async (p: Promise<unknown>) => {
      const e = await p.then(() => null, (x) => x);
      expect(e).toMatchObject({ code: "validation_failed" });
      return e.issues.map((i: { path: string }) => i.path);
    };
    expect(await issues(listMedia(admin(), { md5: "0".repeat(32) }))).toEqual(["size"]);
    expect(await issues(listMedia(admin(), { size: 1 }))).toEqual(["md5"]);
    expect(await issues(listMedia(admin(), { md5: "xyz", size: 1 }))).toEqual(["md5"]);
    expect(await issues(listMedia(admin(), { md5: "0".repeat(32), size: -1 }))).toEqual(["size"]);
  });
});

describe("updateMedia / getMediaRecord", () => {
  it("updates alt", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", alt: "旧" });
    const u = await updateMedia(admin(), m.id, { alt: "新" });
    expect(u).toMatchObject({ id: m.id, alt: "新", filename: "a.png" });
    expect((await getMediaRecord(admin(), m.id)).alt).toBe("新");
  });
  it("a missing or trashed item gives not_found", async () => {
    await expect(updateMedia(admin(), "m_zzzzzzzzzzzz", { alt: "x" })).rejects.toMatchObject({ code: "not_found" });
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.DB.prepare("UPDATE media SET deleted_at = 'now' WHERE id = ?").bind(m.id).run();
    await expect(getMediaRecord(admin(), m.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(updateMedia(admin(), m.id, { alt: "x" })).rejects.toMatchObject({ code: "not_found" });
  });
  it("admin only", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await expect(updateMedia(pub(), m.id, { alt: "x" })).rejects.toMatchObject({ code: "unauthorized" });
    await expect(getMediaRecord(reader(), m.id)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("listMedia", () => {
  const at = (iso: string) => ({ ...admin(), now: () => new Date(iso) });
  it("newest first, excludes the trash, and returns limit/offset/hasMore", async () => {
    const a = await uploadMedia(at("2026-01-01T00:00:00.000Z"), { bytes: fixtures.png, filename: "a.png" });
    const b = await uploadMedia(at("2026-01-02T00:00:00.000Z"), { bytes: fixtures.png, filename: "b.png" });
    const c = await uploadMedia(at("2026-01-03T00:00:00.000Z"), { bytes: fixtures.png, filename: "c.png" });
    await env.DB.prepare("UPDATE media SET deleted_at = 'now' WHERE id = ?").bind(b.id).run();
    const r = await listMedia(admin(), {});
    expect(r).toMatchObject({ hasMore: false, limit: 10, offset: 0 });
    expect(r.items.map((m) => m.id)).toEqual([c.id, a.id]);
  });
  it("limit / offset slice the list, and limit is capped at 100", async () => {
    for (let i = 1; i <= 3; i++) await uploadMedia(at(`2026-01-0${i}T00:00:00.000Z`), { bytes: fixtures.png, filename: `${i}.png` });
    const r = await listMedia(admin(), { limit: 1, offset: 1 });
    expect(r).toMatchObject({ hasMore: true, limit: 1, offset: 1 });
    expect(r.items.map((m) => m.filename)).toEqual(["2.png"]);
    expect((await listMedia(admin(), { limit: 1000 })).limit).toBe(100);
  });
  it("hasMore at the edges, and total only on request (also with md5 and size)", async () => {
    for (let i = 1; i <= 3; i++) await uploadMedia(at(`2026-01-0${i}T00:00:00.000Z`), { bytes: fixtures.png, filename: `${i}.png` });
    const two = await listMedia(admin(), { limit: 2 });
    expect(Object.keys(two)).toEqual(["items", "limit", "offset", "hasMore"]);
    expect(two.items.map((m) => m.filename)).toEqual(["3.png", "2.png"]);
    expect(two.hasMore).toBe(true);
    expect(await listMedia(admin(), { limit: 3 })).toMatchObject({ hasMore: false });
    expect(await listMedia(admin(), { limit: 1, offset: 2 })).toMatchObject({ hasMore: false, items: [{ filename: "1.png" }] });
    expect(await listMedia(admin(), { offset: 5 })).toEqual({ items: [], limit: 10, offset: 5, hasMore: false });
    const counted = await listMedia(admin(), { limit: 1, total: true });
    expect(Object.keys(counted)).toEqual(["items", "limit", "offset", "hasMore", "total"]);
    expect(counted).toMatchObject({ hasMore: true, total: 3 });
    const hex = await md5(fixtures.png);
    const same = await listMedia(admin(), { md5: hex, size: fixtures.png.length, limit: 2, total: true });
    expect(Object.keys(same)).toEqual(["items", "limit", "offset", "hasMore", "total", "md5", "size"]);
    expect(same).toMatchObject({ hasMore: true, total: 3, md5: hex, size: fixtures.png.length });
    expect(same.items.map((m) => m.filename)).toEqual(["1.png", "2.png"]);
    expect(await listMedia(admin(), { md5: hex, size: fixtures.png.length })).toMatchObject({ hasMore: false });
    expect(await listMedia(admin(), { md5: hex, size: fixtures.png.length })).not.toHaveProperty("total");
  });
  it("admin only", async () => {
    await expect(listMedia(pub(), {})).rejects.toMatchObject({ code: "unauthorized" });
    await expect(listMedia(reader(), {})).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("roles", () => {
  it("a contributor uploads (bytes, base64, URL import) and sets alt at upload", async () => {
    const m = await uploadMedia(hanako(), { bytes: fixtures.png, filename: "a.png", alt: "冬" });
    expect(m.alt).toBe("冬");
    expect((await uploadMediaBase64(hanako(), { base64: b64(fixtures.png), filename: "b.png" })).filename).toBe("b.png");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(fixtures.png, { headers: { "content-type": "image/png" } }));
    expect((await importMediaFromUrl(hanako(), { url: "https://example.com/c.png" })).media.filename).toBe("c.png");
  });

  it("changing alt text needs the editor, manager or admin role: alt is public, so a contributor gets forbidden and nothing changes", async () => {
    const m = await uploadMedia(hanako(), { bytes: fixtures.png, filename: "a.png", alt: "旧" });
    await expect(updateMedia(hanako(), m.id, { alt: "新" })).rejects.toMatchObject({
      code: "forbidden", hint: expect.stringContaining("ask an editor, manager or admin."),
    });
    expect((await getMediaRecord(admin(), m.id)).alt).toBe("旧");
    expect((await updateMedia(userCtx("editor", "u_ed", "ed"), m.id, { alt: "新" })).alt).toBe("新");
    expect((await updateMedia(admin(), m.id, { alt: "新しい" })).alt).toBe("新しい");
  });

  it("a reader cannot upload, change alt or list media; deleting media needs an admin, not an editor", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", alt: "旧" });
    const forbidden = { code: "forbidden" };
    await expect(uploadMedia(reader(), { bytes: fixtures.png, filename: "x.png" })).rejects.toMatchObject(forbidden);
    await expect(uploadMediaBase64(reader(), { base64: b64(fixtures.png), filename: "x.png" })).rejects.toMatchObject(forbidden);
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(importMediaFromUrl(reader(), { url: "https://example.com/x.png" })).rejects.toMatchObject(forbidden);
    expect(spy).not.toHaveBeenCalled();
    await expect(updateMedia(reader(), m.id, { alt: "x" })).rejects.toMatchObject(forbidden);
    await expect(listMedia(reader(), {})).rejects.toMatchObject(forbidden);
    for (const role of ["editor", "contributor"] as const) {
      await expect(trashMediaMany(userCtx(role, "u_x", "x"), [m.id])).rejects.toMatchObject(forbidden);
    }
    expect(await getMediaRecord(hanako(), m.id)).toMatchObject({ id: m.id, alt: "旧" });
  });
});

describe("serveMedia / GET /media/:id/:filename", () => {
  it("the filename part is ignored and the id is used for lookup", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const res = await SELF.fetch(`https://cms.test/media/${m.id}/anything-else.png`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
    expect((await SELF.fetch(`https://cms.test/media/${m.id}`)).status).toBe(200);
  });
  it("versioned URL is immutable", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    expect(mediaUrl("https://cms.test", m)).toBe(`https://cms.test/media/${m.id}/a.png?v=1`);
    const res = await SELF.fetch(mediaUrl("https://cms.test", m));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("etag")).toBe(`"${m.id}-v1"`);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    await res.arrayBuffer();
  });
  it("stable URL serves the latest with a 60 second cache", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const res = await SELF.fetch(mediaStableUrl("https://cms.test", m));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(res.headers.get("etag")).toBe(`"${m.id}-v1"`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
  });
  it("If-None-Match answers 304 on both URLs", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    for (const url of [mediaUrl("https://cms.test", m), mediaStableUrl("https://cms.test", m)]) {
      const res = await SELF.fetch(url, { headers: { "If-None-Match": `"${m.id}-v1"` } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(`"${m.id}-v1"`);
      expect(await res.text()).toBe("");
      expect((await SELF.fetch(url, { headers: { "If-None-Match": '"other"' } })).status).toBe(200);
    }
  });
  it("an old version that is gone serves the latest with the short cache", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const res = await SELF.fetch(`https://cms.test/media/${m.id}/a.png?v=99`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(res.headers.get("etag")).toBe(`"${m.id}-v1"`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
  });
  it("a media row without a media_versions row still serves from media/<id>", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.DB.prepare("DELETE FROM media_versions WHERE media_id = ?").bind(m.id).run();
    for (const url of [mediaUrl("https://cms.test", m), mediaStableUrl("https://cms.test", m)]) {
      const res = await SELF.fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(fixtures.png);
    }
  });
  it("serves an older version from its own object and the latest from the current one", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.MEDIA.put(`media-v/${m.id}/t2`, fixtures.gif, { httpMetadata: { contentType: "image/gif" } });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) VALUES (?, 2, ?, 'b.gif', 'image/gif', ?, 1, 1, 't', NULL)")
        .bind(m.id, `media-v/${m.id}/t2`, fixtures.gif.length),
      env.DB.prepare("UPDATE media SET version = 2, filename = 'b.gif', mime_type = 'image/gif', size = ? WHERE id = ?").bind(fixtures.gif.length, m.id),
    ]);
    const v1 = await SELF.fetch(`https://cms.test/media/${m.id}/a.png?v=1`);
    expect(v1.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(v1.headers.get("etag")).toBe(`"${m.id}-v1"`);
    expect(v1.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await v1.arrayBuffer())).toEqual(fixtures.png);
    const v2 = await SELF.fetch(`https://cms.test/media/${m.id}/b.gif?v=2`);
    expect(v2.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(v2.headers.get("etag")).toBe(`"${m.id}-v2"`);
    expect(new Uint8Array(await v2.arrayBuffer())).toEqual(fixtures.gif);
    const latest = await SELF.fetch(`https://cms.test/media/${m.id}/b.gif`);
    expect(latest.headers.get("cache-control")).toBe("public, max-age=60");
    expect(latest.headers.get("etag")).toBe(`"${m.id}-v2"`);
    expect(new Uint8Array(await latest.arrayBuffer())).toEqual(fixtures.gif);
  });
  it("the filename segment is ignored", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const res = await SELF.fetch(`https://cms.test/media/${m.id}/other.pdf?v=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    await res.arrayBuffer();
  });
  describe("Range", () => {
    const bytes = new Uint8Array(Array.from({ length: 20 }, (_, i) => i));
    const get = async (range: string, init: RequestInit = {}) => {
      const m = await uploadMedia(admin(), { bytes, filename: "a.mp4" });
      return SELF.fetch(mediaUrl("https://cms.test", m), { ...init, headers: { Range: range, ...(init.headers as Record<string, string>) } });
    };
    it("a single range answers 206", async () => {
      const res = await get("bytes=2-5");
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 2-5/20");
      expect(res.headers.get("content-length")).toBe("4");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(2, 6));
    });
    it("a suffix range answers the last bytes", async () => {
      const res = await get("bytes=-3");
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 17-19/20");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(17));
    });
    it("an open range runs to the end", async () => {
      const res = await get("bytes=4-");
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 4-19/20");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(4));
    });
    it("an end past the size is clamped", async () => {
      const res = await get("bytes=15-999");
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 15-19/20");
      expect(res.headers.get("content-length")).toBe("5");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(15));
    });
    it("a multi-range request answers 200 with the full body", async () => {
      const res = await get("bytes=0-1,4-5");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-range")).toBeNull();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    });
    it("an unsatisfiable range answers 416", async () => {
      for (const r of ["bytes=20-", "bytes=30-40", "bytes=-0"]) {
        const res = await get(r);
        expect(res.status).toBe(416);
        expect(res.headers.get("content-range")).toBe("bytes */20");
        await res.arrayBuffer();
      }
    });
    it("If-Range with the current ETag answers 206", async () => {
      const m = await uploadMedia(admin(), { bytes, filename: "a.mp4" });
      const res = await SELF.fetch(mediaUrl("https://cms.test", m), { headers: { Range: "bytes=2-5", "If-Range": `"${m.id}-v1"` } });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 2-5/20");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(2, 6));
    });
    it("If-Range with an old ETag answers 200 with the full body", async () => {
      const m = await uploadMedia(admin(), { bytes, filename: "a.mp4" });
      const res = await SELF.fetch(mediaStableUrl("https://cms.test", m), { headers: { Range: "bytes=2-5", "If-Range": `"${m.id}-v0"` } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-range")).toBeNull();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    });
    it("a weak or date If-Range answers 200 with the full body", async () => {
      const m = await uploadMedia(admin(), { bytes, filename: "a.mp4" });
      for (const ifRange of [`W/"${m.id}-v1"`, "Wed, 21 Oct 2026 07:28:00 GMT"]) {
        const res = await SELF.fetch(mediaUrl("https://cms.test", m), { headers: { Range: "bytes=2-5", "If-Range": ifRange } });
        expect(res.status).toBe(200);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
      }
    });
    it("a malformed or non-bytes range is ignored", async () => {
      for (const r of ["items=0-1", "bytes=a-b", "bytes=5-2", "bytes"]) {
        const res = await get(r);
        expect(res.status).toBe(200);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
      }
    });
  });
  it("HEAD returns the headers without a body", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const res = await SELF.fetch(mediaUrl("https://cms.test", m), { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(fixtures.png.length));
    expect(res.headers.get("etag")).toBe(`"${m.id}-v1"`);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(await res.text()).toBe("");
  });
  it("a missing or trashed item gives 404", async () => {
    expect((await SELF.fetch("https://cms.test/media/m_zzzzzzzzzzzz/a.png")).status).toBe(404);
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.DB.prepare("UPDATE media SET deleted_at = 'now' WHERE id = ?").bind(m.id).run();
    const res = await SELF.fetch(mediaUrl("https://cms.test", m));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });
  it("a row without a body in R2 gives 404", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.MEDIA.delete(`media/${m.id}`);
    expect((await serveMedia(pub(), m.id, noReq)).status).toBe(404);
  });
  it("safe types are inline and keep their original Content-Type", async () => {
    for (const [name, mime] of [["a.pdf", "application/pdf"], ["a.mp4", "video/mp4"], ["a.mp3", "audio/mpeg"], ["a.txt", "text/plain"], ["a.webp", "image/webp"]]) {
      const m = await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: name });
      const res = await serveMedia(pub(), m.id, noReq);
      expect(res.headers.get("content-type")).toBe(mime);
      expect(res.headers.get("content-disposition")).toMatch(/^inline; /);
      await res.arrayBuffer();
    }
  });
  it("SVG / HTML / others are octet-stream attachments (not executed on the CMS origin)", async () => {
    for (const name of ["a.svg", "a.html", "a.js", "a.xml", "a.zip", "a.unknownext"]) {
      const m = await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: name });
      const res = await serveMedia(pub(), m.id, noReq);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      await res.arrayBuffer();
    }
    const spoof = await uploadMedia(admin(), { bytes: new Uint8Array([1]), filename: "x.png", mimeType: "text/html" });
    const res = await serveMedia(pub(), spoof.id, noReq);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    await res.arrayBuffer();
  });
  it("filename* in Content-Disposition is escaped per RFC 5987", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "it's (a)*.png" });
    const res = await serveMedia(pub(), m.id, noReq);
    expect(res.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''it%27s%20%28a%29%2A.png");
    await res.arrayBuffer();
  });
});
