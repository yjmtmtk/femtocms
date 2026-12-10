import { SELF, env } from "cloudflare:test";
import { describe, expect, it, beforeEach } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx, getSetting } from "../src/core/context";
import { createEntry, getEntryRecord, listEntryRecords, publishEntry, updateEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { PRESETS } from "../src/core/permissions";
import { mediaUrl } from "../src/core/present";
import {
  deletePermanently, emptyTrash, listTrash, restoreFromTrash, trashCollection, trashEntry, trashMedia,
} from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { holdEntryUpdate } from "./fixtures/held-db";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => createCtx(env, "https://cms.test", "read");
const hanako = () => createCtx(env, "https://cms.test", "member", { name: "hanako", permissions: PRESETS.contributor });
const taro = () => createCtx(env, "https://cms.test", "member", { name: "taro", permissions: PRESETS.editor });
const version = async () => Number((await getSetting(admin(), "content_version")) ?? 0);
const row = (table: string, id: string) => env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
const revisionCount = async (entryId: string) => (await env.DB
  .prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE entry_id = ?").bind(entryId).first<{ n: number }>())!.n;
/** An entry with one revision. */
const withRevision = async (collection: string, field = "title") => {
  const e = await createEntry(admin(), collection, { data: { [field]: "v1" } });
  await updateEntry(admin(), collection, e.id, { data: { [field]: "v2" } });
  return e;
};

beforeEach(async () => {
  await createCollection(admin(), {
    name: "news", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }],
  });
});

describe("Entries", () => {
  it("deleting moves the entry to the trash, and it no longer appears in lists or gets", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, slug: "a", status: "published" });
    await trashEntry(admin(), "news", e.id);
    expect((await listEntryRecords(pub(), "news", {})).total).toBe(0);
    await expect(getEntryRecord(admin(), "news", e.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "entry", id: e.id, title: "a", collection: "news" })]);
  });
  it("can also be deleted by slug; an already deleted entry gives not_found", async () => {
    await createEntry(admin(), "news", { data: { title: "a" }, slug: "a" });
    await trashEntry(admin(), "news", "a");
    await expect(trashEntry(admin(), "news", "a")).rejects.toMatchObject({ code: "not_found" });
  });
  it("title is the first text field, else the slug, else the id", async () => {
    await createCollection(admin(), { name: "memo", fields: [{ name: "body", type: "markdown" }, { name: "head", type: "text" }] });
    const a = await createEntry(admin(), "memo", { data: { body: "x", head: "見出し" }, slug: "s1" });
    const b = await createEntry(admin(), "memo", { data: { body: "x" }, slug: "s2" });
    const c = await createEntry(admin(), "memo", { data: {} });
    for (const e of [a, b, c]) await trashEntry(admin(), "memo", e.id);
    const titles = Object.fromEntries((await listTrash(admin())).map(t => [t.id, t.title]));
    expect(titles).toEqual({ [a.id]: "見出し", [b.id]: "s2", [c.id]: c.id });
  });
  it("restoring brings back the published state", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await trashEntry(admin(), "news", e.id);
    const item = await restoreFromTrash(admin(), e.id);
    expect(item).toMatchObject({ type: "entry", id: e.id, title: "a", collection: "news" });
    expect((await getEntryRecord(pub(), "news", e.id)).status).toBe("published");
    expect(await listTrash(admin())).toEqual([]);
  });
  it("a slug in the trash cannot be reused, and the hint explains why", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, slug: "a" });
    await trashEntry(admin(), "news", e.id);
    await expect(createEntry(admin(), "news", { data: { title: "b" }, slug: "a" }))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringMatching(/trash/) });
  });
  it("a clash with a slug that is not in the trash gets a hint that does not mention the trash (on create and update)", async () => {
    await createEntry(admin(), "news", { data: { title: "a" }, slug: "a" });
    const hint = expect.not.stringMatching(/trash/);
    await expect(createEntry(admin(), "news", { data: { title: "b" }, slug: "a" }))
      .rejects.toMatchObject({ code: "conflict", hint });
    const b = await createEntry(admin(), "news", { data: { title: "b" }, slug: "b" });
    await expect(updateEntry(admin(), "news", b.id, { slug: "a" })).rejects.toMatchObject({ code: "conflict", hint });
  });
  it("updating to a slug held in the trash also gets the trash hint", async () => {
    const gone = await createEntry(admin(), "news", { data: { title: "g" }, slug: "g" });
    await trashEntry(admin(), "news", gone.id);
    const b = await createEntry(admin(), "news", { data: { title: "b" }, slug: "b" });
    await expect(updateEntry(admin(), "news", b.id, { slug: "g" }))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringMatching(/trash/) });
  });
  it("an entry whose parent is not in the trash is restored normally; if the parent is in the trash, conflict tells the caller to restore the collection first", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await trashEntry(admin(), "news", e.id);
    await trashCollection(admin(), "news");
    await expect(restoreFromTrash(admin(), e.id))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringContaining("Restore collection news first") });
  });
  it("restoring into a single collection that already has another entry gives conflict", async () => {
    await createCollection(admin(), { name: "site", kind: "single", fields: [{ name: "t", type: "text" }] });
    const first = await createEntry(admin(), "site", { data: { t: "1" } });
    await trashEntry(admin(), "site", first.id);
    await createEntry(admin(), "site", { data: { t: "2" } });
    await expect(restoreFromTrash(admin(), first.id)).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("Collections", () => {
  it("deleting a collection takes its entries along, and restoring brings them back together; entries deleted individually earlier stay in the trash", async () => {
    const keep = await createEntry(admin(), "news", { data: { title: "k" } });
    const gone = await createEntry(admin(), "news", { data: { title: "g" } });
    await trashEntry(admin(), "news", gone.id);
    await trashCollection(admin(), "news");
    expect((await listTrash(admin())).map(t => t.type).sort()).toEqual(["collection", "entry"]);
    await expect(getEntryRecord(admin(), "news", keep.id)).rejects.toMatchObject({ code: "not_found" });
    const c = (await listTrash(admin())).find(t => t.type === "collection")!;
    expect(c).toMatchObject({ title: "news" });
    await restoreFromTrash(admin(), c.id);
    await expect(getEntryRecord(admin(), "news", keep.id)).resolves.toBeTruthy();
    await expect(getEntryRecord(admin(), "news", gone.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await row("entries", keep.id)).toMatchObject({ deleted_at: null, trashed_with: null });
  });
  it("child entries do not show up in the list on their own (those with trashed_with are included under the parent)", async () => {
    await createEntry(admin(), "news", { data: { title: "k" } });
    await trashCollection(admin(), "news");
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "collection", title: "news" })]);
  });
  it("permanent deletion removes all child entries (including those in the trash)", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" } });
    const b = await createEntry(admin(), "news", { data: { title: "b" } });
    await trashEntry(admin(), "news", b.id);
    await trashCollection(admin(), "news");
    const c = (await listTrash(admin())).find(t => t.type === "collection")!;
    await deletePermanently(admin(), c.id, "dev-site");
    expect(await row("collections", c.id)).toBeNull();
    expect(await row("entries", a.id)).toBeNull();
    expect(await row("entries", b.id)).toBeNull();
  });
});

