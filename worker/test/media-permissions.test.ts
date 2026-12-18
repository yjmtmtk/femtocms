// Media permissions by reach (0.23.2): editors and above trash, restore and prune any media; a contributor only its own
// unused uploads; the uploader deletes its own media for good while nothing mentions it.
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, updateEntry } from "../src/core/entries";
import { r2Key, uploadMedia, uploadMediaBase64 } from "../src/core/media";
import { listActivity } from "../src/core/activity";
import { completeUpload, importMediaFromUrl, putPart, startUpload, streamUpload } from "../src/core/media-upload";
import { pruneMedia } from "../src/core/media-usage";
import { replaceMedia } from "../src/core/media-versions";
import { mediaUrl } from "../src/core/present";
import { deleteMedia, deleteMediaForGood, restoreFromTrash, trashCollection, trashEntry, trashMediaMany } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const owner = () => userCtx("admin", "u_owner", "owner");
const mika = () => userCtx("manager", "u_mika", "mika");
const taro = () => userCtx("editor", "u_taro", "taro");
const hanako = () => userCtx("contributor", "u_hanako", "hanako");
const jiro = () => userCtx("contributor", "u_jiro", "jiro");
const reader = () => userCtx("reader", "u_site", "site");
const past = (ctx: Ctx): Ctx => ({ ...ctx, now: () => new Date(Date.now() - 2 * 86400000) });

let n = 0;
const upload = async (ctx: Ctx = hanako()) =>
  (await uploadMedia(ctx, { bytes: fixtures.png, filename: `f${n++}.png` })).id;
const mediaRow = (id: string) =>
  env.DB.prepare("SELECT id, created_by, deleted_at FROM media WHERE id = ?").bind(id).first<{ created_by: string | null; deleted_at: string | null }>();
const deletedAt = async (id: string) => (await mediaRow(id))?.deleted_at ?? null;
const versionRows = async (id: string) =>
  (await env.DB.prepare("SELECT version FROM media_versions WHERE media_id = ?").bind(id).all()).results.length;

beforeEach(async () => {
  await createCollection(admin(), {
    name: "products", fields: [{ name: "title", type: "text" }, { name: "photo", type: "image" }],
  });
});

describe("who uploaded a media item", () => {
  it("every upload path records its uploader; dedup keeps the first uploader; no user records nothing", async () => {
    const a = (await uploadMedia(hanako(), { bytes: fixtures.gif, filename: "a.gif" })).id;
    expect(await mediaRow(a)).toMatchObject({ created_by: "u_hanako" });
    const b = (await uploadMediaBase64(taro(), { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "b.png" })).id;
    expect(await mediaRow(b)).toMatchObject({ created_by: "u_taro" });
    const same = await uploadMediaBase64(jiro(), { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "c.png" }, { dedupe: true });
    expect(same).toMatchObject({ id: b, existing: true });
    expect(await mediaRow(b)).toMatchObject({ created_by: "u_taro" });
    const s = await startUpload(jiro(), { filename: "big.bin", size: 3 });
    await putPart(jiro(), s.uploadId, 1, new Response("abc").body!, 3);
    const big = (await completeUpload(jiro(), s.uploadId)).media.id;
    expect(await mediaRow(big)).toMatchObject({ created_by: "u_jiro" });
    const nobody = await upload(admin());
    expect(await mediaRow(nobody)).toMatchObject({ created_by: null });
  });
});

describe("who uploaded a media item: URL and streamed uploads", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("a URL upload and a streamed raw upload record the uploader", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(fixtures.gif, { headers: { "content-type": "image/gif", "content-length": String(fixtures.gif.length) } }));
    const fromUrl = (await importMediaFromUrl(taro(), { url: "https://example.com/u.gif" })).media.id;
    expect(await mediaRow(fromUrl)).toMatchObject({ created_by: "u_taro" });
    const body = new Response(fixtures.png).body!;
    const streamed = (await streamUpload(hanako(), { body, size: fixtures.png.length, filename: "s.png", mimeType: "image/png" })).media.id;
    expect(await mediaRow(streamed)).toMatchObject({ created_by: "u_hanako" });
  });
});

