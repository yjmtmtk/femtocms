import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCollection, getCollection, updateCollection } from "../src/core/collections";
import { createCtx, type CallerKey } from "../src/core/context";
import { createEntry, getEntryRecord, requestReview, updateEntry } from "../src/core/entries";
import { hashKey } from "../src/core/key-format";
import { createKey, issueChildKey } from "../src/core/keys";
import { resolveCaller } from "./fixtures/caller";
import { uploadMedia } from "../src/core/media";
import { findOpenMedia } from "../src/core/media-access";
import { replaceMedia } from "../src/core/media-upload";
import { completeUpload, putPart, startUpload } from "../src/core/media-sessions";
import { pruneMedia } from "../src/core/media-usage";
import { exportData, importData, type ExportData } from "../src/core/transfer";
import { resetSite } from "../src/core/trash";
import { trashMediaMany } from "../src/core/media-delete";
import { emptyTrash, listTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { api, K, ledgerSite, line, sumOf } from "./fixtures/ledger";
import { md5 } from "./fixtures/md5";
import { ctxOf, privateSite, uploadAs } from "./fixtures/private";
import { seedUser, testKey, userCtx, userKey } from "./fixtures/users";
import { withOwner } from "./fixtures/http";
import { updateUser } from "../src/core/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const owner = () => userCtx("admin", "u_owner", "owner");
const importer = () => userCtx("admin", "u_importer", "importer");
const reader = () => userCtx("reader", "u_site", "site");
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

afterEach(() => vi.restoreAllMocks());

/** What the CLI's PUT /api/media/<id> leaves behind: the file of every media record of the dump, in R2 only. */
const putFiles = (dump: ExportData) => Promise.all(dump.media.map((m) => env.MEDIA.put(`media/${m.id}`, fixtures.png)));

const mockPng = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(fixtures.png, { headers: { "content-type": "image/png" } }),
  );

const newsDef = {
  name: "news", label: "お知らせ", kind: "list", public: true, restricted: false,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "cover", type: "image" },
    { name: "related", type: "reference", collection: "news" },
  ],
} as const;

/** news + 1 image + 1 published entry with a cover and a reference to a second (draft) entry. */
async function seed() {
  await createCollection(admin(), newsDef);
  const media = await uploadMedia(admin(), { bytes: fixtures.png, filename: "cover.png", alt: "表紙" });
  const other = await createEntry(admin(), "news", { data: { title: "別の記事" }, slug: "other" });
  const entry = await createEntry(admin(), "news", {
    data: { title: "冬", cover: media.id, related: other.id }, slug: "winter", status: "published",
  });
  return { media, other, entry };
}

const emptyDump = (over: Partial<ExportData> = {}): ExportData => ({
  format: "femtocms-export", version: 1, exportedAt: "2026-11-26T00:00:00.000Z", site: "dev-site",
  collections: [], entries: [], media: [], users: [], keys: [], ...over,
});

const issuesOf = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toMatchObject({ code: "validation_failed" });
  return (e as { issues: { path: string }[] }).issues.map((i) => i.path);
};

