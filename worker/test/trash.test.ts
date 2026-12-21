import { SELF, env } from "cloudflare:test";
import { describe, expect, it, beforeEach } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, getEntryRecord, listEntryRecords, publishEntry, updateEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { replaceMedia } from "../src/core/media-upload";
import { restoreVersion } from "../src/core/media-versions";
import { mediaUrl } from "../src/core/present";
import { trashMediaMany, MAX_MEDIA_DELETE, mentionsAnyMedia } from "../src/core/media-delete";
import { emptyTrash, listTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { holdEntryUpdate } from "./fixtures/held-db";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");
const hanako = () => userCtx("contributor", "u_hanako", "hanako");
const taro = () => userCtx("editor", "u_taro", "taro");
const mika = () => userCtx("manager", "u_mika", "mika");
const row = (table: string, id: string) => env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
const revisionCount = async (entryId: string) => (await env.DB
  .prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE entry_id = ?").bind(entryId).first<{ n: number }>())!.n;
/** An entry with one revision. */
const withRevision = async (collection: string, field = "title") => {
  const e = await createEntry(admin(), collection, { data: { [field]: "v1" } });
  await updateEntry(admin(), collection, e.id, { data: { [field]: "v2" } });
  return e;
};

/** A D1 binding that records the SQL text and the binds of every statement prepared on it. */
const recordingDb = (db: D1Database) => {
  const seen: { sql: string; binds: unknown[] }[] = [];
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement, at: { sql: string; binds: unknown[] }): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(t, p) {
        if (p === "bind") return (...binds: unknown[]) => { at.binds = binds; return wrap(t.bind(...binds), at); };
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    real.set(proxy, stmt);
    return proxy;
  };
  const recorded = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          const at = { sql, binds: [] as unknown[] };
          seen.push(at);
          return wrap(t.prepare(sql), at);
        };
      }
      if (p === "batch") return (stmts: D1PreparedStatement[]) => t.batch(stmts.map((s) => real.get(s) ?? s));
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db: recorded, seen };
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
    expect((await listEntryRecords(pub(), "news", {})).items).toHaveLength(0);
    await expect(getEntryRecord(admin(), "news", e.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "entry", id: e.id, title: "a", collection: "news" })]);
  });
  it("can also be deleted by slug; an already deleted entry gives not_found", async () => {
    await createEntry(admin(), "news", { data: { title: "a" }, slug: "a" });
    await trashEntry(admin(), "news", "a");
    await expect(trashEntry(admin(), "news", "a")).rejects.toMatchObject({ code: "not_found" });
  });
  it("title is the `title` field, else the slug, else the id", async () => {
    await createCollection(admin(), { name: "memo", fields: [{ name: "body", type: "markdown" }, { name: "title", type: "text" }] });
    const a = await createEntry(admin(), "memo", { data: { body: "x", title: "見出し" }, slug: "s1" });
    const b = await createEntry(admin(), "memo", { data: { body: "x" }, slug: "s2" });
    const c = await createEntry(admin(), "memo", { data: {} });
    for (const e of [a, b, c]) await trashEntry(admin(), "memo", e.id);
    const titles = Object.fromEntries((await listTrash(admin())).map(t => [t.id, t.title]));
    expect(titles).toEqual({ [a.id]: "見出し", [b.id]: "s2", [c.id]: c.id });
  });
  it("a text field before `title` is not the title; without `title` the slug, then the id", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "sku", type: "text" }, { name: "title", type: "text" }] });
    await createCollection(admin(), { name: "notes", fields: [{ name: "head", type: "text" }] });
    const a = await createEntry(admin(), "products", { data: { sku: "A-1", title: "Blue shirt" }, slug: "blue" });
    const b = await createEntry(admin(), "notes", { data: { head: "Heading" }, slug: "n1" });
    const c = await createEntry(admin(), "notes", { data: { head: "Other" } });
    for (const [col, e] of [["products", a], ["notes", b], ["notes", c]] as const) await trashEntry(admin(), col, e.id);
    const titles = Object.fromEntries((await listTrash(admin())).map(t => [t.id, t.title]));
    expect(titles).toEqual({ [a.id]: "Blue shirt", [b.id]: "n1", [c.id]: c.id });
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
    await expect(createEntry(admin(), "news", { data: { title: "b" }, slug: "a" })).rejects.toMatchObject({
      code: "conflict",
      hint: "That slug is held by an entry in the trash. Use a different slug, or restore that entry (trash restore <id>, or restore_from_trash over MCP) and change its slug. " +
        "Emptying the trash also frees it, but only a manager or admin can, and it deletes everything in the trash.",
    });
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
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringContaining("Restore collection news first (an admin restores collections).") });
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
  it("emptying the trash removes a trashed collection and all its child entries (including those in the trash)", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" } });
    const b = await createEntry(admin(), "news", { data: { title: "b" } });
    await trashEntry(admin(), "news", b.id);
    await trashCollection(admin(), "news");
    const c = (await listTrash(admin())).find(t => t.type === "collection")!;
    await emptyTrash(admin());
    expect(await row("collections", c.id)).toBeNull();
    expect(await row("entries", a.id)).toBeNull();
    expect(await row("entries", b.id)).toBeNull();
  });
});