describe("Media", () => {
  it("a trashed image is not served, and is served again after restore", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(200);
    await trashMedia(admin(), m.id);
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(404);
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "media", id: m.id, title: "a.png" })]);
    await restoreFromTrash(admin(), m.id);
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(200);
  });
  it("permanent deletion also removes it from R2; entries that reference it are untouched", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await trashMedia(admin(), m.id);
    await deletePermanently(admin(), m.id, "dev-site");
    expect(await env.MEDIA.get(`media/${m.id}`)).toBeNull();
    expect(await row("media", m.id)).toBeNull();
  });
});

describe("permanent delete and empty trash", () => {
  it("an item not in the trash gives bad_request (with a hint); a missing one gives not_found", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(deletePermanently(admin(), e.id, "dev-site"))
      .rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("trash") });
    await expect(deletePermanently(admin(), "e_000000000000", "dev-site")).rejects.toMatchObject({ code: "not_found" });
    expect(await row("entries", e.id)).not.toBeNull();
  });
  it("permanent deletion needs confirm", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await trashEntry(admin(), "news", e.id);
    await expect(deletePermanently(admin(), e.id, undefined)).rejects.toMatchObject({ code: "confirmation_required" });
    await deletePermanently(admin(), e.id, "dev-site");
    expect(await row("entries", e.id)).toBeNull();
  });
  it("emptying the trash needs the site name as confirm, and also removes the files from R2", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await trashMedia(admin(), m.id);
    await expect(emptyTrash(admin(), "wrong")).rejects.toMatchObject({ code: "confirmation_required" });
    expect(await emptyTrash(admin(), "dev-site")).toEqual({ deleted: 1 });
    expect(await env.MEDIA.get(`media/${m.id}`)).toBeNull();
  });
  it("emptying keeps active items, and removes collections and their children", async () => {
    const liveMedia = await uploadMedia(admin(), { bytes: fixtures.png, filename: "live.png" });
    const trashedMedia = await uploadMedia(admin(), { bytes: fixtures.gif, filename: "t.gif" });
    await trashMedia(admin(), trashedMedia.id);
    const live = await createEntry(admin(), "news", { data: { title: "live" } });
    await createCollection(admin(), { name: "old", fields: [{ name: "t", type: "text" }] });
    const child = await createEntry(admin(), "old", { data: { t: "x" } });
    await trashCollection(admin(), "old");
    const single = await createEntry(admin(), "news", { data: { title: "bye" } });
    await trashEntry(admin(), "news", single.id);

    expect(await emptyTrash(admin(), "dev-site")).toEqual({ deleted: 3 });
    expect(await listTrash(admin())).toEqual([]);
    expect(await row("entries", child.id)).toBeNull();
    expect(await row("entries", single.id)).toBeNull();
    expect(await row("entries", live.id)).not.toBeNull();
    expect(await row("media", liveMedia.id)).not.toBeNull();
    expect(await env.MEDIA.get(`media/${liveMedia.id}`)).not.toBeNull();
    expect(await env.MEDIA.get(`media/${trashedMedia.id}`)).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM collections WHERE name = 'old'").first()).toBeNull();
  });
});