describe("exportData", () => {
  it("outputs collection definitions, entries and media, and does not include the trash or settings", async () => {
    const { media, entry, other } = await seed();
    await createCollection(admin(), { name: "gone", fields: [] });
    await trashCollection(admin(), "gone");
    const trashed = await createEntry(admin(), "news", { data: { title: "x" } });
    await trashEntry(admin(), "news", trashed.id);
    const dump = await exportData(admin());
    expect(dump).toMatchObject({ format: "femtocms-export", version: 1, site: "dev-site" });
    expect(dump.collections).toEqual([{ ...newsDef, fields: [...newsDef.fields] }]);
    expect(dump.entries.map((e) => e.id).sort()).toEqual([entry.id, other.id].sort());
    expect(dump.entries.find((e) => e.id === entry.id)).toEqual({
      id: entry.id, collection: "news", slug: "winter", status: "published",
      data: { title: "冬", cover: media.id, related: other.id },
      createdAt: entry.createdAt, updatedAt: entry.updatedAt, publishedAt: entry.publishedAt, unpublishAt: null,
      createdBy: null, updatedBy: null, reviewRequested: false,
    });
    // export lists the current file only (no version number), with its uploader (none here) and no form-upload mark
    const { version, ...exported } = media;
    expect(version).toBe(1);
    expect(exported.createdBy).toBeNull();
    expect(dump.media).toEqual([{ ...exported, formUpload: false, url: `https://cms.test/media/${media.id}/cover.png?v=1` }]);
    expect(JSON.stringify(dump)).not.toMatch(/preview_secret|hash/);
    expect(dump.dropped).toEqual([]);
  });
  it("lists the values it leaves out because they fail the current definition; dangling references are not listed", async () => {
    const gone = await uploadMedia(admin(), { bytes: fixtures.png, filename: "g.png" });
    const fields = (pattern?: string) => [
      { name: "code", type: "text", ...(pattern ? { pattern } : {}) },
      { name: "rows", type: "list", fields: [{ name: "sku", type: "text", ...(pattern ? { pattern } : {}) }] },
      { name: "pic", type: "image" },
    ];
    await createCollection(admin(), { name: "codes", fields: fields() });
    const e = await createEntry(admin(), "codes", { data: { code: "ABC", rows: [{ sku: "ok" }, { sku: "NG" }], pic: gone.id } });
    await trashMediaMany(admin(), [gone.id], { force: true });
    await updateCollection(admin(), "codes", { fields: fields("[a-z]+") });
    const dump = await exportData(admin());
    expect(dump.entries.find((x) => x.id === e.id)!.data).toEqual({ rows: [{ sku: "ok" }, {}] });
    expect(dump.dropped).toEqual([
      { collection: "codes", entry: e.id, path: "data.code", message: "does not match the pattern" },
      { collection: "codes", entry: e.id, path: "data.rows[1].sku", message: "does not match the pattern" },
    ]);
  });
  it("a reference whose field now points at another collection is listed (its target is still in the export)", async () => {
    const { other } = await seed();
    await createCollection(admin(), { name: "people", fields: [] });
    await createCollection(admin(), { name: "posts", fields: [{ name: "author", type: "reference", collection: "news" }] });
    const p = await createEntry(admin(), "posts", { data: { author: other.id } });
    await updateCollection(admin(), "posts", { fields: [{ name: "author", type: "reference", collection: "people" }] });
    const dump = await exportData(admin());
    expect(dump.entries.find((x) => x.id === p.id)!.data).toEqual({});
    expect(dump.dropped).toEqual([{ collection: "posts", entry: p.id, path: "data.author", message: 'referenced entry belongs to "news"' }]);
  });
  it("lists a list that is not an array, a list item that is not an object and an invalid element of a multiple field; not dangling elements or stale keys", async () => {
    const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    const gone = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png" });
    const list = { type: "list", fields: [{ name: "t", type: "text" }] };
    await createCollection(admin(), { name: "shape", fields: [
      { name: "rows", ...list }, { name: "rows2", ...list }, { name: "gallery", type: "image", multiple: true }, { name: "solo", type: "image", multiple: true },
    ] });
    const e = await createEntry(admin(), "shape", { data: {} });
    // What schema changes can leave behind (text -> list, multiple false -> true, a removed field).
    await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind(JSON.stringify({
      rows: "flat", rows2: [{ t: "x" }, "y"], gallery: [a.id, gone.id, "not-an-id"], solo: a.id, old: "stale",
    }), e.id).run();
    await trashMediaMany(admin(), [gone.id], { force: true });
    const dump = await exportData(admin());
    expect(dump.entries.find((x) => x.id === e.id)!.data).toEqual({ rows2: [{ t: "x" }], gallery: [a.id] });
    const at = (path: string, message: unknown) => ({ collection: "shape", entry: e.id, path, message });
    expect(dump.dropped).toEqual([
      at("data.rows", "must be an array"), at("data.rows2[1]", "must be an object"),
      at("data.gallery[2]", expect.any(String)), at("data.solo", "must be an array"),
    ]);
  });
  describe("a site in any state can be restored with export -> import (R11)", () => {
    const roundTrip = async () => {
      const dump = await exportData(admin());
      await resetSite(admin());
      await emptyTrash(admin());
      await putFiles(dump);
      await importData(admin(), { data: dump });
      return dump;
    };

    it("a unique value two entries held before `unique` was added: the later holder's value is dropped and listed, so the export imports", async () => {
      await createCollection(admin(), { name: "items", fields: [{ name: "sku", type: "text" }, { name: "n", type: "number" }] });
      const first = await createEntry(admin(), "items", { data: { sku: "A", n: 1 } });
      const second = await createEntry(admin(), "items", { data: { sku: "A", n: 1 } });
      const third = await createEntry(admin(), "items", { data: { sku: "B", n: 2 } });
      await updateCollection(admin(), "items", { fields: [{ name: "sku", type: "text", unique: true }, { name: "n", type: "number", unique: true }] });
      const dump = await roundTrip();
      expect(dump.entries.find((e) => e.id === second.id)!.data).toEqual({});
      expect(dump.entries.find((e) => e.id === third.id)!.data).toEqual({ sku: "B", n: 2 });
      expect(dump.dropped).toEqual([
        { collection: "items", entry: second.id, path: "data.sku", message: `already used by another entry (${first.id})` },
        { collection: "items", entry: second.id, path: "data.n", message: `already used by another entry (${first.id})` },
      ]);
      expect((await getEntryRecord(admin(), "items", first.id)).data).toEqual({ sku: "A", n: 1 });
    });
    it("values pointing to trashed or permanently deleted media / entries are not output", async () => {
      const { media, entry, other } = await seed();
      await trashMediaMany(admin(), [media.id], { force: true });
      const dump = await roundTrip();
      expect(dump.media).toEqual([]);
      expect(dump.entries.find((e) => e.id === entry.id)!.data).toEqual({ title: "冬", related: other.id });
      expect((await getEntryRecord(admin(), "news", entry.id)).data).toEqual({ title: "冬", related: other.id });
    });
    it("the same when the referenced entry is in the trash", async () => {
      const { entry, other } = await seed();
      await trashEntry(admin(), "news", other.id);
      const dump = await roundTrip();
      expect(dump.entries.map((e) => e.id)).toEqual([entry.id]);
      expect(dump.entries[0].data).toMatchObject({ title: "冬" });
      expect(dump.entries[0].data).not.toHaveProperty("related");
    });
    it("only dangling references inside a list are dropped, and other values are kept", async () => {
      const media = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
      const gone = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png" });
      await createCollection(admin(), {
        name: "page", fields: [{ name: "items", type: "list", fields: [{ name: "img", type: "image" }, { name: "t", type: "text" }] }],
      });
      await createEntry(admin(), "page", { data: { items: [{ img: media.id, t: "1" }, { img: gone.id, t: "2" }] } });
      await trashMediaMany(admin(), [gone.id], { force: true });
      const dump = await roundTrip();
      expect(dump.entries[0].data).toEqual({ items: [{ img: media.id, t: "1" }, { t: "2" }] });
    });
    it("for a multiple gallery, only dangling elements are dropped and the array is kept", async () => {
      const a = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
      const b = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png" });
      await createCollection(admin(), { name: "album", fields: [{ name: "gallery", type: "image", multiple: true }] });
      const e = await createEntry(admin(), "album", { data: { gallery: [a.id, b.id] } });
      await trashMediaMany(admin(), [b.id], { force: true });
      const dump = await roundTrip();
      expect(dump.entries[0].data).toEqual({ gallery: [a.id] });
      expect((await getEntryRecord(admin(), "album", e.id)).data).toEqual({ gallery: [a.id] });
    });
    it("can be restored even if a required field was added after publishing", async () => {
      const { entry } = await seed();
      await updateCollection(admin(), "news", { fields: [...newsDef.fields, { name: "subtitle", type: "text", required: true }] });
      await roundTrip();
      const e = await getEntryRecord(admin(), "news", entry.id);
      expect(e.status).toBe("published");
      expect(e.data).not.toHaveProperty("subtitle");
    });
    it("even if a field type was changed and stored values no longer fit, it can be restored without those values", async () => {
      await createCollection(admin(), { name: "page", fields: [{ name: "n", type: "text" }, { name: "keep", type: "text" }] });
      const e = await createEntry(admin(), "page", { data: { n: "abc", keep: "ok" } });
      await updateCollection(admin(), "page", { fields: [{ name: "n", type: "number" }, { name: "keep", type: "text" }] });
      const dump = await roundTrip();
      expect(dump.entries[0].data).toEqual({ keep: "ok" });
      expect((await getEntryRecord(admin(), "page", e.id)).data).toEqual({ keep: "ok" });
    });
  });
  it("values of fields removed from the schema (old keys) are not output, and the data can be imported as is (also inside list)", async () => {
    await createCollection(admin(), {
      name: "page",
      fields: [
        { name: "title", type: "text" }, { name: "old", type: "text" },
        { name: "items", type: "list", fields: [{ name: "a", type: "text" }, { name: "b", type: "text" }] },
      ],
    });
    const e = await createEntry(admin(), "page", { data: { title: "t", old: "x", items: [{ a: "1", b: "2" }] } });
    await updateCollection(admin(), "page", {
      fields: [{ name: "title", type: "text" }, { name: "items", type: "list", fields: [{ name: "a", type: "text" }] }],
      allowRemove: ["old", "items.b"],
    });
    const dump = await exportData(admin());
    expect(dump.entries[0].data).toEqual({ title: "t", items: [{ a: "1" }] });
    await resetSite(admin());
    await emptyTrash(admin());
    await importData(admin(), { data: dump });
    expect((await getEntryRecord(admin(), "page", e.id)).data).toEqual({ title: "t", items: [{ a: "1" }] });
  });
  it("not allowed except for admin", async () => {
    await expect(exportData(reader())).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("importData", () => {
  /** Empties the tables but leaves R2 alone: an import of a url-less export then finds its files already there. */
  const wipeRows = () => env.DB.batch(
    ["entry_former_slugs", "entry_revisions", "entries", "media_versions", "media", "collections"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  const snapshot = async () => [await count("collections"), await count("entries"), await count("media"), await count("entry_revisions")];
  const emptyHint = "Import works only into an empty site. Run femtocms dev --reset (local) or destroy and deploy (production) first.";

  it("importData creates the indexes of imported unique fields", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "sku", type: "text", unique: true }] });
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    const named = () => env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'entries_unique_sku'").first();
    expect(await named()).toBeNull();
    await importData(admin(), { data: dump });
    expect(await named()).not.toBeNull();
  });
  it("importing an export into an emptied site gives the same content", async () => {
    await seed();
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    expect(await count("collections")).toBe(0);
    await putFiles(dump);
    const spy = vi.spyOn(globalThis, "fetch");
    const r = await importData(admin(), { data: dump });
    expect(r).toEqual({ collections: 1, entries: 2, media: 1 });
    expect(spy).not.toHaveBeenCalled();
    expect(await exportData(admin())).toMatchObject({ collections: dump.collections, entries: dump.entries, media: dump.media });
    expect((await env.DB.prepare("SELECT media_id, version, r2_key, filename, size, width, height FROM media_versions").all()).results).toEqual([
      { media_id: dump.media[0].id, version: 1, r2_key: `media/${dump.media[0].id}`, filename: "cover.png", size: fixtures.png.byteLength, width: 1, height: 1 },
    ]);
    expect((await env.MEDIA.head(`media/${dump.media[0].id}`))?.size).toBe(fixtures.png.byteLength);
    expect((await getEntryRecord(admin(), "news", "winter")).status).toBe("published");
  });
  it("import into a site with only users and keys succeeds", async () => {
    await seedUser("u_owner", "owner", "admin");
    await env.DB.prepare(
      "INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_aaaaaaaaaaaa', 'u_owner', 'h', 'fcms_', '2026-01-01T00:00:00.000Z')",
    ).run();
    expect(await count("keys")).toBe(1);
    const dump = emptyDump({ collections: [{ ...newsDef, fields: [...newsDef.fields] }] });
    expect(await importData(admin(), { data: dump })).toEqual({ collections: 1, entries: 0, media: 0 });
    expect(await count("keys")).toBe(1);
    expect(await count("users")).toBe(1);
  });
  describe("import is refused, writing nothing, when the target is not empty", () => {
    const dump = () => emptyDump({ collections: [{ name: "other", fields: [{ name: "t", type: "text" }] }] });
    const expectRefused = async () => {
      const before = await snapshot();
      const spy = mockPng();
      await expect(importData(admin(), { data: dump() })).rejects.toMatchObject({ code: "conflict", hint: emptyHint });
      expect(await snapshot()).toEqual(before);
      expect(spy).not.toHaveBeenCalled();
    };
    it("one collection", async () => {
      await createCollection(admin(), { name: "mine", fields: [] });
      await expectRefused();
    });
    it("one media item", async () => {
      await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
      await expectRefused();
    });
    it("one trash item: a trashed entry, a trashed collection or a trashed media item", async () => {
      const { entry, media } = await seed();
      await trashEntry(admin(), "news", entry.id);
      await expectRefused();
      await restoreFromTrash(admin(), entry.id);
      await trashMediaMany(admin(), [media.id], { force: true });
      await expectRefused();
      await emptyTrash(admin());
      await trashCollection(admin(), "news");
      await expectRefused();
      await emptyTrash(admin());
      expect(await importData(admin(), { data: dump() })).toEqual({ collections: 1, entries: 0, media: 0 });
    });
    it("checked before the data is validated", async () => {
      await createCollection(admin(), { name: "mine", fields: [] });
      await expect(importData(admin(), { data: null as never })).rejects.toMatchObject({ code: "conflict" });
    });
  });
  it("date-times are normalized to ISO 8601 (UTC, with milliseconds), and for a published entry with a null publishedAt, updatedAt is used", async () => {
    const entry = (id: string, over: Record<string, unknown>) => ({
      id, collection: "news", slug: null, status: "published", data: { title: "t" },
      createdAt: "2026-01-02T03:04:05+09:00", updatedAt: "2026-01-03", publishedAt: "2026-01-02T12:00Z", ...over,
    });
    const dump = emptyDump({
      collections: [{ ...newsDef, fields: [...newsDef.fields] }],
      entries: [entry("e_aaaaaaaaaaa1", {}), entry("e_aaaaaaaaaaa2", { publishedAt: null }), entry("e_aaaaaaaaaaa3", { status: "draft", publishedAt: null })] as never,
    });
    await importData(admin(), { data: dump });
    const [a, b, c] = await Promise.all(["e_aaaaaaaaaaa1", "e_aaaaaaaaaaa2", "e_aaaaaaaaaaa3"].map((id) => getEntryRecord(admin(), "news", id)));
    expect(a).toMatchObject({ createdAt: "2026-01-01T18:04:05.000Z", updatedAt: "2026-01-03T00:00:00.000Z", publishedAt: "2026-01-02T12:00:00.000Z" });
    expect(b.publishedAt).toBe("2026-01-03T00:00:00.000Z");
    expect(c.publishedAt).toBeNull();
  });
  it("unpublishAt is imported (normalized), missing means null, and an invalid one is an issue", async () => {
    const entry = (id: string, over: Record<string, unknown>) => ({
      id, collection: "news", slug: null, status: "published", data: { title: "t" },
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", publishedAt: "2026-01-01T00:00:00Z", ...over,
    });
    const dump = emptyDump({
      collections: [{ ...newsDef, fields: [...newsDef.fields] }],
      entries: [entry("e_aaaaaaaaaaa1", { unpublishAt: "2026-02-01T09:00:00+09:00" }), entry("e_aaaaaaaaaaa2", {})] as never,
    });
    await importData(admin(), { data: dump });
    expect((await getEntryRecord(admin(), "news", "e_aaaaaaaaaaa1")).unpublishAt).toBe("2026-02-01T00:00:00.000Z");
    expect((await getEntryRecord(admin(), "news", "e_aaaaaaaaaaa2")).unpublishAt).toBeNull();
    expect((await exportData(admin())).entries.find((e) => e.id === "e_aaaaaaaaaaa1")!.unpublishAt).toBe("2026-02-01T00:00:00.000Z");
  });
  it("a collection's href survives export and import", async () => {
    await createCollection(admin(), { name: "h", href: "https://x.test/{slug}", fields: [] });
    const dump = await exportData(admin());
    expect(dump.collections.find((c) => c.name === "h")).toMatchObject({ href: "https://x.test/{slug}" });
    await resetSite(admin());
    await emptyTrash(admin());
    await importData(admin(), { data: dump });
    expect((await getCollection(admin(), "h")).href).toBe("https://x.test/{slug}");
  });
  it("a definition whose href names nothing is refused", async () => {
    const dump = emptyDump({ collections: [{ name: "h", href: "https://x.test/{author.slug}", fields: [{ name: "author", type: "text" }] }] as never });
    await expect(importData(admin(), { data: dump })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({
        path: "collections[0].href", message: expect.stringMatching(/^href names something the collection does not have: \{author\.slug\}\./),
      })],
    });
    expect(await count("collections")).toBe(0);
  });
  it("two entries with the same unique value in the file are refused", async () => {
    const def = { name: "items", fields: [{ name: "sku", type: "text" as const, unique: true }] };
    const e = (id: string) => ({ id, collection: "items", slug: null, status: "draft", data: { sku: "S" },
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", publishedAt: null });
    const dump = emptyDump({ collections: [def], entries: [e("e_aaaaaaaaaaa1"), e("e_aaaaaaaaaaa2")] as never });
    await expect(importData(admin(), { data: dump })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "entries[1].data.sku", message: "already used by another entry" })] });
  });
  it("an unpublishAt that is not a date-time is refused", async () => {
    const dump = emptyDump({
      collections: [{ ...newsDef, fields: [...newsDef.fields] }],
      entries: [{ id: "e_aaaaaaaaaaa1", collection: "news", slug: null, status: "draft", data: { title: "t" },
        createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", publishedAt: null, unpublishAt: "later" }] as never,
    });
    await expect(importData(admin(), { data: dump })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "entries[0].unpublishAt" })] });
  });
  it("a media record only gets a row if R2 has a file with the same id; otherwise it is an issue", async () => {
    const { media } = await seed();
    const dump = await exportData(admin());
    const spy = vi.spyOn(globalThis, "fetch");
    delete (dump.media[0] as Partial<typeof dump.media[0]>).url;
    await wipeRows();
    await importData(admin(), { data: dump });
    expect(spy).not.toHaveBeenCalled();
    expect((await exportData(admin())).media).toEqual([expect.objectContaining({ id: media.id, filename: "cover.png", alt: "表紙" })]);

    await wipeRows();
    await env.MEDIA.delete(`media/${media.id}`);
    expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["media[0]"]);
  });
  it("a media record whose file is not uploaded fails, naming the media id and file name; fetch is never called", async () => {
    const { media } = await seed();
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    await env.MEDIA.delete(`media/${media.id}`);
    expect(dump.media[0].url).toBe(`https://cms.test/media/${media.id}/cover.png?v=1`);
    const spy = vi.spyOn(globalThis, "fetch");
    const e = await importData(admin(), { data: dump }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "validation_failed", message: "Invalid import data. Nothing was written" });
    expect(e.issues).toEqual([{
      path: "media[0]",
      message: `The file of media "${media.id}" (cover.png) is not uploaded. Upload the file first, then import again`,
      expected: "an uploaded file",
    }]);
    expect(spy).not.toHaveBeenCalled();
    expect(await count("media")).toBe(0);
  });
  it("a retried import finds the objects already in R2 and ignores the url (any scheme), without fetching", async () => {
    const { media } = await seed();
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    await env.MEDIA.put(`media/${media.id}`, fixtures.png);
    dump.media[0].url = "ftp://elsewhere/x";
    const spy = vi.spyOn(globalThis, "fetch");
    expect(await importData(admin(), { data: dump })).toEqual({ collections: 1, entries: 2, media: 1 });
    expect(spy).not.toHaveBeenCalled();
    expect((await exportData(admin())).media[0]).toMatchObject({ id: media.id, size: fixtures.png.byteLength });
  });
  it("media without url or from this site is sanitized like other uploads, and size is taken from R2", async () => {
    const { media } = await seed();
    const dump = await exportData(admin());
    Object.assign(dump.media[0], { filename: "a b\u0001/c.png", mimeType: "not a mime", size: 999999 });
    delete (dump.media[0] as Partial<typeof dump.media[0]>).url;
    await wipeRows();
    await importData(admin(), { data: dump });
    expect((await exportData(admin())).media[0]).toMatchObject({
      id: media.id, filename: "abc.png", mimeType: "image/png", size: fixtures.png.byteLength,
    });
    // same-origin url (no fetch) is treated the same way
    await wipeRows();
    dump.media[0].url = `https://cms.test/media/${media.id}/x.png`;
    dump.media[0].filename = "d\u0000.jpg";
    dump.media[0].mimeType = "";
    const spy = vi.spyOn(globalThis, "fetch");
    await importData(admin(), { data: dump });
    expect(spy).not.toHaveBeenCalled();
    expect((await exportData(admin())).media[0]).toMatchObject({ filename: "d.jpg", mimeType: "image/jpeg", size: fixtures.png.byteLength });
  });
  it("the R2 check uses paged lists of media/ instead of a head per media item", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await uploadMedia(admin(), { bytes: fixtures.png, filename: `p${i}.png` })).id);
    const dump = await exportData(admin());
    for (const m of dump.media) delete (m as Partial<typeof m>).url;
    await wipeRows();

    const ctx = admin();
    const calls = { head: 0, list: 0 };
    const bucket = new Proxy(ctx.bucket, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "head") return (...a: unknown[]) => { calls.head++; return (v as (...x: unknown[]) => unknown).apply(t, a); };
      // a tiny page size, so several pages are needed
      if (p === "list") return (o: R2ListOptions) => { calls.list++; return t.list({ ...o, limit: 2 }); };
      return typeof v === "function" ? v.bind(t) : v;
    } });
    await importData({ ...ctx, bucket }, { data: dump });
    expect(calls.head).toBe(0);
    expect(calls.list).toBe(3); // 5 objects, 2 per page
    const exported = (await exportData(admin())).media;
    expect(exported.map((m) => m.id).sort()).toEqual([...ids].sort());
    expect(exported.every((m) => m.size === fixtures.png.byteLength)).toBe(true);
  });

  it("a large import is split into several chunks and still imports everything (data with Japanese and quotes is not corrupted)", async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      id: `e_${String(i).padStart(12, "0")}`, collection: "memo", slug: `s-${i}`, status: "draft" as const,
      data: { body: `「${i}」'quote' "dq" \\ ${"あ".repeat(3000)}` },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", publishedAt: null,
    }));
    const dump = emptyDump({ collections: [{ name: "memo", fields: [{ name: "body", type: "textarea" }] }], entries });
    expect(await importData(admin(), { data: dump })).toEqual({ collections: 1, entries: 120, media: 0 });
    expect((await exportData(admin())).entries).toEqual(entries.map((e) => ({ ...e, createdBy: null, updatedBy: null, reviewRequested: false, unpublishAt: null })));
  });

  it("import writes no revisions", async () => {
    await createCollection(owner(), newsDef);
    const changed = await createEntry(owner(), "news", { data: { title: "c0" }, slug: "changed" });
    await updateEntry(owner(), "news", changed.id, { data: { title: "c1" } });
    expect(await count("entry_revisions")).toBe(1);
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    expect(await count("entry_revisions")).toBe(0);
    await importData(importer(), { data: dump });
    expect(await count("entry_revisions")).toBe(0);
    expect(await getEntryRecord(admin(), "news", changed.id)).toMatchObject({ data: { title: "c1" } });
  });

  it("a file with nothing to write is validation_failed with a hint, not D1's \"No SQL statements\"", async () => {
    const err = await importData(admin(), { data: emptyDump() }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "validation_failed", hint: expect.stringContaining("nothing to import") });
    expect(JSON.stringify(err)).not.toMatch(/No SQL/);
  });

  describe("users, keys and authorship (spec 4.7)", () => {
    const T0 = "2026-12-01T00:00:00.000Z";
    /** The state of a brand-new site: no content and no revisions; users and keys are cleared too (callers seed the owner they want). */
    const freshSite = () => env.DB.batch(
      ["entry_revisions", "entries", "media", "collections", "keys", "users"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    );
    const insertKey = async (id: string, userId: string, hash: string) =>
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, userId, hash, "fcms_xxxxxxxxxxxx", T0).run();
    const keyRows = async () =>
      (await env.DB.prepare("SELECT id, user_id, hash FROM keys ORDER BY id").all<{ id: string; user_id: string; hash: string }>()).results;
    /** A users row, its role table parsed. */
    const userRow = async (id: string) => {
      const r = await env.DB.prepare("SELECT id, name, roles, removed_at FROM users WHERE id = ?").bind(id)
        .first<{ id: string; name: string; roles: string; removed_at: string | null }>();
      return r && { ...r, roles: JSON.parse(r.roles) as unknown };
    };
    const fileUser = (over: Partial<NonNullable<ExportData["users"]>[number]> = {}) =>
      ({ id: "u_ann", name: "ann", roles: { "*": "editor" }, canInvite: false, invitedBy: null, createdAt: T0, removedAt: null, ...over }) as NonNullable<ExportData["users"]>[number];
    /** A user as a file made before 0.36.0 holds it: role and collections. */
    const legacyUser = (over: Record<string, unknown> = {}) =>
      ({ id: "u_ann", name: "ann", role: "editor", createdAt: T0, removedAt: null, ...over }) as unknown as NonNullable<ExportData["users"]>[number];

    it("export -> import into a fresh site keeps users, keys, createdBy/updatedBy and review flags; an exported key authenticates", async () => {
      await seedUser("u_owner", "owner", "admin");
      const annKey = await userKey("editor", "ann");
      const hanaKey = await userKey("contributor", "hana");
      await userKey("reader", "gone");
      await env.DB.prepare("UPDATE users SET removed_at = ? WHERE id = 'u_gone'").bind(T0).run();
      await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = 'u_gone'").bind(T0).run();
      await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
      const ann = userCtx("editor", "u_ann", "ann");
      const hana = userCtx("contributor", "u_hana", "hana");
      const draft = await createEntry(hana, "news", { data: { title: "draft" }, slug: "draft" });
      await requestReview(hana, "news", draft.id);
      const live = await createEntry(ann, "news", { data: { title: "live" }, slug: "live", status: "published" });
      await updateEntry(ann, "news", live.id, { data: { title: "live 2" } });

      const dump = await exportData(admin());
      expect(dump.users!.map((u) => u.id).sort()).toEqual(["u_ann", "u_gone", "u_hana", "u_owner"]);
      expect(dump.users!.find((u) => u.id === "u_gone")).toEqual({
        id: "u_gone", name: "gone", roles: { "*": "reader" }, canInvite: false, invitedBy: null, createdAt: T0, removedAt: T0,
      });
      expect(dump.keys).toHaveLength(3);
      expect(dump.keys!.find((k) => k.userId === "u_ann")).toEqual({
        id: expect.stringMatching(/^k_/), userId: "u_ann", hash: await hashKey(annKey), prefix: annKey.slice(0, 16), createdAt: expect.any(String), revokedAt: null, label: null,
        expiresAt: null, limits: null, where: null,
      });
      expect(JSON.stringify(dump)).not.toContain(annKey);
      expect(dump.keys!.some((k) => "lastUsedAt" in k)).toBe(false);
      expect(dump.entries.find((e) => e.id === draft.id)).toMatchObject({ createdBy: "u_hana", updatedBy: "u_hana", reviewRequested: true });
      expect(dump.entries.find((e) => e.id === live.id)).toMatchObject({ createdBy: "u_ann", updatedBy: "u_ann", reviewRequested: false });

      // A brand-new site only has its owner (and the owner's own key).
      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      expect(await importData(owner(), { data: dump })).toEqual({ collections: 1, entries: 2, media: 0 });

      expect((await userRow("u_hana"))).toMatchObject({ name: "hana", roles: { "*": "contributor" }, removed_at: null });
      expect((await userRow("u_gone"))).toMatchObject({ roles: { "*": "reader" }, removed_at: T0 });
      expect(await count("keys")).toBe(3);
      await expect(resolveCaller(env, `Bearer ${annKey}`)).resolves.toEqual({ role: "editor", user: { id: "u_ann", name: "ann" } });
      await expect(resolveCaller(env, `Bearer ${hanaKey}`)).resolves.toMatchObject({ role: "contributor" });
      const imported = await getEntryRecord(admin(), "news", draft.id);
      expect(imported).toMatchObject({ createdBy: "u_hana", updatedBy: "u_hana", reviewRequested: true, status: "draft" });
      expect(await getEntryRecord(admin(), "news", live.id)).toMatchObject({ createdBy: "u_ann", updatedBy: "u_ann", reviewRequested: false });
      // The result exports to the same file again (apart from the time).
      expect({ ...(await exportData(admin())), exportedAt: "" }).toEqual({ ...dump, exportedAt: "" });
    });

    it("export leaves child keys out", async () => {
      await seedUser("u_owner", "owner", "admin");
      const parent = await createKey(owner(), "owner");
      const child = (await issueChildKey(owner(), { parentKeyId: parent.info.id, clientId: "c", label: "app" }))!;
      const dump = await exportData(owner());
      expect(dump.keys!.map((k) => k.id)).toEqual([parent.info.id]);
      expect(JSON.stringify(dump)).not.toContain(child.info.id);
    });

    it("export and import keep key labels; a file without label imports as null", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_ann", "ann", "editor");
      const labelled = await createKey(admin(), "ann", { label: "claude-code" });
      const plain = await createKey(admin(), "ann");
      const dump = await exportData(admin());
      expect(dump.keys!.find((k) => k.id === labelled.info.id)!.label).toBe("claude-code");
      expect(dump.keys!.find((k) => k.id === plain.info.id)!.label).toBeNull();

      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      await importData(owner(), { data: dump });
      const labels = async () =>
        (await env.DB.prepare("SELECT id, label FROM keys ORDER BY id").all<{ id: string; label: string | null }>()).results;
      expect(await labels()).toEqual([labelled.info.id, plain.info.id].sort().map((id) => ({ id, label: id === labelled.info.id ? "claude-code" : null })));

      // An older file has no label at all.
      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      const old = structuredClone(dump);
      for (const k of old.keys!) delete (k as { label?: unknown }).label;
      await importData(owner(), { data: old });
      expect((await labels()).map((r) => r.label)).toEqual([null, null]);
    });

    it("a key label that is too long, has a control character or is not a string is a validation error", async () => {
      await seedUser("u_owner", "owner", "admin");
      const key = (i: number, label: unknown) =>
        ({ id: `k_${String(i).repeat(12)}`, userId: "u_owner", hash: "0".repeat(63) + i, prefix: "fcms_aaaaaaaaaaa", createdAt: T0, revokedAt: null, label });
      const bad = emptyDump({ keys: [key(1, "x".repeat(65)), key(2, "a\nb"), key(3, 7), key(4, "ok"), key(5, null)] as never });
      expect(await issuesOf(importData(owner(), { data: bad }))).toEqual(["keys[0].label", "keys[1].label", "keys[2].label"]);
      expect(await count("keys")).toBe(0);
    });

    it("a key whose id or hash already exists is skipped and never changes owner", async () => {
      await seedUser("u_owner", "owner", "admin");
      await insertKey("k_aaaaaaaaaaaa", "u_owner", await hashKey("fcms_" + "a".repeat(32)));
      const ownerHash = await hashKey("fcms_" + "a".repeat(32));
      const mk = async (id: string, hash: string) =>
        ({ id, userId: "u_ann", hash, prefix: "fcms_bbbbbbbbbbb", createdAt: T0, revokedAt: null, expiresAt: null, limits: null, where: null });
      const dump = emptyDump({
        users: [fileUser()],
        keys: [
          await mk("k_aaaaaaaaaaaa", await hashKey("fcms_" + "b".repeat(32))), // id exists
          await mk("k_bbbbbbbbbbbb", ownerHash), // hash exists
          await mk("k_cccccccccccc", await hashKey("fcms_" + "c".repeat(32))), // new
        ],
      });
      await importData(owner(), { data: dump });
      expect(await keyRows()).toEqual([
        { id: "k_aaaaaaaaaaaa", user_id: "u_owner", hash: ownerHash },
        { id: "k_cccccccccccc", user_id: "u_ann", hash: await hashKey("fcms_" + "c".repeat(32)) },
      ]);
      await expect(resolveCaller(env, "Bearer fcms_" + "a".repeat(32))).resolves.toMatchObject({ user: { id: "u_owner" } });
    });

    it("the owner is imported as {\"*\": \"admin\"}, without canInvite or invitedBy, and active, whatever the file says", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_x", "x", "editor");
      const demoted = emptyDump({ users: [fileUser({ id: "u_owner", name: "owner", roles: { news: "reader" }, canInvite: true, invitedBy: "u_x", removedAt: T0 })] });
      await importData(owner(), { data: demoted });
      expect(await env.DB.prepare("SELECT id, name, roles, can_invite, invited_by, removed_at FROM users WHERE id = 'u_owner'").first()).toEqual({
        id: "u_owner", name: "owner", roles: '{"*":"admin"}', can_invite: 0, invited_by: null, removed_at: null,
      });
      // Also when the target has no owner yet: the file's row is inserted forced; its name may come from the file.
      await freshSite();
      await importData(owner(), { data: emptyDump({ users: [legacyUser({ id: "u_owner", name: "Boss", role: "reader", removedAt: T0 })] }) });
      expect(await userRow("u_owner")).toEqual({ id: "u_owner", name: "Boss", roles: { "*": "admin" }, removed_at: null });
    });

    it("a file user's name, roles and removal replace the target's user with the same id", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_ann", "annie", "reader");
      await importData(owner(), { data: emptyDump({ users: [fileUser({ name: "Ann", roles: { news: "editor" }, removedAt: T0 })] }) });
      expect(await userRow("u_ann")).toEqual({ id: "u_ann", name: "Ann", roles: { news: "editor" }, removed_at: T0 });
      expect(await count("users")).toBe(2);
    });

    it("a user name that belongs to another id on the target is a validation error naming both; nothing is written", async () => {
      await seedUser("u_owner", "owner", "admin");
      const dump = emptyDump({
        collections: [{ ...newsDef, fields: [...newsDef.fields] }],
        users: [fileUser({ id: "u_x", name: "OWNER" })],
      });
      const e = await importData(owner(), { data: dump }).then(() => null, (x) => x);
      expect(e).toMatchObject({ code: "validation_failed" });
      expect(e.issues.map((i: { path: string }) => i.path)).toEqual(["users[0].name"]);
      expect(e.issues[0].message).toContain("u_owner");
      expect(e.issues[0].message).toContain("u_x");
      expect([await count("collections"), await count("users"), await count("keys")]).toEqual([0, 1, 0]);
      expect(await userRow("u_x")).toBeNull();
    });

    it("two file users with the same name (in any case) are a validation error", async () => {
      await seedUser("u_owner", "owner", "admin");
      const dump = emptyDump({ users: [fileUser(), fileUser({ id: "u_bob", name: "ANN" })] });
      expect(await issuesOf(importData(owner(), { data: dump }))).toEqual(["users[1].name"]);
      expect(await count("users")).toBe(1);
    });

    it("a file user whose name starts with - is a validation error at users[i].name", async () => {
      await seedUser("u_owner", "owner", "admin");
      expect(await issuesOf(importData(owner(), { data: emptyDump({ users: [fileUser({ name: "-ann" })] }) }))).toEqual(["users[0].name"]);
      expect(await count("users")).toBe(1);
    });

    it("export and import keep manager users", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_mia", "mia", "manager");
      const dump = await exportData(admin());
      expect(dump.users!.find((u) => u.id === "u_mia")).toMatchObject({ roles: { "*": "manager" } });
      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      await importData(owner(), { data: emptyDump({ users: dump.users }) });
      expect(await userRow("u_mia")).toEqual({ id: "u_mia", name: "mia", roles: { "*": "manager" }, removed_at: null });
    });

    it("an unknown role is an issue at users[i].role (a file made before 0.36.0) or users[i].roles.<key>", async () => {
      await seedUser("u_owner", "owner", "admin");
      const e = await importData(owner(), { data: emptyDump({ users: [legacyUser({ role: "owner" })] }) }).then(() => null, (x) => x);
      expect(e).toMatchObject({ code: "validation_failed" });
      expect(e.issues).toEqual([{ path: "users[0].role", message: "Invalid role", expected: "admin | manager | editor | contributor | reader | submitter", received: "owner" }]);
      const bad = emptyDump({ users: [fileUser({ roles: { "*": "owner" } as never }), fileUser({ id: "u_b", name: "b", roles: { "*": "admin", news: "editor" } })] });
      expect(await issuesOf(importData(owner(), { data: bad }))).toEqual(["users[0].roles.*", "users[1].roles.news"]);
      expect(await count("users")).toBe(1);
    });

    it("a round trip keeps roles, canInvite and invitedBy", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_dee", "dee", { news: "editor", column: "contributor" }, { canInvite: true });
      await seedUser("u_ivy", "ivy", { news: "editor" }, { invitedBy: "u_dee" });
      await seedUser("u_ind", "ind", { "*": "reader", news: "contributor" });
      const dump = await exportData(admin());
      expect(dump.users.filter((u) => u.id !== "u_owner").map(({ id, roles, canInvite, invitedBy }) => ({ id, roles, canInvite, invitedBy }))).toEqual([
        { id: "u_dee", roles: { column: "contributor", news: "editor" }, canInvite: true, invitedBy: null },
        { id: "u_ind", roles: { "*": "reader", news: "contributor" }, canInvite: false, invitedBy: null },
        { id: "u_ivy", roles: { news: "editor" }, canInvite: false, invitedBy: "u_dee" },
      ]);
      const rows = async () => (await env.DB.prepare("SELECT id, roles, can_invite, invited_by FROM users ORDER BY id").all()).results;
      const before = await rows();
      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      await importData(owner(), { data: dump });
      expect(await rows()).toEqual(before);
      expect({ ...(await exportData(admin())), exportedAt: "" }).toEqual({ ...dump, exportedAt: "" });
    });

    it("a 0.35.0 file (role and collections) imports mapped as the migration maps it", async () => {
      await seedUser("u_owner", "owner", "admin");
      const users = [
        legacyUser({ id: "u_ed", name: "ed", role: "editor", collections: ["news", "events"] }),
        legacyUser({ id: "u_mia", name: "mia", role: "manager" }),
        legacyUser({ id: "u_web", name: "web", role: "reader", collections: null }),
        legacyUser({ id: "u_form", name: "form", role: "submitter", collections: ["inquiries"] }),
      ];
      await importData(owner(), { data: emptyDump({ users }) });
      expect((await env.DB.prepare("SELECT id, roles, can_invite, invited_by FROM users ORDER BY id").all()).results).toEqual([
        { id: "u_ed", roles: '{"events":"editor","news":"editor"}', can_invite: 0, invited_by: null },
        { id: "u_form", roles: '{"inquiries":"submitter"}', can_invite: 0, invited_by: null },
        { id: "u_mia", roles: '{"*":"manager"}', can_invite: 0, invited_by: null },
        { id: "u_owner", roles: '{"*":"admin"}', can_invite: 0, invited_by: null },
        { id: "u_web", roles: '{"*":"reader"}', can_invite: 0, invited_by: null },
      ]);
    });

    it("import stores a table given in reverse key order canonically, and the user can then be updated", async () => {
      await seedUser("u_owner", "owner", "admin");
      await importData(owner(), { data: emptyDump({ users: [fileUser({ id: "u_x", name: "x", roles: { news: "editor", "*": "reader" } })] }) });
      expect(await env.DB.prepare("SELECT roles FROM users WHERE id = 'u_x'").first()).toEqual({ roles: '{"*":"reader","news":"editor"}' });
      expect((await updateUser(admin(), "x", { name: "x2" })).user).toMatchObject({ name: "x2", roles: { "*": "reader", news: "editor" } });
    });

    it("import refuses both shapes in one user, an invitedBy outside the file or pointing at itself, and invitedBy with canInvite", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_here", "here", "editor"); // on the target, not in the file
      const users = [
        { ...fileUser({ id: "u_a", name: "a" }), role: "editor" } as never,
        fileUser({ id: "u_b", name: "b", invitedBy: "u_here" }),
        fileUser({ id: "u_c", name: "c", invitedBy: "u_c" }),
        fileUser({ id: "u_d", name: "d", roles: { news: "editor" }, invitedBy: "u_e", canInvite: true }),
        fileUser({ id: "u_e", name: "e", roles: { news: "editor" }, canInvite: true }),
        { ...fileUser({ id: "u_f", name: "f" }), collections: ["news"] } as never,
      ];
      expect((await issuesOf(importData(owner(), { data: emptyDump({ users }) }))).sort()).toEqual(
        ["users[0].role", "users[1].invitedBy", "users[2].invitedBy", "users[3].canInvite", "users[5].collections"],
      );
      expect(await count("users")).toBe(2);
      // The named delegate need not hold canInvite any more.
      await importData(owner(), { data: emptyDump({ users: [fileUser({ id: "u_e", name: "e" }), fileUser({ id: "u_d", name: "d", invitedBy: "u_e" })] }) });
      expect(await env.DB.prepare("SELECT invited_by FROM users WHERE id = 'u_d'").first()).toEqual({ invited_by: "u_e" });
    });

    it("import refuses canInvite on a manager, an admin, a submitter and a readers-only table", async () => {
      await seedUser("u_owner", "owner", "admin");
      const users = [
        fileUser({ id: "u_a", name: "a", roles: { "*": "manager" }, canInvite: true }),
        fileUser({ id: "u_b", name: "b", roles: { "*": "admin" }, canInvite: true }),
        fileUser({ id: "u_c", name: "c", roles: { inquiries: "submitter" }, canInvite: true }),
        fileUser({ id: "u_d", name: "d", roles: { "*": "reader", news: "visitor" }, canInvite: true }),
        fileUser({ id: "u_e", name: "e", canInvite: "yes" as never }),
        fileUser({ id: "u_f", name: "f", roles: { "*": "reader", news: "contributor" }, canInvite: true }),
      ];
      expect(await issuesOf(importData(owner(), { data: emptyDump({ users }) }))).toEqual(
        ["users[0].canInvite", "users[1].canInvite", "users[2].canInvite", "users[3].canInvite", "users[4].canInvite"],
      );
      await importData(owner(), { data: emptyDump({ users: users.slice(5) }) });
      expect(await env.DB.prepare("SELECT can_invite FROM users WHERE id = 'u_f'").first()).toEqual({ can_invite: 1 });
    });

    it("only the owner imports keys of the owner: another admin gets an issue at keys[i].userId and nothing is written", async () => {
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_boss", "boss", "admin");
      const boss = userCtx("admin", "u_boss", "boss");
      const key = (i: number, userId: string) =>
        ({ id: `k_${String(i).repeat(12)}`, userId, hash: "0".repeat(63) + i, prefix: "fcms_aaaaaaaaaaa", createdAt: T0, revokedAt: null, expiresAt: null, limits: null, where: null });
      const dump = emptyDump({ users: [fileUser()], keys: [key(1, "u_ann"), key(2, "u_owner")] });
      const e = await importData(boss, { data: dump }).then(() => null, (x) => x);
      expect(e).toMatchObject({ code: "validation_failed" });
      expect(e.issues.map((i: { path: string }) => i.path)).toEqual(["keys[1].userId"]);
      expect(e.issues[0].message).toContain("owner");
      expect([await count("users"), await count("keys")]).toEqual([2, 0]);
      // Without the owner's key, the same admin imports the rest.
      dump.keys!.pop();
      await importData(boss, { data: dump });
      expect(await count("keys")).toBe(1);
      // The owner imports the owner's keys.
      await freshSite();
      await seedUser("u_owner", "owner", "admin");
      await importData(owner(), { data: emptyDump({ users: [fileUser()], keys: [key(2, "u_owner")] }) });
      expect(await count("keys")).toBe(1);
    });

    it("a key with an unknown userId is a validation error; a user of the file or the target is fine", async () => {
      await seedUser("u_owner", "owner", "admin");
      const key = (i: number, userId: string) =>
        ({ id: `k_${String(i).repeat(12)}`, userId, hash: "0".repeat(63) + i, prefix: "fcms_aaaaaaaaaaa", createdAt: T0, revokedAt: null, expiresAt: null, limits: null, where: null });
      const bad = emptyDump({ users: [fileUser()], keys: [key(1, "u_ann"), key(2, "u_owner"), key(3, "u_nobody")] });
      expect(await issuesOf(importData(owner(), { data: bad }))).toEqual(["keys[2].userId"]);
      expect([await count("users"), await count("keys")]).toEqual([1, 0]);
      bad.keys!.pop();
      await importData(owner(), { data: bad });
      expect([await count("users"), await count("keys")]).toEqual([2, 2]);
    });

    it("an export without users or keys is refused and nothing is written", async () => {
      await seed();
      const dump = await exportData(admin());
      await wipeRows();
      delete (dump as Partial<ExportData>).users;
      delete (dump as Partial<ExportData>).keys;
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["users", "keys"]);
      expect(await count("collections")).toBe(0);
    });

    it("entries without createdBy / updatedBy import with both null, whoever imports", async () => {
      await seedUser("u_owner", "owner", "admin");
      const dump = emptyDump({
        collections: [{ name: "n", fields: [{ name: "title", type: "text" }] }],
        entries: [{ id: "e_aaaaaaaaaaaa", collection: "n", slug: "a", status: "draft", data: { title: "t" }, createdAt: T0, updatedAt: T0, publishedAt: null }],
      });
      expect(dump.entries[0]).not.toHaveProperty("createdBy");
      expect(await importData(importer(), { data: dump })).toEqual({ collections: 1, entries: 1, media: 0 });
      expect(await getEntryRecord(admin(), "n", "a")).toMatchObject({ createdBy: null, updatedBy: null, reviewRequested: false });
    });

    describe("scopes, expiry and limits", () => {
      const scopedRows = async () => ({
        users: (await env.DB.prepare("SELECT id, roles FROM users ORDER BY id").all()).results,
        keys: (await env.DB.prepare("SELECT id, expires_at, limits FROM keys ORDER BY id").all()).results,
      });
      const fileKey = (i: number, userId: string, over: Record<string, unknown> = {}) =>
        ({ id: `k_${String(i).repeat(12)}`, userId, hash: "0".repeat(63) + i, prefix: "fcms_aaaaaaaaaaa", createdAt: T0, revokedAt: null, ...over });
      const keysOf = (...keys: ReturnType<typeof fileKey>[]) => keys as unknown as ExportData["keys"];

      it("round trip keeps tables, expiry and limits, and old files import as null", async () => {
        await seedUser("u_owner", "owner", "admin");
        await seedUser("u_sub", "sub", "submitter", { collections: ["news"] });
        await seedUser("u_ed", "ed", "editor", { collections: ["news", "events"] });
        await seedUser("u_all", "all", "editor");
        const sub = await createKey(admin(), "sub"); // a submitter's default limits
        const ed = await createKey(admin(), "ed", { expiresAt: "2099-01-02T09:00:00+09:00", limits: ["10/hour", "200/month"] });
        const all = await createKey(admin(), "all");
        await env.DB.prepare("INSERT INTO key_counts (key_id, per, window_start, count) VALUES (?, 'minute', ?, 3)").bind(sub.info.id, T0).run();

        const dump = await exportData(admin());
        expect(dump.users.find((u) => u.id === "u_sub")).toEqual({
          id: "u_sub", name: "sub", roles: { news: "submitter" }, canInvite: false, invitedBy: null, createdAt: T0, removedAt: null,
        });
        expect(dump.users.find((u) => u.id === "u_ed")!.roles).toEqual({ events: "editor", news: "editor" });
        expect(dump.users.find((u) => u.id === "u_all")!.roles).toEqual({ "*": "editor" });
        expect(dump.keys.find((k) => k.id === sub.info.id)).toMatchObject({ expiresAt: null, limits: ["5/minute", "100/day"] });
        expect(dump.keys.find((k) => k.id === ed.info.id)).toMatchObject({ expiresAt: "2099-01-02T00:00:00.000Z", limits: ["10/hour", "200/month"] });
        expect(dump.keys.find((k) => k.id === all.info.id)).toMatchObject({ expiresAt: null, limits: null });
        expect(Object.keys(dump)).not.toContain("keyCounts");
        const stored = await scopedRows();

        await freshSite();
        await env.DB.prepare("DELETE FROM key_counts").run();
        await seedUser("u_owner", "owner", "admin");
        await importData(owner(), { data: dump });
        expect(await scopedRows()).toEqual(stored);
        expect(await count("key_counts")).toBe(0); // counters are never imported
        expect({ ...(await exportData(admin())), exportedAt: "" }).toEqual({ ...dump, exportedAt: "" });

        // A file from before 0.25.0 has a role and none of the fields (and no submitter): the whole site, and keys as null.
        await freshSite();
        await seedUser("u_owner", "owner", "admin");
        const old = structuredClone(dump);
        old.users = old.users.map(({ roles, canInvite: _c, invitedBy: _i, ...u }) => {
          const top = Object.values(roles)[0]!;
          return { ...u, role: top === "submitter" ? "reader" : top } as never;
        });
        for (const k of old.keys) {
          delete (k as { expiresAt?: unknown }).expiresAt;
          delete (k as { limits?: unknown }).limits;
        }
        await importData(owner(), { data: old });
        const rows = await scopedRows();
        expect(rows.users.map((u) => u.roles)).toEqual(['{"*":"editor"}', '{"*":"editor"}', '{"*":"admin"}', '{"*":"reader"}']);
        expect(rows.keys.map((k) => [k.expires_at, k.limits])).toEqual([[null, null], [null, null], [null, null]]);
        await expect(resolveCaller(env, `Bearer ${ed.key}`)).resolves.toMatchObject({ role: "editor" });
      });

      it("an expiry is stored as ISO (UTC, milliseconds); a past one imports and the key stays expired; one that is not a date is refused", async () => {
        await seedUser("u_owner", "owner", "admin");
        const plain = "fcms_" + "p".repeat(32);
        const bad = emptyDump({
          users: [fileUser()],
          keys: keysOf(fileKey(1, "u_ann", { expiresAt: "next week" }), fileKey(2, "u_ann", { expiresAt: 7 }), fileKey(3, "u_ann", { expiresAt: "" })),
        });
        expect(await issuesOf(importData(owner(), { data: bad }))).toEqual(["keys[0].expiresAt", "keys[1].expiresAt", "keys[2].expiresAt"]);
        expect([await count("users"), await count("keys")]).toEqual([1, 0]);

        const good = emptyDump({
          users: [fileUser()],
          keys: keysOf(
            fileKey(1, "u_ann", { expiresAt: "2099-01-02T09:00:00+09:00" }),
            fileKey(2, "u_ann", { hash: await hashKey(plain), expiresAt: "2020-01-01" }),
            fileKey(3, "u_ann", { expiresAt: null }),
          ),
        });
        await importData(owner(), { data: good });
        expect((await scopedRows()).keys.map((k) => k.expires_at)).toEqual(["2099-01-02T00:00:00.000Z", "2020-01-01T00:00:00.000Z", null]);
        await expect(resolveCaller(env, `Bearer ${plain}`)).rejects.toMatchObject({ code: "key_expired" });
      });

      it("users of a file made before 0.36.0: a submitter needs collections, a manager or admin has none, and they are collection names", async () => {
        await seedUser("u_owner", "owner", "admin");
        const users = [
          legacyUser({ id: "u_a", name: "a", role: "submitter" }),
          legacyUser({ id: "u_b", name: "b", role: "manager", collections: ["news"] }),
          legacyUser({ id: "u_c", name: "c", role: "admin", collections: ["news"] }),
          legacyUser({ id: "u_d", name: "d", role: "editor", collections: [] }),
          legacyUser({ id: "u_e", name: "e", role: "reader", collections: ["Bad Name"] }),
          legacyUser({ id: "u_f", name: "f", role: "contributor", collections: "news" }),
          legacyUser({ id: "u_g", name: "g", role: "submitter", collections: null }),
          // A name no collection has (yet, or any more) is allowed, as in users add.
          legacyUser({ id: "u_h", name: "h", role: "submitter", collections: ["news", "later", "news"] }),
          legacyUser({ id: "u_i", name: "i", role: "manager", collections: null }),
        ];
        expect(await issuesOf(importData(owner(), { data: emptyDump({ users }) }))).toEqual(
          ["users[0].collections", "users[1].collections", "users[2].collections", "users[3].collections", "users[4].collections", "users[5].collections", "users[6].collections"],
        );
        expect(await count("users")).toBe(1);

        await importData(owner(), { data: emptyDump({ users: users.slice(7) }) });
        expect((await scopedRows()).users).toEqual([
          { id: "u_h", roles: '{"later":"submitter","news":"submitter"}' }, { id: "u_i", roles: '{"*":"manager"}' }, { id: "u_owner", roles: '{"*":"admin"}' },
        ]);
      });

      it("the owner is imported as {\"*\": \"admin\"}; a file owner that is an admin with collections is refused", async () => {
        await seedUser("u_owner", "owner", "admin");
        const scopedAdmin = legacyUser({ id: "u_owner", name: "owner", role: "admin", collections: ["news"] });
        expect(await issuesOf(importData(owner(), { data: emptyDump({ users: [scopedAdmin] }) }))).toEqual(["users[0].collections"]);
        // A file demoting the owner to a scoped reader: the owner stays an admin of the whole site.
        await importData(owner(), { data: emptyDump({ users: [legacyUser({ id: "u_owner", name: "owner", role: "reader", collections: ["news"] })] }) });
        expect((await scopedRows()).users).toEqual([{ id: "u_owner", roles: '{"*":"admin"}' }]);
      });

      it("keys: a submitter's active key needs limits, the owner's keys have none, and limits are checked", async () => {
        await seedUser("u_owner", "owner", "admin");
        await seedUser("u_here", "here", "submitter", { collections: ["news"] });
        const sub = fileUser({ id: "u_sub", name: "sub", roles: { news: "submitter" } });
        const keys = keysOf(
          fileKey(1, "u_sub"), // active, no limits
          fileKey(2, "u_sub", { limits: [] }), // an empty list is none
          fileKey(3, "u_here"), // a submitter of this site
          fileKey(4, "u_owner", { limits: ["5/minute"] }),
          fileKey(5, "u_sub", { limits: ["5/minute", "6/minute"] }),
          fileKey(6, "u_sub", { limits: "5/minute" }),
          fileKey(7, "u_sub", { revokedAt: T0 }), // revoked: fine without limits
          fileKey(8, "u_sub", { limits: ["5/minute", "100/day"] }),
          fileKey(9, "u_owner", { limits: null }),
        );
        expect(await issuesOf(importData(owner(), { data: emptyDump({ users: [sub], keys }) }))).toEqual(
          ["keys[0].limits", "keys[1].limits", "keys[2].limits", "keys[3].limits", "keys[4].limits[1]", "keys[5].limits"],
        );
        expect([await count("users"), await count("keys")]).toEqual([2, 0]);

        await importData(owner(), { data: emptyDump({ users: [sub], keys: keys!.slice(6) }) });
        expect((await scopedRows()).keys.map((k) => k.limits)).toEqual([null, '[{"count":5,"per":"minute"},{"count":100,"per":"day"}]', null]);
      });

      it("a file that makes a user of this site a submitter is refused while that user has an active key without limits here", async () => {
        await seedUser("u_owner", "owner", "admin");
        await userKey("editor", "ann");
        const dump = emptyDump({ users: [fileUser({ roles: { news: "submitter" } })] });
        expect(await issuesOf(importData(owner(), { data: dump }))).toEqual(["users[0].roles"]);
        expect(await issuesOf(importData(owner(), { data: emptyDump({ users: [legacyUser({ role: "submitter", collections: ["news"] })] }) }))).toEqual(["users[0].role"]);
        expect(await userRow("u_ann")).toMatchObject({ roles: { "*": "editor" } });
        await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = 'u_ann'").bind(T0).run();
        await importData(owner(), { data: dump });
        expect(await userRow("u_ann")).toMatchObject({ roles: { news: "submitter" } });
      });

      it("an import made with a key that has limits or an expiry is refused (forbidden), writing nothing", async () => {
        await seedUser("u_owner", "owner", "admin");
        const dump = emptyDump({ users: [fileUser()], keys: keysOf(fileKey(1, "u_ann")) });
        const withKey = (key: Partial<CallerKey>) =>
          createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" }, { ...testKey("k_caller000000", "http"), ...key });
        for (const ctx of [withKey({ limits: [{ count: 5, per: "minute" }] }), withKey({ expiresAt: "2099-01-01T00:00:00.000Z" })]) {
          await expect(importData(ctx, { data: dump })).rejects.toMatchObject({ code: "forbidden", message: "This key cannot create or change keys" });
        }
        expect([await count("users"), await count("keys")]).toEqual([1, 0]);
        await importData(withKey({}), { data: dump });
        expect(await count("keys")).toBe(1);
      });
    });

    describe("where rules", () => {
      const whereRows = async () =>
        (await env.DB.prepare("SELECT id, where_rule FROM keys ORDER BY id").all<{ id: string; where_rule: string | null }>()).results;
      const fileKey = (i: number, userId: string, over: Record<string, unknown> = {}) =>
        ({ id: `k_${String(i).repeat(12)}`, userId, hash: "0".repeat(63) + i, prefix: "fcms_aaaaaaaaaaa", createdAt: T0, revokedAt: null, ...over });
      const keysOf = (...keys: ReturnType<typeof fileKey>[]) => keys as unknown as ExportData["keys"];
      const withRule = (where: unknown) =>
        createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" }, { ...testKey("k_caller000000", "http"), where } as CallerKey);
      const WIDER = "Your key is limited to some places, so every active key you import must be limited to the same places or fewer";

      it("round trip keeps where, a key without where exports null, and an old file imports as null", async () => {
        await seedUser("u_owner", "owner", "admin");
        await seedUser("u_ed", "ed", "editor");
        const rule = { ip: ["203.0.113.0/24"], host: ["admin.example.com"] };
        const a = await createKey(admin(), "ed", { where: rule });
        const b = await createKey(admin(), "ed");
        await env.DB.prepare("UPDATE keys SET refused_at = ? WHERE id = ?").bind(T0, a.info.id).run();

        const dump = await exportData(admin());
        expect(dump.keys.find((k) => k.id === a.info.id)).toMatchObject({ where: rule });
        expect(dump.keys.find((k) => k.id === b.info.id)).toMatchObject({ where: null });
        expect(JSON.stringify(dump)).not.toContain("refused");
        const stored = await whereRows();

        await freshSite();
        await seedUser("u_owner", "owner", "admin");
        await importData(owner(), { data: dump });
        expect(await whereRows()).toEqual(stored);
        expect({ ...(await exportData(admin())), exportedAt: "" }).toEqual({ ...dump, exportedAt: "" });

        // A file from before 0.32.0 has no where: every key imports as null.
        await freshSite();
        await seedUser("u_owner", "owner", "admin");
        const old = structuredClone(dump);
        for (const k of old.keys) delete (k as { where?: unknown }).where;
        await importData(owner(), { data: old });
        expect((await whereRows()).map((r) => r.where_rule)).toEqual([null, null]);
      });

      it("an invalid where is refused with its issues on keys[i].where, writing nothing", async () => {
        await seedUser("u_owner", "owner", "admin");
        const dump = emptyDump({
          users: [fileUser()],
          keys: keysOf(
            fileKey(1, "u_ann", { where: { ip: ["nope"], host: [] } }),
            fileKey(2, "u_ann", { where: "anywhere" }),
            fileKey(3, "u_ann", { where: { port: 1 } }),
            fileKey(4, "u_ann", { where: { host: ["admin.example.com"] } }),
          ),
        });
        expect(await issuesOf(importData(owner(), { data: dump }))).toEqual([
          "keys[0].where.ip[0]", "keys[0].where.host", "keys[1].where", "keys[2].where.port",
        ]);
        expect([await count("users"), await count("keys")]).toEqual([1, 0]);
      });

      it("an importer with a rule accepts keys inside it, refuses wider ones, and does not check revoked keys", async () => {
        await seedUser("u_owner", "owner", "admin");
        const caller = withRule({ ip: ["203.0.113.0/24"] });
        const file = (...keys: ReturnType<typeof fileKey>[]) => emptyDump({ users: [fileUser()], keys: keysOf(...keys) });
        const inside = { ip: ["203.0.113.8/29"], host: ["admin.example.com"] };

        const bad = file(
          fileKey(1, "u_ann", { where: { ip: ["198.51.100.0/24"] } }), // outside
          fileKey(2, "u_ann", { where: { host: ["admin.example.com"] } }), // no ip kind
          fileKey(3, "u_ann"), // no where (null, anywhere)
          fileKey(4, "u_ann", { where: null }),
          fileKey(5, "u_ann", { where: inside }), // fine
        );
        const e = await importData(caller, { data: bad }).then(() => null, (x) => x);
        expect(e).toMatchObject({ code: "validation_failed" });
        expect(e.issues).toEqual([
          { path: "keys[0].where", message: WIDER },
          { path: "keys[1].where", message: WIDER },
          { path: "keys[2].where", message: WIDER },
          { path: "keys[3].where", message: WIDER },
        ]);
        expect([await count("users"), await count("keys")]).toEqual([1, 0]);

        const good = file(
          fileKey(1, "u_ann", { where: inside }),
          fileKey(2, "u_ann", { where: { ip: ["203.0.113.0/24"] } }),
          fileKey(3, "u_ann", { where: { ip: ["198.51.100.0/24"] }, revokedAt: T0 }), // revoked: not checked
          fileKey(4, "u_ann", { revokedAt: T0 }), // revoked, anywhere
        );
        await importData(caller, { data: good });
        expect((await whereRows()).map((r) => r.where_rule && JSON.parse(r.where_rule))).toEqual([
          inside, { ip: ["203.0.113.0/24"] }, { ip: ["198.51.100.0/24"] }, null,
        ]);
      });

      it("an admin's own child key with an own rule (the parent has none) imports no active key wider than its own rule", async () => {
        await seedUser("u_owner", "owner", "admin");
        const child = createCtx(env, "https://cms.test", "admin", { id: "u_owner", name: "owner" }, {
          ...testKey("k_caller000000", "http"), where: null, ownWhere: { ip: ["203.0.113.0/24"] },
        } as CallerKey);
        const file = (...keys: ReturnType<typeof fileKey>[]) => emptyDump({ users: [fileUser()], keys: keysOf(...keys) });
        const e = await importData(child, {
          data: file(
            fileKey(1, "u_ann", { where: { ip: ["198.51.100.0/24"] } }), // outside its own rule
            fileKey(2, "u_ann"), // anywhere
            fileKey(3, "u_ann", { where: { ip: ["203.0.113.8/29"] } }), // inside
          ),
        }).then(() => null, (x) => x);
        expect(e).toMatchObject({ code: "validation_failed" });
        expect(e.issues).toEqual([{ path: "keys[0].where", message: WIDER }, { path: "keys[1].where", message: WIDER }]);
        expect([await count("users"), await count("keys")]).toEqual([1, 0]);
        await importData(child, { data: file(fileKey(3, "u_ann", { where: { ip: ["203.0.113.8/29"] } })) });
        expect(await count("keys")).toBe(1);
      });

      it("an importer without a rule imports any where", async () => {
        await seedUser("u_owner", "owner", "admin");
        await importData(withRule(null), { data: emptyDump({ users: [fileUser()], keys: keysOf(fileKey(1, "u_ann", { where: { host: ["a.example.com"] } }), fileKey(2, "u_ann")) }) });
        expect(await count("keys")).toBe(2);
      });
    });
  });

  describe("ledgers", () => {
    const at = "2026-12-19T00:00:00.000Z";
    const itemDef = { name: "items", fields: [{ name: "title", type: "text" }] };
    const stockDef = (min: number | null, max?: number, by = true) => ({
      name: "stock",
      fields: [
        { name: "item", type: "reference", collection: "items" },
        { name: "qty", type: "number", integer: true, balance: { ...(by ? { by: "item" } : {}), ...(min === null ? {} : { min }), ...(max === undefined ? {} : { max }) } },
      ],
    }) as never;
    const item = (n: number) => ({
      id: `e_aaaaaaaaaaa${n}`, collection: "items", slug: null, status: "published" as const, data: { title: `i${n}` },
      createdAt: at, updatedAt: at, publishedAt: at,
    });
    const stock = (n: number, data: Record<string, unknown>) => ({
      id: `e_bbbbbbbbbbb${n}`, collection: "stock", slug: null, status: "draft" as const, data,
      createdAt: at, updatedAt: at, publishedAt: null,
    });
    const dumpOf = (collection: unknown, lines: unknown[]) =>
      emptyDump({ collections: [itemDef, collection] as never, entries: [item(1), item(2), ...lines] as never });
    const refused = async (dump: ExportData, message: string) => {
      const before = await snapshot();
      await expect(importData(admin(), { data: dump })).rejects.toMatchObject({
        code: "conflict", message, hint: "Fix the lines of that group in the file, or the collection's balance, and import again.",
      });
      expect(await snapshot()).toEqual(before);
    };

    it("a ledger round-trips through export and import with the same balances", async () => {
      const { a, b } = await ledgerSite({ min: 0, max: 100 });
      await line(a, 10, { status: "published" });
      await line(a, -3);
      await line(b, 7);
      const gone = ((await (await line(b, -2)).json()) as { id: string }).id;
      expect((await api("DELETE", `/api/stock/${gone}`, { key: K })).status).toBe(204);
      expect([await sumOf(a), await sumOf(b), await sumOf(null)]).toEqual([7, 7, 14]);
      const dump = await exportData(owner());
      await resetSite(owner());
      await emptyTrash(owner());
      await importData(owner(), { data: dump });
      expect([await sumOf(a), await sumOf(b), await sumOf(null)]).toEqual([7, 7, 14]);
      expect((await api("GET", "/api/stock?balance=1", { key: K }).then((r) => r.json()) as { items: unknown[] }).items)
        .toEqual([{ item: a, qty: 7 }, { item: b, qty: 7 }]);
    });
    it("an import whose lines take a group out of range is refused, nothing written", async () => {
      const dump = dumpOf(stockDef(0), [stock(1, { item: "e_aaaaaaaaaaa1", qty: 1 }), stock(2, { item: "e_aaaaaaaaaaa1", qty: -3 })]);
      await refused(dump, 'Import refused: the balance of qty for item "e_aaaaaaaaaaa1" in stock would be -2 (below 0). Nothing was imported');
    });
    it("lines are judged by the end sum, not in file order", async () => {
      const dump = dumpOf(stockDef(0), [stock(1, { item: "e_aaaaaaaaaaa1", qty: -3 }), stock(2, { item: "e_aaaaaaaaaaa1", qty: 5 })]);
      expect(await importData(admin(), { data: dump })).toEqual({ collections: 2, entries: 4, media: 0 });
    });
    it("a group above max is refused", async () => {
      const dump = dumpOf(stockDef(null, 5), [stock(1, { item: "e_aaaaaaaaaaa1", qty: 4 }), stock(2, { item: "e_aaaaaaaaaaa1", qty: 4 })]);
      await refused(dump, 'Import refused: the balance of qty for item "e_aaaaaaaaaaa1" in stock would be 8 (above 5). Nothing was imported');
    });
    it("a ledger without by is one group", async () => {
      const dump = dumpOf(stockDef(0, undefined, false), [stock(1, { qty: 1 }), stock(2, { qty: -3 })]);
      await refused(dump, "Import refused: the balance of qty in stock would be -2 (below 0). Nothing was imported");
    });
    it("names the group whose first line comes first in the file", async () => {
      const dump = dumpOf(stockDef(0), [
        stock(1, { item: "e_aaaaaaaaaaa2", qty: 1 }), stock(2, { item: "e_aaaaaaaaaaa1", qty: -1 }), stock(3, { item: "e_aaaaaaaaaaa2", qty: -5 }),
      ]);
      await refused(dump, 'Import refused: the balance of qty for item "e_aaaaaaaaaaa2" in stock would be -4 (below 0). Nothing was imported');
    });
    it("a group with only lines inside the range does not count against another", async () => {
      const dump = dumpOf(stockDef(0), [stock(1, { item: "e_aaaaaaaaaaa1", qty: 2 }), stock(2, { item: "e_aaaaaaaaaaa2", qty: 0 })]);
      expect(await importData(admin(), { data: dump })).toEqual({ collections: 2, entries: 4, media: 0 });
    });
    it("a line in the trash is not in the file, so it does not count", async () => {
      const { a } = await ledgerSite({ min: 0 });
      await line(a, 5);
      const trashed = ((await (await line(a, -4)).json()) as { id: string }).id;
      await api("DELETE", `/api/stock/${trashed}`, { key: K });
      const dump = await exportData(owner());
      expect(dump.entries.filter((e) => e.collection === "stock").map((e) => e.data.qty)).toEqual([5]);
      await resetSite(owner());
      await emptyTrash(owner());
      await importData(owner(), { data: dump });
      expect(await sumOf(a)).toBe(5);
    });
    it("a line with qty and no item is an import issue", async () => {
      const dump = dumpOf(stockDef(0), [stock(1, { item: "e_aaaaaaaaaaa1", qty: 1 }), stock(2, { qty: 1 })]);
      const before = await snapshot();
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["entries[3].data.item"]);
      expect(await snapshot()).toEqual(before);
    });
    it("a refused import leaves nothing in the bucket", async () => {
      await env.MEDIA.put("media/m_aaaaaaaaaaa5", fixtures.png);
      const dump = dumpOf(stockDef(0), [stock(1, { item: "e_aaaaaaaaaaa1", qty: -1 })]);
      dump.media = [{
        id: "m_aaaaaaaaaaa5", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "", createdAt: at, private: false, url: "x",
      }];
      await expect(importData(admin(), { data: dump })).rejects.toMatchObject({ code: "conflict" });
      expect((await env.MEDIA.list({ prefix: "media/" })).objects).toEqual([]);
    });
  });
  describe("validation (nothing is written)", () => {
    it("a broken reference gives validation_failed without writing anything; the path looks like entries[i].data.cover", async () => {
      const dump = emptyDump({
        collections: [{ ...newsDef, fields: [...newsDef.fields] }],
        entries: [{
          id: "e_zzzzzzzzzzzz", collection: "news", slug: null, status: "draft", data: { title: "x", cover: "m_000000000000", related: "e_000000000000" },
          createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", publishedAt: null,
        }],
      });
      const before = await snapshot();
      const spy = mockPng();
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["entries[0].data.cover", "entries[0].data.related"]);
      expect(await snapshot()).toEqual(before);
      expect(spy).not.toHaveBeenCalled();
    });
    it("entries in the import can be referenced, also in a collection that comes later; one in another collection cannot", async () => {
      const entry = (id: string, collection: string, data: Record<string, unknown>) => ({
        id, collection, slug: null, status: "draft" as const, data,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", publishedAt: null,
      });
      const dump = (author: string) => emptyDump({
        collections: [
          { name: "blog", fields: [{ name: "author", type: "reference", collection: "people" }] },
          { name: "people", fields: [{ name: "name", type: "text" }] },
        ],
        entries: [
          entry("e_aaaaaaaaaaaa", "blog", { author }), entry("e_aaaaaaaaaaab", "blog", {}), entry("e_aaaaaaaaaaac", "people", { name: "Ann" }),
        ],
      });
      expect(await issuesOf(importData(admin(), { data: dump("e_aaaaaaaaaaab") }))).toEqual(["entries[0].data.author"]); // a blog entry, not one of people
      expect(await importData(admin(), { data: dump("e_aaaaaaaaaaac") })).toEqual({ collections: 2, entries: 3, media: 0 });
      expect((await getEntryRecord(admin(), "blog", "e_aaaaaaaaaaaa")).data).toEqual({ author: "e_aaaaaaaaaaac" });
    });
    it("a reference field whose collection is not in the import is rejected", async () => {
      const dump = emptyDump({ collections: [{ name: "blog", fields: [{ name: "ref", type: "reference", collection: "news" }] }] });
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["collections[0].fields[0].collection"]);
    });
    it("problems in the structure, collection definitions, entries and media are reported together", async () => {
      const dump = emptyDump({
        collections: [
          { name: "ok", fields: [{ name: "a", type: "text" }] },
          { name: "bad", fields: [{ name: "t", type: "text" }, { name: "s", type: "select" }] },
          { name: "ok", fields: [] },
        ] as never,
        entries: [
          { id: "nope", collection: "ok", slug: "Bad Slug", status: "live", data: {}, createdAt: "x", updatedAt: "y", publishedAt: null },
          { id: "e_aaaaaaaaaaaa", collection: "missing", slug: null, status: "draft", data: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null },
          { id: "e_bbbbbbbbbbbb", collection: "ok", slug: null, status: "published", data: { zz: 1, a: 3 }, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null },
        ] as never,
        media: [{ id: "bad", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "", createdAt: "2026-01-01", url: "ftp://x" }] as never,
      });
      const before = await snapshot();
      const paths = await issuesOf(importData(admin(), { data: dump }));
      expect(paths).toEqual(expect.arrayContaining([
        "collections[1].fields[1].options", "collections[2].name",
        "entries[0].id", "entries[0].slug", "entries[0].status", "entries[0].createdAt",
        "entries[1].collection", "entries[2].data.zz", "entries[2].data.a",
        "media[0].id",
      ]));
      expect(paths).not.toContain("media[0].url"); // the url of a payload is never read
      expect(await snapshot()).toEqual(before);
    });
    it("required is not enforced on import (it may be missing even when published), but types are validated", async () => {
      const col = { name: "n", fields: [{ name: "title", type: "text", required: true }] };
      const mk = (data: unknown) => emptyDump({
        collections: [col] as never,
        entries: [{ id: "e_aaaaaaaaaaaa", collection: "n", slug: null, status: "published", data, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null }] as never,
      });
      expect(await issuesOf(importData(admin(), { data: mk({ title: 1 }) }))).toEqual(["entries[0].data.title"]);
      await importData(admin(), { data: mk({}) });
    });
    it("a missing format / version / array gives validation_failed", async () => {
      const paths = await issuesOf(importData(admin(), { data: { format: "x", version: 2 } as never }));
      expect(paths).toEqual(["format", "version", "collections", "entries", "media"]);
      expect(await issuesOf(importData(admin(), { data: null as never }))).toEqual(["data"]);
    });
    it("two entries with the same slug in one collection give an issue at entries[i].slug", async () => {
      const e = (id: string) => ({ id, collection: "news", slug: "same", status: "draft", data: { title: "t" }, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null });
      const dump = emptyDump({ collections: [{ ...newsDef, fields: [...newsDef.fields] }], entries: [e("e_aaaaaaaaaaaa"), e("e_aaaaaaaaaaab")] as never });
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["entries[1].slug"]);
    });
    it("an import that would put 2 or more entries in a single collection is not allowed", async () => {
      const col = { name: "site", kind: "single", fields: [] };
      const e = (id: string) => ({ id, collection: "site", slug: null, status: "draft", data: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null });
      const dump = emptyDump({ collections: [col] as never, entries: [e("e_aaaaaaaaaaaa"), e("e_aaaaaaaaaaab")] as never });
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["entries[1]"]);
    });
    it("if a media file is not uploaded, nothing is written to D1 (the path is media[i])", async () => {
      await seed();
      const dump = await exportData(admin());
      await resetSite(admin());
      await emptyTrash(admin());
      await putFiles(dump);
      dump.media.push({ ...dump.media[0], id: "m_aaaaaaaaaaab", url: "https://example.com/missing.png" });
      const before = await snapshot();
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["media[1]"]);
      expect(await snapshot()).toEqual(before);
    });
    it("if the import fails, the R2 objects of every media id in it are deleted: the files uploaded ahead of it", async () => {
      await seed();
      const dump = await exportData(admin());
      await resetSite(admin());
      await emptyTrash(admin());
      await env.MEDIA.put("media/m_aaaaaaaaaaa1", fixtures.png); // uploaded ahead of the import (femtocms import does this), no row yet
      await env.MEDIA.put("media/m_aaaaaaaaaaa9", fixtures.gif);
      const base = dump.media[0];
      dump.media = [
        { ...base, id: "m_aaaaaaaaaaa1" },
        { ...base, id: "m_aaaaaaaaaaa9" },
        { ...base, id: "m_aaaaaaaaaaa2" }, // never uploaded: fails the import
      ];
      dump.entries = [];
      expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["media[2]"]);
      expect((await env.MEDIA.list({ prefix: "media/" })).objects).toEqual([]);
    });
    it("a refused import (not empty) leaves the existing files alone", async () => {
      const { media } = await seed();
      const dump = await exportData(admin());
      await expect(importData(admin(), { data: dump })).rejects.toMatchObject({ code: "conflict" });
      expect((await env.MEDIA.list({ prefix: "media/" })).objects.map((o) => o.key)).toEqual([`media/${media.id}`]);
    });
    describe("a failed import leaves nothing in the bucket, so reset + trash empty (destroy) can empty it", () => {
      const failAfterUpload = async (failure: "validation" | "batch") => {
        const dump = emptyDump({
          collections: [{ name: "n", fields: [{ name: "title", type: "text" }] }],
          entries: failure === "validation"
            ? [{ id: "bad", collection: "n", slug: null, status: "draft", data: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedAt: null }] as never
            : [],
          media: [{
            id: "m_aaaaaaaaaaa4", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "",
            createdAt: "2026-01-01T00:00:00.000Z",
          }] as never,
        });
        await env.MEDIA.put("media/m_aaaaaaaaaaa4", fixtures.png); // what the CLI's PUT leaves
        const ctx = admin();
        const db = failure === "batch"
          ? new Proxy(ctx.db, { get(t, p) {
            if (p === "batch") return async () => { throw new Error("D1_ERROR: simulated"); };
            const v = Reflect.get(t, p) as unknown;
            return typeof v === "function" ? v.bind(t) : v;
          } })
          : ctx.db;
        await expect(importData({ ...ctx, db }, { data: dump })).rejects.toThrow();
        await resetSite(admin());
        await emptyTrash(admin());
        expect((await env.MEDIA.list({ prefix: "media/" })).objects).toEqual([]);
      };
      it("validation fails", () => failAfterUpload("validation"));
      it("the D1 batch fails", () => failAfterUpload("batch"));
    });
    it("even if the last D1 write fails, the uploaded R2 objects are deleted", async () => {
      const ctx = admin();
      const db = new Proxy(ctx.db, { get(t, p) {
        if (p === "batch") return async () => { throw new Error("D1_ERROR: simulated"); };
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      } });
      await env.MEDIA.put("media/m_aaaaaaaaaaa3", fixtures.png);
      const dump = emptyDump({ media: [{
        id: "m_aaaaaaaaaaa3", filename: "a.png", mimeType: "image/png", size: 1, width: null, height: null, alt: "",
        createdAt: "2026-01-01T00:00:00.000Z", private: false, url: "https://example.com/a.png",
      }] });
      await expect(importData({ ...ctx, db }, { data: dump })).rejects.toThrow("simulated");
      expect((await env.MEDIA.list({ prefix: "media/" })).objects).toEqual([]);
    });
    it("not allowed except for admin", async () => {
      await expect(importData(reader(), { data: emptyDump() })).rejects.toMatchObject({ code: "forbidden" });
    });
  });
});