describe("Media", () => {
  it("a trashed image is not served, and is served again after restore", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(200);
    await trashMediaMany(admin(), [m.id]);
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(404);
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "media", id: m.id, title: "a.png" })]);
    await restoreFromTrash(admin(), m.id);
    expect((await SELF.fetch(mediaUrl("https://cms.test", m))).status).toBe(200);
  });
  it("a manager or editor restores media; a contributor not media it did not upload; a collection stays for an admin", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await trashMediaMany(admin(), [m.id]);
    await expect(restoreFromTrash(hanako(), m.id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await restoreFromTrash(mika(), m.id)).toMatchObject({ type: "media", id: m.id });
    await trashCollection(admin(), "news");
    const c = (await listTrash(admin())).find(t => t.type === "collection")!;
    await expect(restoreFromTrash(mika(), c.id)).rejects.toMatchObject({ code: "forbidden", message: "This operation requires the admin role" });
  });
});

describe("trashMediaMany", () => {
  const upload = async (filename = "a.png") => (await uploadMedia(admin(), { bytes: fixtures.png, filename })).id;
  const deletedAt = async (id: string) => (await row("media", id))!.deleted_at;
  beforeEach(async () => {
    await createCollection(admin(), {
      name: "products",
      fields: [
        { name: "title", type: "text" }, { name: "photo", type: "image" }, { name: "body", type: "markdown" },
        { name: "gallery", type: "list", fields: [{ name: "img", type: "image" }] },
      ],
    });
  });

  it("in use moves nothing and says where", async () => {
    const [a, b, c, d] = [await upload(), await upload(), await upload(), await upload()];
    await createEntry(admin(), "products", { data: { title: "Blue shirt", photo: a }, slug: "blue-shirt" });
    const noSlug = await createEntry(admin(), "products", { data: { body: `![](/media/${b}/x.png)` } });
    await createEntry(admin(), "products", { data: { gallery: [{ img: c }] }, slug: "gallery" });

    const err = await trashMediaMany(admin(), [a, b, c, d]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "conflict",
      message: "3 of 4 media are used by entries, so nothing was moved to the trash",
      issues: [
        { path: "ids[0]", message: "used by products/blue-shirt", received: a },
        { path: "ids[1]", message: `used by products/${noSlug.id}`, received: b },
        { path: "ids[2]", message: "used by products/gallery", received: c },
      ],
      hint: expect.stringMatching(/Remove them from these entries.*force: true.*--force/),
    });
    for (const id of [a, b, c, d]) expect(await deletedAt(id)).toBeNull();
  });

  it("in use lists at most 5 entries for each media", async () => {
    const a = await upload();
    for (let i = 1; i <= 6; i++) await createEntry(admin(), "products", { data: { photo: a }, slug: `p${i}` });
    const err = await trashMediaMany(admin(), [a]).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "conflict", message: "1 of 1 media is used by entries, so nothing was moved to the trash" });
    expect((err as { issues: { message: string }[] }).issues.map((i) => i.message))
      .toEqual(["p1", "p2", "p3", "p4", "p5"].map((s) => `used by products/${s}`));
  });

  it("force moves all", async () => {
    const [a, b] = [await upload(), await upload()];
    await createEntry(admin(), "products", { data: { photo: a } });
    expect(await trashMediaMany(admin(), [a, b], { force: true })).toEqual({ trashed: [a, b] });
    for (const id of [a, b]) expect(await deletedAt(id)).not.toBeNull();
  });

  it("revisions and trashed entries do not count", async () => {
    const [inRevision, inTrashedEntry, inTrashedCollection] = [await upload(), await upload(), await upload()];
    const e = await createEntry(admin(), "products", { data: { photo: inRevision } });
    await updateEntry(admin(), "products", e.id, { data: { photo: null } });
    const t = await createEntry(admin(), "products", { data: { photo: inTrashedEntry } });
    await trashEntry(admin(), "products", t.id);
    await createCollection(admin(), { name: "extra", fields: [{ name: "photo", type: "image" }] });
    await createEntry(admin(), "extra", { data: { photo: inTrashedCollection } });
    await trashCollection(admin(), "extra");

    const ids = [inRevision, inTrashedEntry, inTrashedCollection];
    expect(await trashMediaMany(admin(), ids)).toEqual({ trashed: ids });
    for (const id of ids) expect(await deletedAt(id)).not.toBeNull();
  });

  it("unknown or trashed ids: not_found listing them, nothing moves", async () => {
    const [live, trashed] = [await upload(), await upload()];
    await trashMediaMany(admin(), [trashed]);
    await expect(trashMediaMany(admin(), [live, "m_x", trashed])).rejects.toMatchObject({
      code: "not_found", message: `Media not found (or already in the trash): m_x, ${trashed}`,
    });
    expect(await deletedAt(live)).toBeNull();
  });

  it("an editor or manager can use it on anyone's media; a contributor not on media it did not upload", async () => {
    const [a, b, c] = [await upload(), await upload(), await upload()];
    expect(await trashMediaMany(taro(), [a])).toEqual({ trashed: [a] });
    expect(await trashMediaMany(mika(), [b])).toEqual({ trashed: [b] });
    await expect(trashMediaMany(hanako(), [c])).rejects.toMatchObject({ code: "forbidden" });
  });

  it("ids empty, not an array, or 101 ids is validation_failed at ids, naming the limit and prune; duplicates count once", async () => {
    expect(MAX_MEDIA_DELETE).toBe(100);
    for (const ids of [[], "m_000000000001", undefined, Array.from({ length: 101 }, (_, i) => `m_${String(i).padStart(12, "0")}`)]) {
      const err = await trashMediaMany(admin(), ids).catch((e: unknown) => e);
      expect(err, JSON.stringify(ids)?.slice(0, 40)).toMatchObject({
        code: "validation_failed", issues: [{ path: "ids" }], hint: expect.stringMatching(/\b100\b.*media prune/),
      });
    }
    await expect(trashMediaMany(admin(), ["m_000000000001", 2])).rejects.toMatchObject({
      code: "validation_failed", issues: [{ path: "ids[1]" }],
    });
    const a = await upload();
    expect(await trashMediaMany(admin(), [a, a])).toEqual({ trashed: [a] });
  });

  it("100 ids: one in use refuses all and names it; with force all 100 move", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push(await upload());
    await createEntry(admin(), "products", { data: { body: `![](/media/${ids[99]}/a.png)` }, slug: "last" });
    await expect(trashMediaMany(admin(), ids)).rejects.toMatchObject({
      code: "conflict", issues: [{ path: "ids[99]", message: "used by products/last", received: ids[99] }],
    });
    for (const id of ids) expect(await deletedAt(id)).toBeNull();
    expect(await trashMediaMany(admin(), ids, { force: true })).toEqual({ trashed: ids });
  });

  it("an id that is not a media id is not_found, and no SQL is built or bound from it", async () => {
    const live = await upload();
    const bad = ["m_x') > 0 OR 1=1 --", "M_ABCDEFGHIJKL", "m_abc"];
    for (const ids of [[live, ...bad], bad]) {
      const rec = recordingDb(env.DB);
      const ctx = createCtx({ ...env, DB: rec.db }, "https://cms.test", "admin");
      await expect(trashMediaMany(ctx, ids)).rejects.toMatchObject({
        code: "not_found", message: `Media not found (or already in the trash): ${bad.join(", ")}`,
      });
      const sent = JSON.stringify(rec.seen);
      for (const id of bad) expect(sent).not.toContain(JSON.stringify(id).slice(1, -1));
    }
    expect(await deletedAt(live)).toBeNull();
    expect(() => mentionsAnyMedia(["m_x') > 0 OR 1=1 --"])).toThrow();
  });

  // D1 bills every row a json_each visits: json_each joined with entries read entries x (ids + 2) rows, 3.6 M for
  // 1,000 ids on 3,600 entries. One instr per id in the WHERE reads each entry once.
  it("the in-use checks scan entries with one instr per id and no json_each", async () => {
    const [a, b, c] = [await upload(), await upload(), await upload()];
    await createEntry(admin(), "products", { data: { photo: a }, slug: "uses-a" });
    expect(mentionsAnyMedia([a, b])).toBe(`(instr(e.data, '${a}') > 0 OR instr(e.data, '${b}') > 0)`);

    const rec = recordingDb(env.DB);
    const ctx = createCtx({ ...env, DB: rec.db }, "https://cms.test", "admin");
    await expect(trashMediaMany(ctx, [a, b, c, b])).rejects.toMatchObject({ code: "conflict" }); // the UPDATE, then the uses
    expect(await trashMediaMany(ctx, [b, c])).toEqual({ trashed: [b, c] });
    // The entries part of each statement (from FROM entries to the end) has no json_each; json_each over the ids
    // for the media table (rows = ids) is fine.
    const onEntries = rec.seen.map((s) => s.sql).filter((sql) => /\bentries\b/.test(sql));
    expect(onEntries).toHaveLength(3);
    for (const sql of onEntries) {
      expect(sql.slice(sql.indexOf("FROM entries"))).not.toMatch(/json_each/);
      expect(sql.match(/instr\(/g), sql).toHaveLength(sql.includes(`'${a}'`) ? 3 : 2);
    }
    // 100 ids: one instr each, in a form SQLite takes (a flat OR chain of 100 is deeper than workerd's limit of 100).
    const hundred = Array.from({ length: 100 }, (_, i) => `m_${String(i).padStart(12, "0")}`);
    expect(mentionsAnyMedia(hundred).match(/instr\(/g)).toHaveLength(100);
    await env.DB.prepare(`SELECT 1 FROM entries e WHERE ${mentionsAnyMedia(hundred)}`).all();
  });
});