describe("trash and restore by role", () => {
  it("an editor trashes and restores anyone's media, and may force", async () => {
    const [mine, theirs, used] = [await upload(taro()), await upload(hanako()), await upload(admin())];
    await createEntry(admin(), "products", { data: { photo: used } });
    expect(await trashMediaMany(taro(), [mine, theirs])).toEqual({ trashed: [mine, theirs] });
    expect(await trashMediaMany(taro(), [used], { force: true })).toEqual({ trashed: [used] });
    for (const id of [mine, theirs, used]) expect(await restoreFromTrash(taro(), id)).toMatchObject({ type: "media", id });
  });

  it("a contributor trashes and restores its own unused uploads", async () => {
    const [a, b] = [await upload(hanako()), await upload(hanako())];
    expect(await trashMediaMany(hanako(), [a, b])).toEqual({ trashed: [a, b] });
    expect(await restoreFromTrash(hanako(), a)).toMatchObject({ type: "media", id: a });
    expect(await deletedAt(a)).toBeNull();
  });

  it("a contributor is refused someone else's media and media with no uploader, naming them, and nothing moves", async () => {
    const [own, theirs, nobody] = [await upload(hanako()), await upload(jiro()), await upload(admin())];
    const err = await trashMediaMany(hanako(), [own, theirs, nobody]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "forbidden",
      message: `A contributor can move only media it uploaded (not ${theirs}, ${nobody}); nothing was moved`,
      hint: expect.stringContaining("ask an editor, manager or admin"),
    });
    for (const id of [own, theirs, nobody]) expect(await deletedAt(id)).toBeNull();
  });

  it("a contributor is refused its own media an entry uses, naming the entries, and force", async () => {
    const [used, free] = [await upload(hanako()), await upload(hanako())];
    await createEntry(hanako(), "products", { data: { photo: used }, slug: "draft" });
    const err = await trashMediaMany(hanako(), [free, used]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "forbidden",
      message: "1 of 2 media is used by entries, so nothing was moved to the trash",
      issues: [{ path: "ids[1]", message: "used by products/draft", received: used }],
      hint: expect.stringContaining("ask an editor, manager or admin"),
    });
    expect((err as { hint: string }).hint).not.toContain("force");
    await expect(trashMediaMany(hanako(), [free], { force: true })).rejects.toMatchObject({
      code: "forbidden", message: "A contributor cannot move media that entries use (force)",
    });
    for (const id of [used, free]) expect(await deletedAt(id)).toBeNull();
  });

  it("a contributor cannot restore an image an editor force-trashed while a page shows it", async () => {
    const img = await upload(hanako());
    await createEntry(taro(), "products", { data: { photo: img }, status: "published" });
    await trashMediaMany(taro(), [img], { force: true });
    await expect(restoreFromTrash(hanako(), img)).rejects.toMatchObject({
      code: "forbidden", message: expect.stringMatching(new RegExp(`^A contributor can restore only media no entry uses \\(${img} is used by products/e_`)),
    });
    expect(await deletedAt(img)).not.toBeNull();
    expect(await restoreFromTrash(taro(), img)).toMatchObject({ id: img });
  });

  it("a contributor cannot restore someone else's media", async () => {
    const img = await upload(jiro());
    await trashMediaMany(jiro(), [img]);
    await expect(restoreFromTrash(hanako(), img)).rejects.toMatchObject({ code: "forbidden" });
    expect(await deletedAt(img)).not.toBeNull();
  });

  it("readers are forbidden and the public unauthorized", async () => {
    const img = await upload(hanako());
    await expect(trashMediaMany(reader(), [img])).rejects.toMatchObject({ code: "forbidden" });
    await expect(trashMediaMany(pub(), [img])).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("restoring a collection stays admin only", async () => {
    await trashCollection(admin(), "products");
    const id = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'products'").first<{ id: string }>())!.id;
    for (const ctx of [taro(), mika()]) {
      await expect(restoreFromTrash(ctx, id)).rejects.toMatchObject({ code: "forbidden", message: "This operation requires the admin role" });
    }
    expect(await restoreFromTrash(admin(), id)).toMatchObject({ type: "collection" });
  });
});

describe("prune by role", () => {
  it("an editor prunes; a contributor cannot", async () => {
    await upload(past(taro()));
    expect((await pruneMedia(taro(), {})).items).toHaveLength(1);
    expect((await pruneMedia(taro(), { apply: true })).items).toHaveLength(1);
    await expect(pruneMedia(hanako(), {})).rejects.toMatchObject({
      code: "forbidden", message: "Pruning media requires the editor, manager or admin role",
    });
  });
});