describe("resetSite", () => {
  it("aborts every unfinished upload session and removes it, so usage and destroy see an empty site", async () => {
    const parts: { key: string; uploadId: string; etag: string }[] = [];
    for (const name of ["a.bin", "b.bin"]) {
      const s = await startUpload(admin(), { filename: name, size: 10 });
      await putPart(admin(), s.uploadId, 1, new Response(new Uint8Array(10)).body!, 10);
      const row = await env.DB.prepare("SELECT r2_key, r2_upload_id, parts FROM media_uploads WHERE id = ?").bind(s.uploadId)
        .first<{ r2_key: string; r2_upload_id: string; parts: string }>();
      parts.push({ key: row!.r2_key, uploadId: row!.r2_upload_id, etag: JSON.parse(row!.parts)[0].etag });
    }
    // One R2 upload is already gone: reset still goes through.
    await env.MEDIA.resumeMultipartUpload(parts[1].key, parts[1].uploadId).abort();
    await resetSite(admin());
    expect(await count("media_uploads")).toBe(0);
    // Aborted: completing it with its stored part is refused, and no object appears.
    const { key, uploadId, etag } = parts[0];
    await expect(env.MEDIA.resumeMultipartUpload(key, uploadId).complete([{ partNumber: 1, etag }])).rejects.toThrow();
    expect(await env.MEDIA.head(key)).toBeNull();
  });
  it("reset needs no confirmation (the trash is the undo); a manager cannot reset", async () => {
    await seed();
    await expect(resetSite(userCtx("manager", "u_mika", "mika"))).rejects.toMatchObject({ code: "forbidden", hint: "Ask an admin to do this." });
    expect(await listTrash(admin())).toEqual([]);
    expect(await resetSite(admin())).toEqual({ trashed: 2 });
    expect(await listTrash(admin())).toHaveLength(2);
  });
  it("only moves everything to the trash; the count matches listTrash, and restore brings it back", async () => {
    const { media, entry } = await seed();
    expect(await resetSite(admin())).toEqual({ trashed: 2 });
    const trash = await listTrash(admin());
    expect(trash.map((t) => t.type).sort()).toEqual(["collection", "media"]);
    expect(await exportData(admin())).toMatchObject({ collections: [], entries: [], media: [] });
    expect(await count("entries")).toBe(2); // nothing deleted
    for (const t of trash) await restoreFromTrash(admin(), t.id);
    expect((await getEntryRecord(admin(), "news", entry.id)).status).toBe("published");
    expect((await exportData(admin())).media.map((m) => m.id)).toEqual([media.id]);
  });
  it("items already in the trash are not counted", async () => {
    await seed();
    await createCollection(admin(), { name: "old", fields: [] });
    await trashCollection(admin(), "old");
    expect(await resetSite(admin())).toEqual({ trashed: 2 });
    expect(await resetSite(admin())).toEqual({ trashed: 0 });
  });
  it("not allowed except for admin", async () => {
    await expect(resetSite(reader())).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("former slugs in export and import", () => {
  const def = { name: "posts", kind: "list", public: true, fields: [{ name: "title", type: "text" }] };

  it("export lists an entry's former slugs newest first (none: no field); import restores them", async () => {
    await createCollection(admin(), def);
    const e = await createEntry(admin(), "posts", { slug: "one", data: { title: "T" }, status: "published" });
    await updateEntry(admin(), "posts", e.id, { slug: "two" });
    await updateEntry(admin(), "posts", e.id, { slug: "three" });
    const plain = await createEntry(admin(), "posts", { slug: "p", data: { title: "P" } });
    const dump = await exportData(admin());
    expect(dump.entries.find((x) => x.id === e.id)!.formerSlugs).toEqual(["two", "one"]);
    expect(dump.entries.find((x) => x.id === plain.id)).not.toHaveProperty("formerSlugs");
    await resetSite(admin());
    await emptyTrash(admin());
    await importData(admin(), { data: dump });
    expect((await getEntryRecord(admin(), "posts", "one")).slug).toBe("three");
    expect((await getEntryRecord(admin(), "posts", "two")).id).toBe(e.id);
  });

  it("import skips a former slug that is another entry's current slug, and later duplicates", async () => {
    const entry = (id: string, slug: string, formerSlugs: string[]) => ({
      id, collection: "posts", slug, status: "published" as const, data: { title: id }, formerSlugs,
      createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z", publishedAt: "2026-11-26T00:00:00.000Z",
    });
    await importData(admin(), { data: emptyDump({
      collections: [def as never],
      entries: [entry("e_aaaaaaaaaaaa", "a", ["b", "x"]), entry("e_bbbbbbbbbbbb", "b", ["x", "y"])] as never,
    }) });
    const rows = (await env.DB.prepare("SELECT slug, entry_id FROM entry_former_slugs ORDER BY slug").all()).results;
    expect(rows).toEqual([{ slug: "x", entry_id: "e_aaaaaaaaaaaa" }, { slug: "y", entry_id: "e_bbbbbbbbbbbb" }]);
  });

  it("formerSlugs must be an array of valid slugs", async () => {
    const bad = (formerSlugs: unknown) => emptyDump({
      collections: [def as never],
      entries: [{ id: "e_aaaaaaaaaaaa", collection: "posts", slug: "a", status: "draft", data: {}, formerSlugs,
        createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z", publishedAt: null }] as never,
    });
    expect(await issuesOf(importData(admin(), { data: bad("x") }))).toEqual(["entries[0].formerSlugs"]);
    expect(await issuesOf(importData(admin(), { data: bad(["Not OK"]) }))).toEqual(["entries[0].formerSlugs[0]"]);
  });
});

describe("large files in export and import", () => {
  const K = "fcms_" + "a".repeat(32);
  const put = (id: string, body: BodyInit | null, query = "filename=clip.mp4", headers: Record<string, string> = {}) =>
    SELF.fetch(`https://cms.test/api/media/${id}?${query}`, { method: "PUT", headers: { Authorization: `Bearer ${K}`, ...headers }, body });

  it("PUT /api/media/<id> accepts a 25 MiB raw body on an empty site", async () => {
    await withOwner();
    const size = 25 * 1024 * 1024; // above the 20 MB cap of the buffered inputs
    const res = await put("m_0123456789ab", new Uint8Array(size));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "m_0123456789ab" });
    const stored = await env.MEDIA.head("media/m_0123456789ab");
    expect(stored?.size).toBe(size);
    expect(stored?.httpMetadata?.contentType).toBe("video/mp4"); // from the file name, like the other raw uploads
  });

  it("import stores the md5 R2 reports for each file (PUT /api/media/<id> then POST /api/import); an import session's file has none", async () => {
    await withOwner();
    expect((await put("m_aaaaaaaaaaa1", fixtures.png, "filename=a.png")).status).toBe(200);
    const s = await startUpload(admin(), { filename: "b.png", size: fixtures.png.length, importId: "m_aaaaaaaaaaa2" });
    await putPart(admin(), s.uploadId, 1, new Response(fixtures.png).body!, fixtures.png.length);
    await completeUpload(admin(), s.uploadId);
    const media = (id: string, filename: string) => ({ id, filename, mimeType: "image/png", width: 1, height: 1, alt: "", createdAt: "2026-11-26T00:00:00.000Z" });
    const res = await SELF.fetch("https://cms.test/api/import", {
      method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json" },
      body: JSON.stringify({ data: emptyDump({ media: [media("m_aaaaaaaaaaa1", "a.png"), media("m_aaaaaaaaaaa2", "b.png")] as never }) }),
    });
    expect(res.status).toBe(200);
    expect((await env.DB.prepare("SELECT media_id, md5 FROM media_versions ORDER BY media_id").all()).results).toEqual([
      { media_id: "m_aaaaaaaaaaa1", md5: await md5(fixtures.png) }, { media_id: "m_aaaaaaaaaaa2", md5: null },
    ]);
    // An imported file is found by a later upload of the same bytes.
    const again = await SELF.fetch("https://cms.test/api/media?filename=x.png", { method: "POST", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: "m_aaaaaaaaaaa1", existing: true });
  });

  it("PUT /api/media/<id> needs the Content-Length of the body and an admin, and stores nothing otherwise", async () => {
    await withOwner();
    const chunked = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(4)); c.close(); } });
    const noLength = await SELF.fetch("https://cms.test/api/media/m_0123456789ab?filename=a.bin", {
      method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: chunked, duplex: "half",
    } as RequestInit);
    expect(noLength.status).toBe(400);
    expect(await env.MEDIA.head("media/m_0123456789ab")).toBeNull();
    const editor = await userKey("editor", "ed");
    const res = await SELF.fetch("https://cms.test/api/media/m_0123456789ab?filename=a.bin", {
      method: "PUT", headers: { Authorization: `Bearer ${editor}` }, body: new Uint8Array(4),
    });
    expect(res.status).toBe(403);
    expect(await env.MEDIA.head("media/m_0123456789ab")).toBeNull();
  });

  it("export lists only the current version of a replaced file", async () => {
    const m = await uploadMedia(admin(), { bytes: new TextEncoder().encode("one"), filename: "menu.pdf", alt: "メニュー" });
    await replaceMedia(admin(), m.id, { bytes: new TextEncoder().encode("second file"), filename: "menu-2.pdf" });
    const dump = await exportData(admin());
    expect(dump.media).toEqual([{
      id: m.id, filename: "menu-2.pdf", mimeType: "application/pdf", size: 11, width: null, height: null, alt: "メニュー",
      createdAt: m.createdAt, private: false, url: `https://cms.test/media/${m.id}/menu-2.pdf?v=2`, createdBy: null, formUpload: false,
    }]);
    expect(JSON.stringify(dump)).not.toContain("?v=1");
  });

  it("import of a replaced file creates version 1 with the current bytes", async () => {
    const m = await uploadMedia(admin(), { bytes: new TextEncoder().encode("one"), filename: "menu.pdf" });
    await replaceMedia(admin(), m.id, { bytes: new TextEncoder().encode("second file"), filename: "menu-2.pdf" });
    const dump = await exportData(admin());
    const current = await (await env.MEDIA.get((await env.DB.prepare("SELECT r2_key FROM media_versions WHERE media_id = ? AND version = 2").bind(m.id).first<{ r2_key: string }>())!.r2_key))!.text();
    await resetSite(admin());
    await emptyTrash(admin());
    await env.DB.prepare("DELETE FROM media_versions").run();
    await env.DB.prepare("DELETE FROM media").run();
    let cursor: string | undefined;
    do {
      const page = await env.MEDIA.list({ cursor });
      if (page.objects.length) await env.MEDIA.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await env.MEDIA.put(`media/${m.id}`, current); // what the CLI uploads: the file the export url pointed at
    expect(await importData(admin(), { data: dump })).toEqual({ collections: 0, entries: 0, media: 1 });
    expect((await env.DB.prepare("SELECT version, r2_key, filename, size FROM media_versions WHERE media_id = ?").bind(m.id).all()).results).toEqual([
      { version: 1, r2_key: `media/${m.id}`, filename: "menu-2.pdf", size: 11 },
    ]);
    const res = await SELF.fetch(`https://cms.test/media/${m.id}/menu-2.pdf?v=1`);
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe("second file"); // decoded by hand: .text() warns on a PDF
    expect((await exportData(admin())).media[0]).toMatchObject({ id: m.id, filename: "menu-2.pdf", size: 11, url: `https://cms.test/media/${m.id}/menu-2.pdf?v=1` });
  });
});

describe("the private mark in export and import", () => {
  it("the mark travels through export and import", async () => {
    const s = await privateSite();
    const dump = await exportData(owner());
    expect(dump.media.find((m) => m.id === s.cv)).toMatchObject({ private: "applications", url: expect.stringMatching(/\?v=1$/) });
    expect(dump.media.find((m) => m.id === s.pub)).toMatchObject({ private: false });
    const files = await Promise.all(dump.media.map(async (m) => (await env.MEDIA.get(`media/${m.id}`))!.arrayBuffer()));
    await resetSite(owner());
    await emptyTrash(owner());
    await Promise.all(dump.media.map((m, i) => env.MEDIA.put(`media/${m.id}`, files[i]!)));
    await importData(owner(), { data: dump });
    const marks = (await env.DB.prepare("SELECT id, collection FROM media").all<{ id: string; collection: string | null }>()).results;
    expect(Object.fromEntries(marks.map((r) => [r.id, r.collection]))).toEqual({ [s.cv]: "applications", [s.photo]: "applications", [s.pub]: null, [s.quotePdf]: "quotes" });
    expect((await exportData(owner())).media).toEqual(dump.media);
  });
  it("an export without the mark (older ones) imports public; a mark that is neither false nor a collection name is refused", async () => {
    const { media } = await seed();
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    await putFiles(dump);
    const bad = structuredClone(dump);
    (bad.media[0] as { private: unknown }).private = true;
    const e = await importData(admin(), { data: bad }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "validation_failed" });
    expect(e.issues).toEqual([expect.objectContaining({ path: "media[0].private", message: "private is false (a public file) or the name of the collection the file belongs to" })]);
    expect(await count("media")).toBe(0);
    await putFiles(dump); // a failed import removes the files it was given
    const old = structuredClone(dump);
    delete (old.media[0] as { private?: false | string }).private;
    await importData(admin(), { data: old });
    expect((await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(media.id).first<{ collection: string | null }>())!.collection).toBeNull();
  });
});

