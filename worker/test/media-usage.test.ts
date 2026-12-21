import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, publishEntry, restoreRevision, updateEntry } from "../src/core/entries";
import { r2Key, updateMedia, uploadMedia } from "../src/core/media";
import { DATABASE_WARNING_BYTES, STORAGE_WARNING_BYTES, databaseWarning, getUsage, nextPageSize, pruneMedia } from "../src/core/media-usage";
import { PRUNE_MIN_AGE_MS } from "../src/core/media-delete";
import { startUpload } from "../src/core/media-sessions";
import { restoreVersion } from "../src/core/media-versions";
import { replaceMedia } from "../src/core/media-upload";
import { listRevisions } from "../src/core/revisions";
import { trashMediaMany } from "../src/core/media-delete";
import { listTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { PDF, privateCollection, uploadAs } from "./fixtures/private";
import { seedUser, userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");
const taro = () => userCtx("editor", "u_taro", "taro");
const hanako = () => userCtx("contributor", "u_hanako", "hanako");
/** A context whose clock is 2 days back: what it uploads is past the 1 hour rule. */
const old = (): Ctx => ({ ...admin(), now: () => new Date(Date.now() - 2 * 86400000) });
const upload = async (ctx: Ctx = old(), bytes: Uint8Array = fixtures.png) =>
  (await uploadMedia(ctx, { bytes, filename: "a.png", mimeType: "image/png" })).id;
const mediaRow = (id: string) => env.DB.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<{ deleted_at: string | null }>();

beforeEach(async () => {
  await createCollection(admin(), {
    name: "news",
    fields: [
      { name: "title", type: "text" }, { name: "photo", type: "image" }, { name: "body", type: "markdown" },
      { name: "gallery", type: "list", fields: [{ name: "img", type: "image" }] },
    ],
  });
});

describe("pruneMedia", () => {
  it("an unused old image is a candidate; images in an image field, a list item or a Markdown link are not", async () => {
    const [inField, inList, inBody, unused] = [await upload(), await upload(), await upload(), await upload()];
    await createEntry(admin(), "news", { data: { photo: inField } });
    await createEntry(admin(), "news", { data: { gallery: [{ img: inList }] } });
    await createEntry(admin(), "news", { data: { body: `![](https://elsewhere.example/media/${inBody}/a.png)` } });

    const res = await pruneMedia(admin(), {});
    expect(res).toEqual({
      applied: false, count: 1, bytes: fixtures.png.byteLength, swept: [],
      items: [{ id: unused, filename: "a.png", size: fixtures.png.byteLength, createdAt: expect.any(String) }],
    });
    expect((await mediaRow(unused))!.deleted_at).toBeNull();
  });

  it("an image uploaded in the last hour is never a candidate", async () => {
    await upload(admin());
    expect(await pruneMedia(admin(), {})).toMatchObject({ applied: false, count: 0, bytes: 0, items: [] });
    expect(PRUNE_MIN_AGE_MS).toBe(3_600_000);
  });

  it("unused media 2 hours old is listed, 30 minutes old is not", async () => {
    const at = (ms: number): Ctx => ({ ...admin(), now: () => new Date(Date.now() - ms) });
    const twoHours = await upload(at(2 * 3_600_000));
    await upload(at(30 * 60_000));
    expect((await pruneMedia(admin(), {})).items.map((i) => i.id)).toEqual([twoHours]);
  });

  it("images used only by trashed entries, or entries of a trashed collection, are kept", async () => {
    const inTrashedEntry = await upload();
    const inTrashedCollection = await upload();
    const e = await createEntry(admin(), "news", { data: { photo: inTrashedEntry } });
    await trashEntry(admin(), "news", e.id);
    await createCollection(admin(), { name: "extra", fields: [{ name: "photo", type: "image" }] });
    await createEntry(admin(), "extra", { data: { photo: inTrashedCollection } });
    await trashCollection(admin(), "extra");

    expect(await pruneMedia(admin(), {})).toMatchObject({ count: 0 });
    expect(await pruneMedia(admin(), { apply: true })).toMatchObject({ count: 0 });
  });

  it("media a kept revision uses is in use, so restoring that revision still works after apply", async () => {
    const a = await upload();
    const b = await upload();
    const e = await createEntry(admin(), "news", { data: { photo: a } });
    await updateEntry(admin(), "news", e.id, { data: { photo: b } });
    const pruned = await pruneMedia(admin(), { apply: true });
    const [rev] = await listRevisions(admin(), "news", e.id);
    expect((await restoreRevision(admin(), "news", e.id, rev!.id)).data.photo).toBe(a);
    expect(pruned).toMatchObject({ count: 0, items: [] });
    expect((await mediaRow(a))!.deleted_at).toBeNull();
    // In usage too: a revision's media is in use, not unused.
    expect((await getUsage(admin())).media).toMatchObject({ inUse: { count: 2 }, unused: { count: 0 } });
  });

  it("revisions of a trashed entry count like the entry: kept", async () => {
    const a = await upload();
    const b = await upload();
    const e = await createEntry(admin(), "news", { data: { photo: a } });
    await updateEntry(admin(), "news", e.id, { data: { photo: b } });
    await trashEntry(admin(), "news", e.id);
    expect(await pruneMedia(admin(), {})).toMatchObject({ count: 0 });
  });

  it("ids are compared whole: another id sharing the first characters, or a cut-off one, is not a use", async () => {
    const a = await upload();
    const b = await upload();
    const near = `${a.slice(0, -1)}${a.endsWith("z") ? "y" : "z"}`; // another id, one character different
    // b sits right after a 13-character token whose last character is b's "m": it must still be found.
    await createEntry(admin(), "news", { data: { body: `${near} ${a.slice(0, -1)} m_${"0".repeat(11)}${b}` } });
    expect((await pruneMedia(admin(), {})).items.map((i) => i.id)).toEqual([a]);
    expect((await getUsage(admin())).media).toMatchObject({ inUse: { count: 1 }, unused: { count: 1 } });
  });

  it("stays fast with many revisions: 1000 media and 4000 revisions in a few seconds", async () => {
    const at = new Date(Date.now() - 2 * 86400000).toISOString();
    const id = (p: string, i: number) => `${p}_${String(i).padStart(12, "0")}`;
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 1000; i++) {
      stmts.push(env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, 'a.png', 'image/png', 1, ?)").bind(id("m", i), at));
      stmts.push(env.DB.prepare("INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, created_at) VALUES (?, 1, ?, 'a.png', 'image/png', 1, ?)")
        .bind(id("m", i), `media/${id("m", i)}`, at));
    }
    for (let i = 0; i < 200; i++) {
      stmts.push(env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) VALUES (?, ?, 'draft', ?, ?, ?)")
        .bind(id("e", i), c!.id, JSON.stringify({ photo: id("m", i), body: "text ".repeat(200) }), at, at));
      for (let j = 0; j < 20; j++) {
        stmts.push(env.DB.prepare("INSERT INTO entry_revisions (id, entry_id, status, data, replaced_at) VALUES (?, ?, 'draft', ?, ?)")
          .bind(id("r", i * 20 + j), id("e", i), JSON.stringify({ photo: id("m", 200 + i), body: "text ".repeat(200) }), at));
      }
    }
    for (let k = 0; k < stmts.length; k += 500) await env.DB.batch(stmts.slice(k, k + 500));
    const started = Date.now();
    const res = await pruneMedia(admin(), {});
    const usage = await getUsage(admin());
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.count).toBe(600); // 200 in entries, 200 more only in revisions
    expect(usage.media).toMatchObject({ inUse: { count: 400 }, unused: { count: 600 } });
  }, 60_000);

  it("apply moves the candidates to the trash and they can be restored", async () => {
    const id = await upload();
    const res = await pruneMedia(admin(), { apply: true });
    expect(res).toMatchObject({ applied: true, count: 1, bytes: fixtures.png.byteLength, items: [{ id }] });
    expect((await mediaRow(id))!.deleted_at).not.toBeNull();
    expect(await listTrash(admin())).toEqual([expect.objectContaining({ type: "media", id })]);
    expect(await env.MEDIA.head(r2Key(id))).not.toBeNull();

    await restoreFromTrash(admin(), id);
    expect((await mediaRow(id))!.deleted_at).toBeNull();
  });

  it("apply re-checks: media used after the list was made is not moved", async () => {
    const id = await upload();
    expect((await pruneMedia(admin(), {})).count).toBe(1);
    await createEntry(admin(), "news", { data: { photo: id } });
    expect(await pruneMedia(admin(), { apply: true })).toMatchObject({ applied: true, count: 0, items: [] });
    expect((await mediaRow(id))!.deleted_at).toBeNull();
  });

  it("prune still treats file fields as uses", async () => {
    await createCollection(admin(), { name: "docs", fields: [{ name: "pdf", type: "file" }, { name: "all", type: "file", multiple: true }] });
    const [single, multi, unused] = await Promise.all(
      ["a.pdf", "b.pdf", "c.pdf"].map(async (filename) => (await uploadMedia(old(), { bytes: new Uint8Array([1]), filename })).id),
    );
    await createEntry(admin(), "docs", { data: { pdf: single, all: [multi] } });
    await replaceMedia(admin(), single, { bytes: new Uint8Array([2]), filename: "a2.pdf" });
    expect((await pruneMedia(admin(), {})).items.map((i) => i.id)).toEqual([unused]);
  });

  it("a manager prunes; contributors cannot", async () => {
    await uploadMedia(old(), { bytes: fixtures.png, filename: "a.png" });
    const mia = userCtx("manager", "u_mia", "mia");
    expect((await pruneMedia(mia, {})).items).toHaveLength(1);
    expect((await pruneMedia(mia, { apply: true })).items).toHaveLength(1);
    for (const ctx of [hanako()]) {
      await expect(pruneMedia(ctx, {})).rejects.toMatchObject({ code: "forbidden" });
      await expect(pruneMedia(ctx, { apply: true })).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(pruneMedia(pub(), {})).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("getUsage", () => {
  it("splits live media into inUse, unused and recent, and unused equals the prune candidates", async () => {
    const used = await upload(old(), fixtures.png);
    await upload(old(), fixtures.jpeg);
    await upload(admin(), fixtures.gif);
    const trashed = await upload(old(), fixtures.webp);
    await createEntry(admin(), "news", { data: { photo: used } });
    await trashMediaMany(admin(), [trashed]);

    const u = await getUsage(admin());
    const size = (b: Uint8Array) => b.byteLength;
    expect(u.media).toEqual({
      count: 4, bytes: size(fixtures.png) + size(fixtures.jpeg) + size(fixtures.gif) + size(fixtures.webp),
      inUse: { count: 1, bytes: size(fixtures.png) },
      unused: { count: 1, bytes: size(fixtures.jpeg) },
      recent: { count: 1, bytes: size(fixtures.gif) }, orphans: { count: 0, bytes: 0 },
      trashed: { count: 1, bytes: size(fixtures.webp) },
      uploads: { count: 0, bytes: 0 },
    });
    expect(u.media.unused.count).toBe((await pruneMedia(admin(), {})).count);
  });

  it("counts entries, drafts, trashed entries and revisions, and reports the database size", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" } });
    await createEntry(admin(), "news", { data: { title: "b" } });
    const c = await createEntry(admin(), "news", { data: { title: "c" } });
    await publishEntry(admin(), "news", a.id);
    await updateEntry(admin(), "news", a.id, { data: { title: "a2" } });
    await updateEntry(admin(), "news", a.id, { data: { title: "a3" } });
    await trashEntry(admin(), "news", c.id);

    const u = await getUsage(admin());
    expect(u.entries).toEqual({ count: 2, drafts: 1, trashed: 1, revisions: 3 });
    expect(u.database.bytes).toEqual(expect.any(Number));
    expect(u.database.bytes).toBeGreaterThan(0);
  });

  it("usage counts match the old counts", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" } });
    const b = await createEntry(admin(), "news", { data: { title: "b" } });
    await createEntry(admin(), "news", { data: { title: "draft" } });
    const t = await createEntry(admin(), "news", { data: { title: "trashed" } });
    await publishEntry(admin(), "news", a.id);
    await publishEntry(admin(), "news", b.id);
    await updateEntry(admin(), "news", a.id, { data: { title: "a2" } });
    await updateEntry(admin(), "news", t.id, { data: { title: "t2" } });
    await trashEntry(admin(), "news", t.id);
    await createCollection(admin(), { name: "gone", fields: [{ name: "title", type: "text" }] });
    const g = await createEntry(admin(), "gone", { data: { title: "g" } });
    await updateEntry(admin(), "gone", g.id, { data: { title: "g2" } });
    await trashCollection(admin(), "gone");
    // An entry still live in a trashed collection (as the 0.15.0 counts saw any such row).
    await env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) SELECT 'e_livelivelive', id, 'published', '{}', 'now', 'now' FROM collections WHERE name = 'gone'").run();

    // The 0.15.0 statements.
    const old = await env.DB.prepare(
      "SELECT COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS count, " +
        "COUNT(CASE WHEN deleted_at IS NULL AND status = 'draft' THEN 1 END) AS drafts, " +
        "COUNT(CASE WHEN deleted_at IS NOT NULL THEN 1 END) AS trashed FROM entries",
    ).first<{ count: number; drafts: number; trashed: number }>();
    const revisions = (await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions").first<{ n: number }>())!.n;
    expect(old).toEqual({ count: 4, drafts: 1, trashed: 2 });
    expect(revisions).toBeGreaterThanOrEqual(3);
    expect((await getUsage(admin())).entries).toEqual({ ...old, revisions });
  });

  it("usage counts all versions and in-progress uploads", async () => {
    const one = new TextEncoder().encode("one");
    const id = (await uploadMedia(old(), { bytes: one, filename: "a.txt" })).id;
    await replaceMedia(admin(), id, { bytes: new TextEncoder().encode("twotwo"), filename: "a.txt" });
    await restoreVersion(admin(), id, 1); // shares version 1's object: counted once
    const trashed = (await uploadMedia(old(), { bytes: one, filename: "t.txt" })).id;
    await replaceMedia(admin(), trashed, { bytes: new TextEncoder().encode("four"), filename: "t.txt" });
    await trashMediaMany(admin(), [trashed]);
    await startUpload(admin(), { filename: "big.mp4", size: 5000 });

    const u = await getUsage(admin());
    expect(u.media).toEqual({
      count: 2, bytes: 3 + 6 + 3 + 4 + 5000,
      inUse: { count: 0, bytes: 0 },
      unused: { count: 1, bytes: 3 + 6 },
      recent: { count: 0, bytes: 0 }, orphans: { count: 0, bytes: 0 },
      trashed: { count: 1, bytes: 3 + 4 },
      uploads: { count: 1, bytes: 5000 },
    });
    expect(u.storageWarning).toBe(false);
  });

  it("an expired upload session is not counted, and usage cleans it up (its R2 upload is aborted)", async () => {
    await startUpload(admin(), { filename: "big.mp4", size: 5000 });
    const gone = await startUpload(admin(), { filename: "old.mp4", size: 9_000_000_000 });
    const row = await env.DB.prepare("SELECT r2_key, r2_upload_id FROM media_uploads WHERE id = ?").bind(gone.uploadId)
      .first<{ r2_key: string; r2_upload_id: string }>();
    const etag = (await env.MEDIA.resumeMultipartUpload(row!.r2_key, row!.r2_upload_id).uploadPart(1, "x")).etag;
    await env.DB.prepare("UPDATE media_uploads SET expires_at = ? WHERE id = ?").bind("2000-01-01T00:00:00.000Z", gone.uploadId).run();

    const u = await getUsage(admin());
    expect(u.media.uploads).toEqual({ count: 1, bytes: 5000 });
    expect(u.storageWarning).toBe(false);
    expect((await env.DB.prepare("SELECT filename FROM media_uploads").all()).results).toEqual([{ filename: "big.mp4" }]);
    await expect(env.MEDIA.resumeMultipartUpload(row!.r2_key, row!.r2_upload_id).complete([{ partNumber: 1, etag }])).rejects.toThrow();
  });

  it("storageWarning at 80 % of 10 GB", async () => {
    expect(STORAGE_WARNING_BYTES).toBe(8000000000);
    const id = await upload(old(), new Uint8Array(1));
    const setSize = (n: number) => env.DB.batch([
      env.DB.prepare("UPDATE media SET size = ? WHERE id = ?").bind(n, id),
      env.DB.prepare("UPDATE media_versions SET size = ? WHERE media_id = ?").bind(n, id),
    ]);
    await setSize(7999999999);
    expect((await getUsage(admin())).storageWarning).toBe(false);
    await setSize(8000000000);
    expect((await getUsage(admin())).storageWarning).toBe(true);
  });

  it("databaseWarning at 80 % of 500 MB, and never for an unknown size", () => {
    expect(DATABASE_WARNING_BYTES).toBe(400_000_000);
    expect(databaseWarning(399_999_999)).toBe(false);
    expect(databaseWarning(400_000_000)).toBe(true);
    expect(databaseWarning(null)).toBe(false);
  });

  it("getUsage carries databaseWarning", async () => {
    expect((await getUsage(admin())).databaseWarning).toBe(false);
  });

  it("is for contributor, editor and admin; reader and public are refused", async () => {
    for (const ctx of [hanako(), taro(), admin()]) await expect(getUsage(ctx)).resolves.toBeDefined();
    await expect(getUsage(reader())).rejects.toMatchObject({ code: "forbidden" });
    await expect(getUsage(pub())).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("nextPageSize", () => {
  // nextPageSize(largest row so far in characters, the page size just requested). Pages are 500 (0.15.0's) to 1,000 rows.
  it("nextPageSize follows the largest row", () => {
    expect(nextPageSize(2_000, 1_000)).toBe(1000);
    expect(nextPageSize(10_000, 1_000)).toBe(800);
    expect(nextPageSize(40_000, 1_000)).toBe(500);
    expect(nextPageSize(2_000_000, 1_000)).toBe(500); // a 2 MB row: never fewer than 0.15.0's 500
    expect(nextPageSize(0, 1_000)).toBe(1000);
  });

  it("small rows never grow the page more than 2x", () => {
    expect(nextPageSize(300, 500)).toBe(1000);
    expect(nextPageSize(0, 500)).toBe(1000);
    expect(nextPageSize(10_000, 500)).toBe(800);
    expect(nextPageSize(50_000, 1000)).toBe(500); // shrinking is immediate
  });

  it("a long run of tiny rows tops out at 1,000 rows a page", () => {
    let size = 500;
    for (let i = 0; i < 10; i++) size = nextPageSize(10, size);
    expect(size).toBe(1000);
    expect(nextPageSize(1, 1000)).toBe(1000);
  });

  /** Inserts entries `from`..`from + n - 1` into "news" (rowid order = id order), each `{"body":"x…"}` with `chars` x's. */
  const fill = async (n: number, from: number, chars: number) => {
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    await env.DB.prepare(
      "WITH RECURSIVE s(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM s WHERE i + 1 < ?) " +
        "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) " +
        "SELECT printf('e_%012d', i), ?, 'draft', '{\"body\":\"' || replace(hex(zeroblob(?)), '00', 'x') || '\"}', 'now', 'now' FROM s",
    ).bind(from, from + n, c!.id, chars).run();
  };
  const row = (chars: number) => chars + '{"body":""}'.length;

  /** Runs a prune dry run and records each entries-scan page: the size asked for, the rows and the data characters returned. */
  async function scanPages(): Promise<{ asked: number; rows: number; chars: number }[]> {
    const pages: { asked: number; rows: number; chars: number }[] = [];
    const db = new Proxy(env.DB, {
      get(t, p) {
        if (p !== "prepare") {
          const v = Reflect.get(t, p) as unknown;
          return typeof v === "function" ? v.bind(t) : v;
        }
        return (sql: string) => {
          const stmt = t.prepare(sql);
          if (!sql.includes("FROM entries e")) return stmt;
          return { bind: (...args: unknown[]) => {
            const bound = stmt.bind(...args);
            return { all: async <T,>() => {
              const r = await bound.all<T>();
              const chars = (r.results as { data: string }[]).reduce((n, x) => n + x.data.length, 0);
              pages.push({ asked: args[1] as number, rows: r.results.length, chars });
              return r;
            } };
          } };
        };
      },
    });
    await pruneMedia({ ...admin(), db }, {});
    return pages;
  }

  /**
   * 500 rows of ~300 characters, then 1,500 rows of ~20,000 (inserted in that rowid order). Pages: 500 small rows, then
   * a page of 1,000 (2x the first, as the small rows allow) that is all large rows: the transition page, at most
   * 1,000 x the largest new row (~20 M characters here; 0.15.0 held 500 x; 1,000 is also PAGE_MAX, so no transition
   * page can hold more). After that a page holds at most max(PAGE_CHARS 8 M characters, 500 rows): here 500 rows (~10 M).
   */
  it("a mixed-size scan: the transition page holds at most 1,000 large rows, later pages at most max(8 M characters, 500 rows)", { timeout: 60_000 }, async () => {
    const SMALL = 300;
    const LARGE = 20_000;
    await fill(500, 0, SMALL);
    for (let i = 0; i < 1500; i += 100) await fill(100, 500 + i, LARGE);

    const pages = await scanPages();
    expect(pages.reduce((n, x) => n + x.rows, 0)).toBe(2000);
    expect(pages[0]).toMatchObject({ rows: 500, chars: 500 * row(SMALL) });
    expect(pages[1]).toMatchObject({ rows: 1000, chars: 1000 * row(LARGE) }); // the transition page
    expect(Math.max(...pages.map((x) => x.chars))).toBeLessThanOrEqual(1000 * row(LARGE));
    for (const x of pages.slice(2)) expect(x.chars).toBeLessThanOrEqual(Math.max(8_000_000, 500 * row(LARGE)));
  });

  // 0.15.0 read 2,000 rows in 5 statements of 500 (the last one empty); one 100,000-character row first must not make it more.
  it("one very large early row keeps pages at 500, never fewer", { timeout: 60_000 }, async () => {
    await fill(1, 0, 100_000);
    await fill(1999, 1, 300);
    const pages = await scanPages();
    expect(pages.map((x) => x.asked)).toEqual([500, 500, 500, 500, 500]);
    expect(pages.map((x) => x.rows)).toEqual([500, 500, 500, 500, 0]);
  });
});

describe("form uploads (a submitter's private files)", () => {
  let files = "";
  const form = (hoursAgo = 2) => uploadAs("u_sam", { private: files, form: true, hoursAgo, bytes: PDF, filename: "cv.pdf" });
  beforeEach(async () => {
    await seedUser("u_sam", "sam", "submitter");
    files = await privateCollection();
  });

  it("prune leaves form uploads to the sweep; apply sweeps them", async () => {
    const orphan = await form();
    const used = await form();
    await createEntry(admin(), "news", { data: { body: `see ${used}` } });
    const staffPrivate = await uploadAs("u_hanako", { private: files, hoursAgo: 2 });
    const plain = await upload();
    const dry = await pruneMedia(admin(), {});
    expect(dry.items.map((i) => i.id).sort()).toEqual([plain, staffPrivate].sort());
    expect(dry.swept).toEqual([]);
    expect(await mediaRow(orphan)).not.toBeNull();
    const applied = await pruneMedia(admin(), { apply: true });
    expect(applied.swept).toEqual([orphan]);
    expect(applied.items.map((i) => i.id).sort()).toEqual([plain, staffPrivate].sort());
    expect(await mediaRow(orphan)).toBeNull();
    expect(await env.MEDIA.head(r2Key(orphan))).toBeNull();
    expect(await mediaRow(used)).toMatchObject({ deleted_at: null });
    // Pruning moved no form upload to the trash, and a second apply has nothing to sweep.
    expect((await pruneMedia(admin(), { apply: true })).swept).toEqual([]);
  });

  it("a form upload made public is ordinary media: pruned to the trash, not swept, not an orphan", async () => {
    const made = await form();
    const stays = await form();
    await updateMedia(admin(), made, { private: false });
    expect(await mediaRow(made)).toMatchObject({ form_upload: 1, collection: null, deleted_at: null });
    // Usage: only the one still private counts as a form upload.
    const { media } = await getUsage(admin());
    expect(media.orphans).toEqual({ count: 1, bytes: PDF.byteLength });
    expect(media.unused).toEqual({ count: 1, bytes: PDF.byteLength });
    const dry = await pruneMedia(admin(), {});
    expect(dry.items.map((i) => i.id)).toEqual([made]);
    const applied = await pruneMedia(admin(), { apply: true });
    expect(applied.items.map((i) => i.id)).toEqual([made]);
    expect(applied.swept).toEqual([stays]);
    expect(await mediaRow(made)).toMatchObject({ deleted_at: expect.any(String) }); // in the trash, restorable
    expect(await env.MEDIA.head(r2Key(made))).not.toBeNull();
    expect(await mediaRow(stays)).toBeNull();
  });

  it("a form upload younger than an hour is neither swept nor listed", async () => {
    const young = await form(0);
    expect(await pruneMedia(admin(), { apply: true })).toMatchObject({ items: [], swept: [] });
    expect(await mediaRow(young)).toMatchObject({ deleted_at: null });
  });

  it("usage counts form uploads no entry uses as orphans, of any age", async () => {
    await form();
    await form(0);
    const used = await form();
    await createEntry(admin(), "news", { data: { body: `see ${used}` } });
    await upload();
    const { media } = await getUsage(admin());
    expect(media.orphans).toEqual({ count: 2, bytes: 2 * PDF.byteLength });
    // Not in unused or recent; the used one is in use; count and bytes include them all.
    expect(media.unused).toEqual({ count: 1, bytes: fixtures.png.byteLength });
    expect(media.recent).toEqual({ count: 0, bytes: 0 });
    expect(media.inUse).toEqual({ count: 1, bytes: PDF.byteLength });
    expect(media.count).toBe(4);
    expect(media.bytes).toBe(3 * PDF.byteLength + fixtures.png.byteLength);
    // unused is still what prune lists.
    expect((await pruneMedia(admin(), {})).count).toBe(media.unused.count);
  });
});

describe("usage counts only what the caller reads (0.37.0)", () => {
  // notes (private): the caller reads it as a reader; inbox (private): a contributor; hr (private, restricted): hidden from "*".
  const mixed = () => userCtx({ "*": "reader", inbox: "contributor" }, "u_mix", "mix", undefined, { restricted: ["hr"] });
  // hrH of the acceptance run: every collection read, editor where it works, no contributor-only collection.
  const head = () => userCtx({ "*": "reader", inbox: "editor" }, "u_head", "head", undefined, { restricted: ["hr"] });

  beforeEach(async () => {
    for (const name of ["notes", "inbox"]) {
      await createCollection(admin(), { name, public: false, fields: [{ name: "title", type: "text" }, { name: "file", type: "file" }] });
    }
    await createCollection(admin(), { name: "hr", public: false, restricted: true, fields: [{ name: "title", type: "text" }, { name: "file", type: "file" }] });
  });

  it("drafts, revisions, trashed entries and private files follow the read rule; an admin's counts are unchanged", async () => {
    const before = await getUsage(admin());
    const f = (name: string, by: string) => uploadAs(by, { private: name, hoursAgo: 2, bytes: PDF, filename: "f.pdf" });
    // notes: a published entry holding a file, a scheduled one, a draft holding a file, an unheld file of another, and own.
    const heldPub = await f("notes", "u_other");
    const heldDraft = await f("notes", "u_other");
    await f("notes", "u_other"); // unheld
    await f("notes", "u_mix"); // the caller's own upload
    const p = await createEntry(admin(), "notes", { data: { title: "p", file: heldPub }, status: "published" });
    await updateEntry(admin(), "notes", p.id, { data: { title: "p2", file: heldPub } }); // one revision
    await createEntry(admin(), "notes", { data: { title: "later" }, status: "published", publishedAt: "2999-01-01T00:00:00.000Z" });
    await createEntry(admin(), "notes", { data: { title: "d", file: heldDraft } });
    const tn = await createEntry(admin(), "notes", { data: { title: "trashed" }, status: "published" });
    await trashEntry(admin(), "notes", tn.id);
    // inbox: the caller's draft (with its file), another's draft (with its file), a published entry.
    const mine = await f("inbox", "u_mix");
    const theirs = await f("inbox", "u_other");
    await createEntry(mixed(), "inbox", { data: { title: "mine", file: mine } });
    await createEntry(userCtx({ inbox: "contributor" }, "u_other", "other"), "inbox", { data: { title: "theirs", file: theirs } });
    await createEntry(admin(), "inbox", { data: { title: "pub" }, status: "published" });
    // hr (hidden from both callers): a published entry, a draft and a file.
    const hrFile = await f("hr", "u_other");
    await createEntry(admin(), "hr", { data: { title: "h", file: hrFile }, status: "published" });
    await createEntry(admin(), "hr", { data: { title: "hd" } });

    const all = await getUsage(admin());
    expect(all.entries).toEqual({ count: before.entries.count + 8, drafts: before.entries.drafts + 4, trashed: before.entries.trashed + 1, revisions: before.entries.revisions + 1 });
    expect(all.media.count).toBe(before.media.count + 7);

    // The mixed caller: notes as a reader (the live published entry only, no draft, no revision, no trash; files: its own
    // and the one the published entry holds), inbox as a contributor (published and its own draft; files: its own, not
    // the one of another's draft), hr not at all.
    const m = await getUsage(mixed());
    expect(m.entries).toEqual({ count: before.entries.count + 3, drafts: before.entries.drafts + 1, trashed: before.entries.trashed, revisions: before.entries.revisions });
    expect(m.media.count).toBe(before.media.count + 3);
    // The head reads notes as a reader too, and every draft of inbox; hr not at all.
    const h = await getUsage(head());
    expect(h.entries).toEqual({ count: before.entries.count + 4, drafts: before.entries.drafts + 2, trashed: before.entries.trashed, revisions: before.entries.revisions });
    expect(h.media.count).toBe(before.media.count + 3); // notes: the held one; inbox: both
    // Admin, and an editor everywhere, are unchanged.
    expect(await getUsage(userCtx({ "*": "editor" }, "u_ed", "ed"))).toEqual(all);
  });
});
