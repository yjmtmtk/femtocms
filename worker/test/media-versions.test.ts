import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { bootstrapSql } from "../src/core/key-format";
import { listVersions, MEDIA_VERSIONS_KEPT, restoreVersion } from "../src/core/media-versions";
import { replaceMedia } from "../src/core/media-upload";
import { publicFingerprint } from "../src/core/webhook";
import { app } from "../src/index";
import { fixtures } from "./fixtures/images";
import { md5 } from "./fixtures/md5";
import { userKey } from "./fixtures/users";

// The owner (u_owner, admin) holds K; other users get their own keys.
const K = "fcms_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

interface Opts { key?: string; body?: BodyInit; headers?: Record<string, string> }
const call = (method: string, path: string, { key = K, body, headers }: Opts = {}) =>
  SELF.fetch(`https://cms.test${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...headers }, body });
const postJson = (path: string, body: unknown, key = K) =>
  call("POST", path, { key, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const admin = () => createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" });
// Decoded by hand: Response.text() warns about bodies whose type is not text.
const decode = async (res: Response) => new TextDecoder().decode(await res.arrayBuffer());
const text = async (url: string, init?: RequestInit) => decode(await SELF.fetch(url, init));
// A string body would get Content-Type text/plain from fetch; as bytes, the filename (or the given type) decides.
const raw = (body: BodyInit) => (typeof body === "string" ? new TextEncoder().encode(body) : body);
const upload = async (filename: string, body: BodyInit, type?: string) =>
  json(await call("POST", `/api/media?filename=${encodeURIComponent(filename)}`, { body: raw(body), headers: type ? { "Content-Type": type } : {} }));
const replace = (id: string, filename: string, body: BodyInit, opts: { key?: string; type?: string } = {}) =>
  call("POST", `/api/media/${id}/replace?filename=${encodeURIComponent(filename)}`, {
    key: opts.key, body: raw(body), headers: opts.type ? { "Content-Type": opts.type } : {},
  });
const versionRows = async (id: string) => (await env.DB
  .prepare("SELECT version, r2_key FROM media_versions WHERE media_id = ? ORDER BY version").bind(id)
  .all<{ version: number; r2_key: string }>()).results;
const bytesOf = (s: string) => ({ bytes: new TextEncoder().encode(s), filename: "a.txt" });

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
});
afterEach(() => vi.restoreAllMocks());

describe("replace", () => {
  it("replace keeps the id and bumps the version", async () => {
    const m = await upload("menu.pdf", "one");
    const res = await replace(m.id, "menu.pdf", "two");
    expect(res.status).toBe(200);
    const r = await json(res);
    expect(r).toMatchObject({ id: m.id, version: 2, filename: "menu.pdf", size: 3 });
    expect(r.warning).toBeUndefined();
    expect(r.url).toBe(`https://cms.test/media/${m.id}/menu.pdf?v=2`);
    expect(r.stableUrl).toBe(m.stableUrl);
    expect(await text(r.stableUrl)).toBe("two");
    expect(await text(r.url)).toBe("two");
    expect(await text(m.url)).toBe("one"); // ?v=1 still serves the old bytes
    expect((await json(await call("GET", "/api/media"))).items).toEqual([expect.objectContaining({ id: m.id, version: 2 })]);
  });

  it("replace can rename the file", async () => {
    const m = await upload("old-name.pdf", "one");
    const r = await json(await replace(m.id, "new-name.pdf", "two"));
    expect(r).toMatchObject({ id: m.id, version: 2, filename: "new-name.pdf" });
    expect(await text(`https://cms.test/media/${m.id}/old-name.pdf`)).toBe("two");
    expect(await text(r.stableUrl)).toBe("two");
  });

  it("replace takes JSON base64 and JSON url bodies too", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    const b = await json(await postJson(`/api/media/${m.id}/replace`, { base64: btoa("two"), filename: "b.txt" }));
    expect(b).toMatchObject({ id: m.id, version: 2, filename: "b.txt" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response("three", { headers: { "content-type": "text/plain", "content-length": "5" } }));
    const u = await json(await postJson(`/api/media/${m.id}/replace`, { url: "https://example.com/files/c.txt" }));
    expect(u).toMatchObject({ id: m.id, version: 3, filename: "c.txt", size: 5 });
    expect(await text(u.stableUrl)).toBe("three");
  });

  it("an image can only be replaced by an image", async () => {
    const m = await upload("dot.png", fixtures.png, "image/png");
    const res = await replace(m.id, "a.pdf", "not an image");
    expect(res.status).toBe(400);
    const err = (await json(res)).error;
    expect(err.code).toBe("bad_request");
    expect(err.message).toContain("image/png");
    expect(err.message).toContain("application/pdf");
    expect((await env.MEDIA.list({ prefix: "media-v/" })).objects).toEqual([]);
    expect(await versionRows(m.id)).toHaveLength(1);
    // Another image is fine.
    const gif = await json(await replace(m.id, "dot.gif", fixtures.gif, { type: "image/gif" }));
    expect(gif).toMatchObject({ version: 2, mimeType: "image/gif", width: 1, height: 1 });
  });

  it("a PDF replaced by a DOCX returns a warning naming the new type", async () => {
    const m = await upload("terms.pdf", "pdf");
    const r = await json(await replace(m.id, "terms.docx", "docx", { type: DOCX }));
    expect(r).toMatchObject({ version: 2, mimeType: DOCX });
    expect(r.warning).toContain(DOCX);
  });

  it("a contributor cannot replace or restore", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    await replace(m.id, "a.txt", "two");
    const hanako = await userKey("contributor", "hanako");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const res of [
      await replace(m.id, "a.txt", "three", { key: hanako }),
      await postJson(`/api/media/${m.id}/replace`, { url: "https://example.com/x.txt" }, hanako),
      await call("POST", `/api/media/${m.id}/versions/1/restore`, { key: hanako }),
    ]) {
      expect(res.status).toBe(403);
      expect((await json(res)).error.code).toBe("forbidden");
    }
    expect(fetchSpy).not.toHaveBeenCalled(); // the role is checked before the URL is fetched
    expect(await versionRows(m.id)).toHaveLength(2);
    expect((await call("GET", `/api/media/${m.id}/versions`, { key: hanako })).status).toBe(200);
  });

  it("a contributor's replace is refused before the body is read: a raw or base64 file is never taken in", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    const hanako = await userKey("contributor", "hanako");
    for (const type of ["application/octet-stream", "application/json"]) {
      let pulled = false;
      const body = new ReadableStream<Uint8Array>({ pull(c) { pulled = true; c.enqueue(new Uint8Array(1024)); c.close(); } }, { highWaterMark: 0 });
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`https://cms.test/api/media/${m.id}/replace`, {
        method: "POST", headers: { Authorization: `Bearer ${hanako}`, "Content-Type": type }, body,
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, type).toBe(403);
      expect(pulled, type).toBe(false);
    }
    expect(await versionRows(m.id)).toHaveLength(1);
    expect((await env.MEDIA.list()).objects).toHaveLength(1);
  });

  it("an editor can", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    const ed = await userKey("editor", "ed");
    expect((await replace(m.id, "a.txt", "two", { key: ed })).status).toBe(200);
    const restored = await call("POST", `/api/media/${m.id}/versions/1/restore`, { key: ed });
    expect(restored.status).toBe(200);
    expect(await json(restored)).toMatchObject({ version: 3 });
  });

  it("replace of a missing or trashed item is not_found and stores nothing", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    expect((await postJson("/api/media/delete", { ids: [m.id] })).status).toBe(200);
    for (const id of [m.id, "m_000000000000"]) {
      const res = await replace(id, "a.txt", "two");
      expect(res.status).toBe(404);
    }
    expect((await env.MEDIA.list({ prefix: "media-v/" })).objects).toEqual([]);
  });

  it("replace does not change entries or fire the webhook", async () => {
    const m = await upload("menu.pdf", "one");
    await createCollection(admin(), { name: "shop", fields: [{ name: "menu", type: "file" }] });
    const e = await createEntry(admin(), "shop", { data: { menu: m.id }, status: "published" });
    const before = await env.DB.prepare("SELECT data, updated_at FROM entries WHERE id = ?").bind(e.id).first();
    const fp = await publicFingerprint(admin());
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await replace(m.id, "menu.pdf", "two");
    expect(await env.DB.prepare("SELECT data, updated_at FROM entries WHERE id = ?").bind(e.id).first()).toEqual(before);
    expect(await publicFingerprint(admin())).toBe(fp); // the cron webhook sees no change
    expect(fetchSpy).not.toHaveBeenCalled();
    // The entry still holds the id; its rendered url follows the new version.
    const read = await json(await call("GET", `/api/shop/${e.id}`));
    expect(read.data.menu).toMatchObject({ id: m.id, url: `https://cms.test/media/${m.id}/menu.pdf?v=2` });
  });

  it("concurrent replaces get distinct versions and keys", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    const [a, b] = await Promise.all([
      replaceMedia(admin(), m.id, bytesOf("two")),
      replaceMedia(admin(), m.id, bytesOf("three")),
    ]);
    expect([a.media.version, b.media.version].sort()).toEqual([2, 3]);
    const rows = await versionRows(m.id);
    expect(rows.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(new Set(rows.map((r) => r.r2_key)).size).toBe(3);
    for (const r of rows) expect(await env.MEDIA.head(r.r2_key)).not.toBeNull();
    expect((await env.MEDIA.list({ prefix: `media-v/${m.id}/` })).objects).toHaveLength(2); // nothing orphaned
  });

  it("If-Range with the replaced version's ETag answers the full new version", async () => {
    const m = await upload("clip.mp4", "0123456789", "video/mp4");
    await replace(m.id, "clip.mp4", "abcdefghij", { type: "video/mp4" });
    const old = await SELF.fetch(m.stableUrl, { headers: { Range: "bytes=0-3", "If-Range": `"${m.id}-v1"` } });
    expect(old.status).toBe(200);
    expect(old.headers.get("content-range")).toBeNull();
    expect(await decode(old)).toBe("abcdefghij");
    const current = await SELF.fetch(m.stableUrl, { headers: { Range: "bytes=0-3", "If-Range": `"${m.id}-v2"` } });
    expect(current.status).toBe(206);
    expect(current.headers.get("content-range")).toBe("bytes 0-3/10");
    expect(await decode(current)).toBe("abcd");
  });
});