describe("the collection of a private file in export and import", () => {
  it("export writes private as false or the collection, leaves out a trashed collection's files, and drops another collection's file from an entry", async () => {
    const s = await privateSite();
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.pdf', ?) WHERE id = ?").bind(s.cv, s.quote).run(); // a stale hold
    const out = await exportData(ctxOf("owner"));
    const byId = new Map(out.media.map((m) => [m.id, m]));
    expect(byId.get(s.cv)!.private).toBe("applications");
    expect(byId.get(s.pub)!.private).toBe(false);
    expect(out.entries.find((e) => e.id === s.quote)!.data.pdf).toBeUndefined();
    expect(out.dropped).toContainEqual({ collection: "quotes", entry: s.quote, path: "data.pdf", message: "media is private to another collection" });
    expect(out.entries.find((e) => e.id === s.app)!.data.cv).toBe(s.cv); // its own collection's file stays
    await trashCollection(ctxOf("owner"), "quotes");
    expect((await exportData(ctxOf("owner"))).media.map((m) => m.id)).not.toContain(s.quotePdf);
  });

  it("import refuses a collection named true or false, naming the path", async () => {
    for (const name of ["true", "false"]) {
      const e = await importData(admin(), { data: emptyDump({ collections: [{ name, kind: "list", public: false, fields: [] }] } as Partial<ExportData>) }).then(() => null, (x) => x);
      expect((e as { issues: { path: string; message: string }[] }).issues).toEqual([expect.objectContaining({ path: "collections[0].name", message: `"${name}" is a reserved name and cannot be used` })]);
    }
  });

  it("import refuses a private that is not false or a non-public collection of the file", async () => {
    const collections = [{ name: "apps", kind: "list", public: false, fields: [] }, { name: "board", kind: "list", public: true, fields: [] }];
    const item = (p: unknown) => ({
      id: "m_000000000001", filename: "a.pdf", mimeType: "application/pdf", size: 1, width: null, height: null, alt: "",
      createdAt: "2026-11-26T00:00:00.000Z", url: "https://old.test/media/m_000000000001/a.pdf?v=1", private: p,
    });
    const messages = async (p: unknown) => {
      const e = await importData(admin(), { data: emptyDump({ collections, media: [item(p)] } as Partial<ExportData>) }).then(() => null, (x) => x);
      return e === null ? [] : (e as { issues: { path: string; message: string }[] }).issues.filter((i) => i.path === "media[0].private").map((i) => i.message);
    };
    expect(await messages(true)).toEqual(["private is false (a public file) or the name of the collection the file belongs to"]);
    expect(await messages("nope")).toEqual(['There is no collection "nope" in the file']);
    expect(await messages("")).toEqual(['There is no collection "" in the file']);
    expect(await messages("board")).toEqual(['Collection "board" is public, so it cannot own private files']);
    expect(await messages("apps")).toEqual([]); // last: it may import
  });

  it("import refuses an entry that holds a file private to another collection, and takes a public one and its own collection's", async () => {
    const s = await privateSite();
    const dump = await exportData(owner());
    const files = await Promise.all(dump.media.map(async (m) => (await env.MEDIA.get(`media/${m.id}`))!.arrayBuffer()));
    await resetSite(owner());
    await emptyTrash(owner());
    const put = () => Promise.all(dump.media.map((m, i) => env.MEDIA.put(`media/${m.id}`, files[i]!)));
    await put();
    const bad = structuredClone(dump);
    bad.entries.find((e) => e.id === s.quote)!.data.pdf = s.cv; // private to applications, held by a quote
    const e = await importData(owner(), { data: bad }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "validation_failed" });
    expect(e.issues).toEqual([expect.objectContaining({
      path: `entries[${bad.entries.findIndex((x) => x.id === s.quote)}].data.pdf`,
      message: "media not found (not in the import, or private to another collection)",
    })]);
    expect(await count("media")).toBe(0);
    await put(); // a failed import removes the files it was given
    await importData(owner(), { data: dump }); // public (news) and own collection's (applications, quotes) files import
    expect((await exportData(owner())).entries).toEqual(dump.entries);
  });
});