describe("empty trash", () => {
  it("emptying the trash needs no confirmation, and also removes the files from R2", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await trashMediaMany(admin(), [m.id]);
    expect(await emptyTrash(admin())).toEqual({ deleted: 1 });
    expect(await env.MEDIA.get(`media/${m.id}`)).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(m.id).first<{ n: number }>())!.n).toBe(0);
  });
  it("a manager empties the trash; an editor cannot", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await trashEntry(admin(), "news", e.id);
    await expect(emptyTrash(taro())).rejects.toMatchObject({
      code: "forbidden", message: "This operation requires the manager or admin role", hint: "Ask a manager or admin to do this.",
    });
    expect(await listTrash(admin())).toHaveLength(1);
    expect(await emptyTrash(mika())).toEqual({ deleted: 1 });
    expect(await listTrash(admin())).toEqual([]);
  });
  it("emptying the trash deletes every version object and row", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await replaceMedia(admin(), m.id, { bytes: fixtures.gif, filename: "b.gif" });
    await replaceMedia(admin(), m.id, { bytes: fixtures.webp, filename: "c.webp" });
    await restoreVersion(admin(), m.id, 1); // shares media/<id> with version 1
    const keep = await uploadMedia(admin(), { bytes: fixtures.png, filename: "keep.png" });
    await replaceMedia(admin(), keep.id, { bytes: fixtures.gif, filename: "keep.gif" });
    // An item without a version row, only media/<id>: emptying deletes that object too.
    const legacy = "m_0123456789ab";
    await env.MEDIA.put(`media/${legacy}`, "x");
    await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, 'x.txt', 'text/plain', 1, NULL, NULL, '', ?, NULL)")
      .bind(legacy, new Date().toISOString()).run();
    await trashMediaMany(admin(), [m.id]);
    await trashMediaMany(admin(), [legacy]);

    expect(await emptyTrash(admin())).toEqual({ deleted: 2 });
    for (const id of [m.id, legacy]) {
      expect((await env.MEDIA.list({ prefix: `media/${id}` })).objects).toEqual([]);
      expect((await env.MEDIA.list({ prefix: `media-v/${id}/` })).objects).toEqual([]);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(id).first<{ n: number }>())!.n).toBe(0);
    }
    // A live item keeps all its versions.
    expect(await env.MEDIA.head(`media/${keep.id}`)).not.toBeNull();
    expect((await env.MEDIA.list({ prefix: `media-v/${keep.id}/` })).objects).toHaveLength(1);
  });
  it("emptying keeps active items, and removes collections and their children", async () => {
    const liveMedia = await uploadMedia(admin(), { bytes: fixtures.png, filename: "live.png" });
    const trashedMedia = await uploadMedia(admin(), { bytes: fixtures.gif, filename: "t.gif" });
    await trashMediaMany(admin(), [trashedMedia.id]);
    const live = await createEntry(admin(), "news", { data: { title: "live" } });
    await createCollection(admin(), { name: "old", fields: [{ name: "t", type: "text" }] });
    const child = await createEntry(admin(), "old", { data: { t: "x" } });
    await trashCollection(admin(), "old");
    const single = await createEntry(admin(), "news", { data: { title: "bye" } });
    await trashEntry(admin(), "news", single.id);

    expect(await emptyTrash(admin())).toEqual({ deleted: 3 });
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
  it("trashing keeps an entry's revisions; emptying the trash removes them", async () => {
    const e = await withRevision("news");
    const other = await withRevision("news");
    await trashEntry(admin(), "news", e.id);
    expect(await revisionCount(e.id)).toBe(1);
    await restoreFromTrash(admin(), e.id);
    await trashEntry(admin(), "news", e.id);
    await emptyTrash(admin());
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
    await emptyTrash(admin());
    expect(await revisionCount(trashed.id)).toBe(0);
    expect(await revisionCount(child.id)).toBe(0);
    expect(await revisionCount(live.id)).toBe(1);
  });
  it("emptying the trash removes the revisions of a trashed collection's entries", async () => {
    const a = await withRevision("news");
    const b = await withRevision("news");
    await trashEntry(admin(), "news", b.id);
    await createCollection(admin(), { name: "keep", fields: [{ name: "t", type: "text" }] });
    const kept = await withRevision("keep", "t");
    await trashCollection(admin(), "news");
    await emptyTrash(admin());
    expect(await revisionCount(a.id)).toBe(0);
    expect(await revisionCount(b.id)).toBe(0);
    expect(await revisionCount(kept.id)).toBe(1);
  });
});