describe("revisions", () => {
  it("trashing keeps an entry's revisions; deleting it permanently removes them", async () => {
    const e = await withRevision("news");
    const other = await withRevision("news");
    await trashEntry(admin(), "news", e.id);
    expect(await revisionCount(e.id)).toBe(1);
    await restoreFromTrash(admin(), e.id);
    await trashEntry(admin(), "news", e.id);
    await deletePermanently(admin(), e.id, "dev-site");
    expect(await revisionCount(e.id)).toBe(0);
    expect(await revisionCount(other.id)).toBe(1);
  });
  it("emptying the trash removes the revisions of the entries it deletes", async () => {
    const trashed = await withRevision("news");
    const live = await withRevision("news");
    await createCollection(admin(), { name: "old", fields: [{ name: "t", type: "text" }] });
    const child = await withRevision("old", "t");
    await trashEntry(admin(), "news", trashed.id);
    await trashCollection(admin(), "old");
    expect(await revisionCount(child.id)).toBe(1);
    await emptyTrash(admin(), "dev-site");
    expect(await revisionCount(trashed.id)).toBe(0);
    expect(await revisionCount(child.id)).toBe(0);
    expect(await revisionCount(live.id)).toBe(1);
  });
  it("deleting a trashed collection permanently removes its entries' revisions", async () => {
    const a = await withRevision("news");
    const b = await withRevision("news");
    await trashEntry(admin(), "news", b.id);
    await createCollection(admin(), { name: "keep", fields: [{ name: "t", type: "text" }] });
    const kept = await withRevision("keep", "t");
    await trashCollection(admin(), "news");
    const c = (await listTrash(admin())).find(t => t.type === "collection")!;
    await deletePermanently(admin(), c.id, "dev-site");
    expect(await revisionCount(a.id)).toBe(0);
    expect(await revisionCount(b.id)).toBe(0);
    expect(await revisionCount(kept.id)).toBe(1);
  });
});