describe("delete for good", () => {
  const gone = async (id: string) => {
    expect(await mediaRow(id)).toBeNull();
    expect(await versionRows(id)).toBe(0);
    expect(await env.MEDIA.head(r2Key(id))).toBeNull();
  };

  it("any staff role deletes its own unused upload: rows, every version and every object go", async () => {
    for (const ctx of [hanako(), taro(), mika(), owner()]) {
      const id = await upload(ctx);
      expect(await deleteMediaForGood(ctx, [id])).toEqual({ deleted: [id] });
      await gone(id);
    }
  });

  it("removes replaced versions' objects, and the media URL answers 404", async () => {
    const m = await uploadMedia(taro(), { bytes: fixtures.png, filename: "a.png" });
    await replaceMedia(taro(), m.id, { bytes: fixtures.jpeg, filename: "a.jpg" });
    const keys = (await env.DB.prepare("SELECT r2_key FROM media_versions WHERE media_id = ?").bind(m.id).all<{ r2_key: string }>())
      .results.map((r) => r.r2_key);
    expect(keys.length).toBe(2);
    await deleteMediaForGood(taro(), [m.id]);
    for (const k of keys) expect(await env.MEDIA.head(k)).toBeNull();
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(404);
  });

  it("works on its own media already in the trash", async () => {
    const id = await upload(hanako());
    await trashMediaMany(hanako(), [id]);
    expect(await deleteMediaForGood(hanako(), [id])).toEqual({ deleted: [id] });
    await gone(id);
  });

  it("refuses media any entry, a trashed entry, an entry of a trashed collection or a kept revision mentions; nothing goes", async () => {
    const [live, inTrashed, inTrashedCollection, inRevision, free] =
      [await upload(taro()), await upload(taro()), await upload(taro()), await upload(taro()), await upload(taro())];
    await createEntry(taro(), "products", { data: { photo: live }, slug: "live" });
    const t = await createEntry(taro(), "products", { data: { photo: inTrashed } });
    await trashEntry(taro(), "products", t.id);
    const r = await createEntry(taro(), "products", { data: { photo: inRevision } });
    await updateEntry(taro(), "products", r.id, { data: { photo: null } });
    await createCollection(admin(), { name: "extra", fields: [{ name: "photo", type: "image" }] });
    await createEntry(taro(), "extra", { data: { photo: inTrashedCollection } });
    await trashCollection(admin(), "extra");

    const ids = [free, live, inTrashed, inTrashedCollection, inRevision];
    const err = await deleteMediaForGood(taro(), ids).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "conflict",
      message: "4 of 5 media are still mentioned by an entry, a trashed entry, a revision or a field default, so nothing was deleted",
      hint: "Remove them from those entries first, and ask an admin to change a field default that names them; a trashed entry goes when a manager or admin empties the trash, and a revision when its entry is deleted for good.",
      issues: [
        { path: "ids[1]", received: live }, { path: "ids[2]", received: inTrashed },
        { path: "ids[3]", received: inTrashedCollection }, { path: "ids[4]", received: inRevision },
      ],
    });
    for (const id of ids) expect(await mediaRow(id)).not.toBeNull();
  });

  it("refuses someone else's media and media with no uploader, for an admin too; nothing goes", async () => {
    const [own, theirs, nobody] = [await upload(owner()), await upload(hanako()), await upload(admin())];
    await expect(deleteMediaForGood(owner(), [own, theirs, nobody])).rejects.toMatchObject({
      code: "forbidden",
      message: `Only the person who uploaded media can delete it for good (not yours: ${theirs}, ${nobody}); nothing was deleted`,
      hint: "To remove someone else's media, move it to the trash (delete without permanent); a manager or admin empties the trash.",
    });
    for (const id of [own, theirs, nobody]) expect(await mediaRow(id)).not.toBeNull();
  });

  it("a contributor refused someone else's media is told to ask, not to trash it", async () => {
    const theirs = await upload(taro());
    await expect(deleteMediaForGood(hanako(), [theirs])).rejects.toMatchObject({
      code: "forbidden", hint: "That media is not yours to remove: ask an editor, manager or admin to move it to the trash.",
    });
  });

  it("unknown ids are not_found; readers are forbidden", async () => {
    const id = await upload(hanako());
    await expect(deleteMediaForGood(hanako(), [id, "m_000000000000"])).rejects.toMatchObject({
      code: "not_found", message: "Media not found: m_000000000000",
    });
    await expect(deleteMediaForGood(reader(), [id])).rejects.toMatchObject({ code: "forbidden" });
    expect(await mediaRow(id)).not.toBeNull();
  });

  it("permanent with force is a validation error", async () => {
    const id = await upload(hanako());
    await expect(deleteMedia(hanako(), [id], { force: true, permanent: true })).rejects.toMatchObject({
      code: "validation_failed", issues: [{ path: "permanent" }],
    });
    expect(await deleteMedia(hanako(), [id], { permanent: true })).toEqual({ deleted: [id] });
  });

  it("logs media.delete with no file name, one row per item", async () => {
    const [a, b] = [await upload(hanako()), await upload(hanako())];
    await deleteMediaForGood(hanako(), [a, b]);
    const rows = (await env.DB.prepare("SELECT action, target_type, target_id, label, user_name FROM activity WHERE action = 'media.delete' ORDER BY target_id").all()).results;
    expect(rows).toEqual([a, b].sort().map((id) => ({ action: "media.delete", target_type: "media", target_id: id, label: null, user_name: "hanako" })));
    const page = await listActivity(owner(), { action: "media.delete" });
    expect(page.items.map((i) => i.targetId).sort()).toEqual([a, b].sort());
  });

  it("drops an unfinished replace session of the item", async () => {
    const id = await upload(taro());
    await startUpload(taro(), { filename: "new.png", mimeType: "image/png", size: 3, replace: id });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_uploads WHERE media_id = ?").bind(id).first<{ n: number }>())!.n).toBe(1);
    await deleteMediaForGood(taro(), [id]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_uploads WHERE media_id = ?").bind(id).first<{ n: number }>())!.n).toBe(0);
  });

  /** The site's bucket, with `delete` replaced. */
  const withDelete = (ctx: Ctx, del: (keys: string | string[]) => Promise<void>): Ctx => ({
    ...ctx,
    bucket: new Proxy(ctx.bucket, {
      get: (t, k) => (k === "delete" ? del : typeof Reflect.get(t, k) === "function" ? Reflect.get(t, k).bind(t) : Reflect.get(t, k)),
    }),
  });

  it("when R2 fails, the item waits in the trash with its rows and files, and deleting it again finishes the job", async () => {
    const id = await upload();
    const failing = withDelete(hanako(), async () => { throw new Error("R2 is down"); });
    await expect(deleteMediaForGood(failing, [id])).rejects.toThrow("R2 is down");
    expect(await deletedAt(id)).not.toBeNull();
    expect(await versionRows(id)).toBeGreaterThan(0);
    expect(await env.MEDIA.head(r2Key(id))).not.toBeNull();
    expect((await SELF.fetch(mediaUrl("https://cms.test", { id, filename: "x.png", version: 1 }))).status).toBe(404);
    expect(await deleteMediaForGood(hanako(), [id])).toEqual({ deleted: [id] });
    expect(await mediaRow(id)).toBeNull();
    expect(await env.MEDIA.head(r2Key(id))).toBeNull();
  });

  it("deletes the files of the rows it removes: a version written while the files go is not left behind", async () => {
    const id = await upload();
    const ctx = hanako();
    let once = false;
    const racing = withDelete(ctx, async (keys) => {
      if (!once) {
        once = true;
        await env.MEDIA.put(`media-v/${id}/late`, "late");
        await env.DB.prepare(
          "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, created_at, created_by) " +
            "VALUES (?, 99, ?, 'late.png', 'image/png', 4, '2026-12-18T00:00:00.000Z', 'u_hanako')",
        ).bind(id, `media-v/${id}/late`).run();
      }
      await ctx.bucket.delete(keys);
    });
    expect(await deleteMediaForGood(racing, [id])).toEqual({ deleted: [id] });
    expect(await env.MEDIA.head(`media-v/${id}/late`)).toBeNull();
    expect(await versionRows(id)).toBe(0);
  });

  it("media that a collection field's default names is mentioned: it is not deleted for good", async () => {
    const id = await upload();
    await createCollection(admin(), { name: "banners", fields: [{ name: "img", type: "image", default: id }] });
    await expect(deleteMediaForGood(hanako(), [id])).rejects.toMatchObject({
      code: "conflict",
      issues: [{ path: "ids[0]", message: "mentioned by collection banners (field default)", received: id }],
    });
    expect(await deletedAt(id)).toBeNull();
  });
});