describe("list and roles", () => {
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
    await expect(trashMediaMany(reader(), ["m_x"])).rejects.toMatchObject({ code: "forbidden" });
    await expect(trashCollection(reader(), "news")).rejects.toMatchObject({ code: "forbidden" });
    await expect(listTrash(reader())).rejects.toMatchObject({ code: "forbidden" });
    await expect(restoreFromTrash(reader(), e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(emptyTrash(pub())).rejects.toMatchObject({ code: "unauthorized" });
  });
  it("an id with an unknown prefix gives bad_request; an id not in the trash gives not_found", async () => {
    await expect(restoreFromTrash(admin(), "zzz")).rejects.toMatchObject({ code: "bad_request" });
    await expect(restoreFromTrash(admin(), "e_000000000000")).rejects.toMatchObject({ code: "not_found" });
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(restoreFromTrash(admin(), e.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("contributors and editors", () => {
  // A published entry created by hanako (a contributor cannot publish, so the owner is set directly).
  const hanakosPublished = async () => {
    const e = await createEntry(admin(), "news", { data: { title: "p" }, status: "published" });
    await env.DB.prepare("UPDATE entries SET created_by = 'u_hanako' WHERE id = ?").bind(e.id).run();
    return e;
  };

  it("contributors and editors list the trash; a contributor's holds no draft of another", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await trashEntry(admin(), "news", e.id);
    for (const ctx of [hanako(), taro()]) expect((await listTrash(ctx)).map(i => i.id)).toEqual([e.id]);
    const d = await createEntry(admin(), "news", { data: { title: "d" } });
    await trashEntry(admin(), "news", d.id);
    expect((await listTrash(hanako())).map(i => i.id)).toEqual([e.id]);
    expect((await listTrash(taro())).map(i => i.id).sort()).toEqual([e.id, d.id].sort());
  });

  it("a contributor trashes and restores its own draft", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await trashEntry(hanako(), "news", e.id);
    expect(await row("entries", e.id)).toMatchObject({ deleted_at: expect.any(String) });
    expect(await restoreFromTrash(hanako(), e.id)).toMatchObject({ type: "entry", id: e.id });
    expect((await getEntryRecord(admin(), "news", e.id)).status).toBe("draft");
  });

  it("a contributor restoring another's draft, live or trashed, gets exactly an unknown id's answer", async () => {
    const thrown = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string; hint?: string }) => ({ code: e.code, message: e.message, hint: e.hint }));
    const unknown = (id: string) => thrown(restoreFromTrash(hanako(), id));
    const live = await createEntry(admin(), "news", { data: { title: "live draft" } });
    const gone = await createEntry(admin(), "news", { data: { title: "trashed draft" } });
    await trashEntry(admin(), "news", gone.id);
    for (const id of [live.id, gone.id]) {
      const answer = await thrown(restoreFromTrash(hanako(), id));
      const asUnknown = await unknown("e_zzzzzzzzzzzz");
      expect(answer).toEqual({ ...asUnknown, message: `"${id}" not found in the trash` });
      expect(answer!.message).not.toContain("news");
    }
  });

  it("a contributor cannot trash its own published entry, nor restore it after an admin trashed it", async () => {
    const e = await hanakosPublished();
    await expect(trashEntry(hanako(), "news", e.id))
      .rejects.toMatchObject({ code: "forbidden", hint: "A contributor cannot change what is published. Ask an editor, manager or admin to do this." });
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

  it("an editor restores media but no collection, and cannot empty the trash", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    await trashEntry(admin(), "news", e.id);
    await trashMediaMany(admin(), [m.id]);
    await trashCollection(admin(), "news");
    await expect(restoreFromTrash(taro(), c!.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(emptyTrash(taro())).rejects.toMatchObject({ code: "forbidden" });
    expect((await listTrash(admin())).map(i => i.id).sort()).toEqual([e.id, m.id, c!.id].sort());
    expect(await restoreFromTrash(taro(), m.id)).toMatchObject({ type: "media", id: m.id });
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

describe("unique indexes", () => {
  const indexNames = async () => (await env.DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries\\_unique\\_%' ESCAPE '\\'")
    .all<{ name: string }>()).results.map((r) => r.name);
  it("emptyTrash drops the index of a purged collection and keeps one a live collection needs", async () => {
    await createCollection(admin(), { name: "a", fields: [{ name: "sku", type: "text", unique: true }] });
    await createCollection(admin(), { name: "b", fields: [{ name: "code", type: "text", unique: true }] });
    expect((await indexNames()).sort()).toEqual(["entries_unique_code", "entries_unique_sku"]);
    await trashCollection(admin(), "a");
    expect((await indexNames()).sort()).toEqual(["entries_unique_code", "entries_unique_sku"]);
    await emptyTrash(admin());
    expect(await indexNames()).toEqual(["entries_unique_code"]);
  });
});