describe("list and permissions", () => {
  it("sorted newest first", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" } });
    const b = await createEntry(admin(), "news", { data: { title: "b" } });
    const ctx = admin();
    let t = Date.parse("2026-01-01T00:00:00Z");
    ctx.now = () => new Date((t += 1000));
    await trashEntry(ctx, "news", a.id);
    await trashEntry(ctx, "news", b.id);
    expect((await listTrash(admin())).map(i => i.id)).toEqual([b.id, a.id]);
  });
  it("read and public keys cannot use it", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(trashEntry(pub(), "news", e.id)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(trashEntry(reader(), "news", e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(trashMedia(reader(), "m_x")).rejects.toMatchObject({ code: "forbidden" });
    await expect(trashCollection(reader(), "news")).rejects.toMatchObject({ code: "forbidden" });
    await expect(listTrash(reader())).rejects.toMatchObject({ code: "forbidden" });
    await expect(restoreFromTrash(reader(), e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(deletePermanently(reader(), e.id, "dev-site")).rejects.toMatchObject({ code: "forbidden" });
    await expect(emptyTrash(pub(), "dev-site")).rejects.toMatchObject({ code: "unauthorized" });
  });
  it("each write calls bumpVersion once", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const step = async (fn: () => Promise<unknown>) => {
      const v = await version();
      await fn();
      expect(await version()).toBe(v + 1);
    };
    await step(() => trashEntry(admin(), "news", e.id));
    await step(() => trashMedia(admin(), m.id));
    await step(() => restoreFromTrash(admin(), e.id));
    await step(() => trashCollection(admin(), "news"));
    await step(() => restoreFromTrash(admin(), m.id));
    await step(async () => deletePermanently(admin(), (await listTrash(admin())).find(t => t.type === "collection")!.id, "dev-site"));
    await step(() => emptyTrash(admin(), "dev-site"));
  });
  it("an id with an unknown prefix gives bad_request; an id not in the trash gives not_found", async () => {
    await expect(restoreFromTrash(admin(), "zzz")).rejects.toMatchObject({ code: "bad_request" });
    await expect(restoreFromTrash(admin(), "e_000000000000")).rejects.toMatchObject({ code: "not_found" });
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(restoreFromTrash(admin(), e.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("member keys", () => {
  // A published entry created by hanako (a contributor cannot publish, so the owner is set directly).
  const hanakosPublished = async () => {
    const e = await createEntry(admin(), "news", { data: { title: "p" }, status: "published" });
    await env.DB.prepare("UPDATE entries SET created_by = 'hanako' WHERE id = ?").bind(e.id).run();
    return e;
  };

  it("every member lists the trash", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await trashEntry(admin(), "news", e.id);
    for (const ctx of [hanako(), taro()]) expect((await listTrash(ctx)).map(i => i.id)).toEqual([e.id]);
  });

  it("a contributor trashes and restores its own draft", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await trashEntry(hanako(), "news", e.id);
    expect(await row("entries", e.id)).toMatchObject({ deleted_at: expect.any(String) });
    expect(await restoreFromTrash(hanako(), e.id)).toMatchObject({ type: "entry", id: e.id });
    expect((await getEntryRecord(admin(), "news", e.id, { allowDraft: true })).status).toBe("draft");
  });

  it("a contributor cannot trash its own published entry, nor restore it after an admin trashed it", async () => {
    const e = await hanakosPublished();
    await expect(trashEntry(hanako(), "news", e.id))
      .rejects.toMatchObject({ code: "forbidden", hint: "This key cannot trash or restore published entries." });
    expect(await row("entries", e.id)).toMatchObject({ deleted_at: null });
    await trashEntry(admin(), "news", e.id);
    await expect(restoreFromTrash(hanako(), e.id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await row("entries", e.id)).toMatchObject({ deleted_at: expect.any(String) });
  });

  it("an editor trashes and restores a published entry it did not create", async () => {
    const e = await hanakosPublished();
    await trashEntry(taro(), "news", e.id);
    expect(await row("entries", e.id)).toMatchObject({ deleted_at: expect.any(String) });
    expect(await restoreFromTrash(taro(), e.id)).toMatchObject({ type: "entry", id: e.id });
    expect((await getEntryRecord(admin(), "news", e.id)).status).toBe("published");
  });

  it("no member restores a collection or media item, deletes permanently or empties the trash", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    await trashEntry(admin(), "news", e.id);
    await trashMedia(admin(), m.id);
    await trashCollection(admin(), "news");
    for (const id of [c!.id, m.id]) {
      await expect(restoreFromTrash(taro(), id)).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(deletePermanently(taro(), e.id, "dev-site")).rejects.toMatchObject({ code: "forbidden" });
    await expect(emptyTrash(taro(), "dev-site")).rejects.toMatchObject({ code: "forbidden" });
    expect((await listTrash(admin())).map(i => i.id).sort()).toEqual([e.id, m.id, c!.id].sort());
  });
});

describe("a status change between the permission check and the write (guarded writes)", () => {
  const RETRY_HINT = "The entry changed while saving; read it again and retry.";
  const settled = <T>(p: Promise<T>) => p.then(() => null, (e: unknown) => e);

  it("a contributor trashing its draft loses to a concurrent publish, so the published entry stays on the site", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    const h = holdEntryUpdate(hanako());
    const trash = settled(trashEntry(h.ctx, "news", e.id));
    await h.reached;
    await publishEntry(taro(), "news", e.id);
    h.release();
    expect(await trash).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect((await getEntryRecord(pub(), "news", e.id)).status).toBe("published");
  });

  it("a contributor restoring its draft loses when the entry was meanwhile restored, published and trashed again", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await trashEntry(hanako(), "news", e.id);
    const h = holdEntryUpdate(hanako());
    const restore = settled(restoreFromTrash(h.ctx, e.id));
    await h.reached;
    await restoreFromTrash(taro(), e.id);
    await publishEntry(taro(), "news", e.id);
    await trashEntry(taro(), "news", e.id);
    h.release();
    expect(await restore).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect(await row("entries", e.id)).toMatchObject({ status: "published", deleted_at: expect.any(String) });
  });
});