describe("the uploader and the form-upload mark in export and import", () => {
  type Row = { id: string; created_by: string | null; form_upload: number; collection: string | null };
  const rows = async () => Object.fromEntries(
    (await env.DB.prepare("SELECT id, created_by, form_upload, collection FROM media").all<Row>()).results.map((r) => [r.id, r]),
  );
  /** Empties the site as owner and puts back the dump's files (their bytes read before the reset). */
  async function emptied(dump: ExportData) {
    const files = await Promise.all(dump.media.map(async (m) => (await env.MEDIA.get(`media/${m.id}`))!.arrayBuffer()));
    await resetSite(owner());
    await emptyTrash(owner());
    const put = () => Promise.all(dump.media.map((m, i) => env.MEDIA.put(`media/${m.id}`, files[i]!)));
    await put();
    return put; // again after a refused import, which removes the files it was given
  }

  it("both travel through export and import: the scoped editor opens its collection's private files, and an unused form upload is swept", async () => {
    const s = await privateSite();
    const mine = await uploadAs("u_sae", { private: "applications", filename: "sae.png" }); // scoped editor's own, unused
    const orphan = await uploadAs("u_sam", { private: "applications", form: true, hoursAgo: 2, filename: "orphan.pdf" });
    const madePublic = await uploadAs("u_sam", { form: true, hoursAgo: 2, filename: "public.png" }); // a form upload made public
    const dump = await exportData(owner());
    const byId = Object.fromEntries(dump.media.map((m) => [m.id, m]));
    expect(byId[s.cv]).toMatchObject({ createdBy: "u_owner", formUpload: false });
    expect(byId[mine]).toMatchObject({ createdBy: "u_sae", formUpload: false, private: "applications" });
    expect(byId[orphan]).toMatchObject({ createdBy: "u_sam", formUpload: true, private: "applications" });
    // Public: ordinary media for good (a public file cannot be made private again), so no mark.
    expect(byId[madePublic]).toMatchObject({ createdBy: "u_sam", formUpload: false, private: false });

    await emptied(dump);
    await importData(owner(), { data: dump });
    const after = await rows();
    expect(after[mine]).toMatchObject({ created_by: "u_sae", form_upload: 0, collection: "applications" });
    expect(after[orphan]).toMatchObject({ created_by: "u_sam", form_upload: 1, collection: "applications" });
    expect(after[madePublic]).toMatchObject({ created_by: "u_sam", form_upload: 0, collection: null });
    expect(after[s.cv]).toMatchObject({ created_by: "u_owner" });
    expect((await exportData(owner())).media).toEqual(dump.media);

    expect(await findOpenMedia(ctxOf("sae"), mine)).toMatchObject({ id: mine });
    expect(await findOpenMedia(ctxOf("sae"), s.photo)).toMatchObject({ id: s.photo }); // private to applications, in sae's scope
    expect(await findOpenMedia(ctxOf("sae"), s.quotePdf)).toBeNull(); // private to quotes, outside it
    // The imported createdAt is kept, so the orphan is over an hour old and the sweep takes it; the public one is pruned instead.
    const pruned = await pruneMedia(owner(), { apply: true });
    expect(pruned.swept).toEqual([orphan]);
    expect((await rows())[orphan]).toBeUndefined();
    expect(await env.MEDIA.head(`media/${orphan}`)).toBeNull();
    expect(pruned.items.map((i) => i.id)).toContain(madePublic);
  });

  it("an export without them (older ones) imports with no uploader and no form upload", async () => {
    await privateSite();
    await uploadAs("u_sam", { private: "applications", form: true, hoursAgo: 2 });
    const dump = await exportData(owner());
    await emptied(dump);
    const old = structuredClone(dump);
    for (const m of old.media) {
      delete (m as { createdBy?: unknown }).createdBy;
      delete (m as { formUpload?: unknown }).formUpload;
    }
    await importData(owner(), { data: old });
    expect(Object.values(await rows()).map((r) => [r.created_by, r.form_upload])).toEqual(dump.media.map(() => [null, 0]));
    expect((await pruneMedia(owner(), { apply: true })).swept).toEqual([]);
  });

  it("refuses a mark that is not a boolean, a mark on a public file, and an uploader that is not a user of the file or the site; nothing is written", async () => {
    const s = await privateSite();
    const dump = await exportData(owner());
    const put = await emptied(dump);
    const i = (id: string) => dump.media.findIndex((m) => m.id === id);
    const bad = structuredClone(dump) as unknown as { media: Record<string, unknown>[] };
    bad.media[i(s.cv)]!.formUpload = "yes";
    bad.media[i(s.pub)]!.formUpload = true;
    bad.media[i(s.photo)]!.createdBy = "u_nobody";
    bad.media[i(s.quotePdf)]!.createdBy = 5;
    const e = await importData(owner(), { data: bad as unknown as ExportData }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "validation_failed" });
    expect(e.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: `media[${i(s.cv)}].formUpload`, message: "formUpload must be true or false" }),
      expect.objectContaining({ path: `media[${i(s.pub)}].formUpload`, message: "Only a private file can be a form upload: a form upload made public is ordinary media" }),
      expect.objectContaining({ path: `media[${i(s.photo)}].createdBy`, message: 'User "u_nobody" is neither in the file nor on this site' }),
      expect.objectContaining({ path: `media[${i(s.quotePdf)}].createdBy`, message: "createdBy must be a user id, or null" }),
    ]));
    expect(e.issues).toHaveLength(4);
    expect(await count("media")).toBe(0);

    // A user that is only in the file is fine as the uploader.
    await put();
    const fileOnly = structuredClone(dump);
    fileOnly.users.push({ id: "u_newbie", name: "newbie", roles: { quotes: "editor" }, canInvite: false, invitedBy: null, createdAt: "2026-12-01T00:00:00.000Z", removedAt: null });
    (fileOnly.media[i(s.photo)] as { createdBy?: string | null }).createdBy = "u_newbie";
    await importData(owner(), { data: fileOnly });
    expect((await rows())[s.photo]).toMatchObject({ created_by: "u_newbie" });
  });
});