describe("versions and restore", () => {
  it("restore makes a new version with the old bytes", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    await replace(m.id, "b.txt", "two");
    const res = await call("POST", `/api/media/${m.id}/versions/1/restore`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id: m.id, version: 3, filename: "a.txt", size: 3 });
    expect(await text(m.stableUrl)).toBe("one");
    const rows = await versionRows(m.id);
    expect(rows.find((r) => r.version === 3)!.r2_key).toBe(`media/${m.id}`); // shares version 1's object, no copy

    const list = await json(await call("GET", `/api/media/${m.id}/versions`));
    expect(list.items.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    expect(list.items[0]).toMatchObject({
      version: 3, filename: "a.txt", mimeType: "text/plain", size: 3, current: true, createdBy: "owner",
      url: `https://cms.test/media/${m.id}/a.txt?v=3`,
    });
    expect(list.items[1]).toMatchObject({ version: 2, filename: "b.txt", current: false });
    // A restore can itself be undone.
    expect(await json(await call("POST", `/api/media/${m.id}/versions/2/restore`))).toMatchObject({ version: 4, filename: "b.txt" });
    expect(await text(m.stableUrl)).toBe("two");
  });

  it("md5 is stored for a replace, and a restore copies the md5 of the version it restores", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    await replace(m.id, "b.txt", "two");
    expect((await call("POST", `/api/media/${m.id}/versions/1/restore`)).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT version, md5 FROM media_versions WHERE media_id = ? ORDER BY version").bind(m.id).all()).results;
    expect(rows).toEqual([
      { version: 1, md5: await md5("one") }, { version: 2, md5: await md5("two") }, { version: 3, md5: await md5("one") },
    ]);
    // The restored version is current, so its bytes find the item; a replace itself is never deduplicated.
    expect(await json(await call("POST", "/api/media?filename=x.txt", { body: raw("one") }))).toMatchObject({ id: m.id, version: 3, existing: true });
    const again = await replace(m.id, "c.txt", "one");
    expect(await json(again)).toMatchObject({ id: m.id, version: 4 });
  });

  it("restoring a version that is not kept is not_found", async () => {
    const m = await upload("a.txt", "one", "text/plain");
    for (const n of ["2", "0", "x"]) {
      const res = await call("POST", `/api/media/${m.id}/versions/${n}/restore`);
      expect([400, 404]).toContain(res.status);
    }
    expect((await call("POST", `/api/media/${m.id}/versions/2/restore`)).status).toBe(404);
    expect(await versionRows(m.id)).toHaveLength(1);
  });

  it("an image is not restored to a version that is not an image", async () => {
    const m = await upload("a.pdf", "pdf");
    const r = await json(await replace(m.id, "dot.png", fixtures.png, { type: "image/png" }));
    expect(r.warning).toContain("image/png");
    const res = await call("POST", `/api/media/${m.id}/versions/1/restore`);
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).toContain("application/pdf");
    expect(await versionRows(m.id)).toHaveLength(2);
  });

  it("retention keeps the newest 10 versions and deletes older objects", async () => {
    expect(MEDIA_VERSIONS_KEPT).toBe(10);
    const m = await upload("a.txt", "v1", "text/plain");
    for (let i = 2; i <= 12; i++) await replaceMedia(admin(), m.id, bytesOf(`v${i}`));
    const rows = await versionRows(m.id);
    expect(rows.map((r) => r.version)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // The two oldest objects are gone: version 1 (media/<id>) and version 2.
    expect(await env.MEDIA.head(`media/${m.id}`)).toBeNull();
    expect((await env.MEDIA.list({ prefix: `media-v/${m.id}/` })).objects).toHaveLength(10);
    for (const r of rows) expect(await env.MEDIA.head(r.r2_key)).not.toBeNull();
    // A version that is gone serves the latest.
    expect(await text(m.url)).toBe("v12");
  });

  it("retention keeps an object another version still points at", async () => {
    const m = await upload("a.txt", "v1", "text/plain");
    await restoreVersion(admin(), m.id, 1); // version 2 points at media/<id> too
    for (let i = 3; i <= 11; i++) await replaceMedia(admin(), m.id, bytesOf(`v${i}`));
    expect((await versionRows(m.id)).map((r) => r.version)[0]).toBe(2); // version 1's row is pushed out ...
    expect(await env.MEDIA.head(`media/${m.id}`)).not.toBeNull(); // ... but version 2 still uses its object
    expect(await text(`${m.stableUrl}?v=2`)).toBe("v1");
    await replaceMedia(admin(), m.id, bytesOf("v12"));
    expect(await env.MEDIA.head(`media/${m.id}`)).toBeNull(); // now no row uses it
  });

  it("an item written before versions existed gets its version 1 on first use", async () => {
    // Upgrade window: an older Worker wrote the media row and object, but no media_versions row.
    const legacy = async (id: string) => {
      await env.MEDIA.put(`media/${id}`, "old");
      await env.DB.prepare(
        "INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, 'a.txt', 'text/plain', 3, NULL, NULL, '', ?, NULL)",
      ).bind(id, NOW).run();
    };
    const [a, b, c] = ["m_0123456789aa", "m_0123456789bb", "m_0123456789cc"];
    for (const id of [a, b, c]) await legacy(id);

    const r = await replaceMedia(admin(), a, bytesOf("new"));
    expect(r.media.version).toBe(2);
    expect(await versionRows(a)).toEqual([{ version: 1, r2_key: `media/${a}` }, { version: 2, r2_key: expect.stringMatching(`^media-v/${a}/`) }]);
    expect(await text(`https://cms.test/media/${a}/a.txt?v=1`)).toBe("old");
    expect(await text(`https://cms.test/media/${a}/a.txt`)).toBe("new");

    expect((await listVersions(admin(), b)).map((v) => [v.version, v.current])).toEqual([[1, true]]);
    expect((await restoreVersion(admin(), c, 1)).version).toBe(2);
    expect(await versionRows(c)).toEqual([{ version: 1, r2_key: `media/${c}` }, { version: 2, r2_key: `media/${c}` }]);
  });
});