describe("restricted in an export file", () => {
  const hr = { name: "hr-files", public: false, restricted: true, fields: [{ name: "title", type: "text" as const }] };
  it("export and import carry restricted", async () => {
    await createCollection(admin(), hr);
    await createCollection(admin(), { name: "plain", fields: [] });
    const dump = await exportData(admin());
    expect(dump.version).toBe(1);
    expect(dump.collections.map((c) => [c.name, c.restricted])).toEqual([["hr-files", true], ["plain", false]]);
    await resetSite(admin());
    await emptyTrash(admin());
    await importData(admin(), { data: dump });
    expect((await getCollection(admin(), "hr-files")).restricted).toBe(true);
    expect((await getCollection(admin(), "plain")).restricted).toBe(false);
  });
  it("an import file without restricted (0.36.x and earlier) imports as false", async () => {
    const { restricted: _r, ...old } = hr;
    await importData(admin(), { data: emptyDump({ collections: [old] }) });
    expect((await getCollection(admin(), "hr-files")).restricted).toBe(false);
  });
  it("anything but a boolean is validation_failed on collections[i].restricted", async () => {
    for (const bad of [1, 0, "true", null]) {
      expect(await issuesOf(importData(admin(), { data: emptyDump({ collections: [{ ...hr, restricted: bad }] as never }) }))).toEqual(["collections[0].restricted"]);
    }
    expect(await count("collections")).toBe(0);
  });
});
