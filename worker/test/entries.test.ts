import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { createCollection, getCollection, updateCollection } from "../src/core/collections";
import {
  createEntry, getEntryRecord, getSingle, listEntryRecords, publishEntry, putSingle, requestReview, unpublishEntry, updateEntry,
} from "../src/core/entries";
import { createKey } from "../src/core/keys";
import { resolveCaller } from "./fixtures/caller";
import { FemtoError } from "../src/core/errors";
import type { EntryRow } from "../src/core/entries";
import { loadLookups } from "../src/core/lookups";
import { uniqueStatements } from "../src/core/unique";
import { startWrite, type PlannedWrite, type WriteOp } from "../src/core/write-plan";
import { addUser, updateUser } from "../src/core/users";
import { entryOut, presentEntry } from "../src/core/present";
import { countingDb } from "./fixtures/count-db";
import { rowsDb } from "./fixtures/rows-db";
import { holdEntryUpdate } from "./fixtures/held-db";
import { seedUser, userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");
const news = { name: "news", label: "お知らせ", kind: "list", fields: [
  { name: "title", type: "text", required: true, maxLength: 100 },
  { name: "body", type: "markdown" },
  { name: "category", type: "select", options: ["info", "event"] } ] };

beforeEach(async () => {
  await createCollection(admin(), news);
  await createCollection(admin(), { name: "site", kind: "single", fields: [{ name: "catch", type: "text" }] });
});

const insertMedia = (id: string, deleted = false) =>
  env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at, deleted_at) VALUES (?, 'a.png', 'image/png', 1, 'now', ?)")
    .bind(id, deleted ? "now" : null).run();

it("creating a draft and publishing it sets publishedAt", async () => {
  const e = await createEntry(admin(), "news", { data: { body: "下書き" } });
  expect(e.status).toBe("draft");
  await expect(publishEntry(admin(), "news", e.id)).rejects.toMatchObject({
    code: "validation_failed", issues: [expect.objectContaining({ path: "data.title" })] });
  await updateEntry(admin(), "news", e.id, { data: { title: "冬" } });
  const p = await publishEntry(admin(), "news", e.id);
  expect(p.status).toBe("published");
  expect(p.publishedAt).not.toBeNull();
  expect(p.data).toEqual({ title: "冬", body: "下書き" });
});
it("can also be fetched by slug, and public cannot see drafts", async () => {
  const e = await createEntry(admin(), "news", { data: { title: "a" }, slug: "winter" });
  expect((await getEntryRecord(admin(), "news", "winter")).id).toBe(e.id);
  await expect(getEntryRecord(pub(), "news", "winter")).rejects.toMatchObject({ code: "not_found" });
});
it("the same slug gives 409", async () => {
  await createEntry(admin(), "news", { data: { title: "a" }, slug: "dup" });
  await expect(createEntry(admin(), "news", { data: { title: "b" }, slug: "dup" })).rejects.toMatchObject({ code: "conflict" });
});
it("a missing image id gives validation_failed", async () => {
  await updateCollection(admin(), "news", { fields: [...news.fields, { name: "cover", type: "image" }] });
  await expect(createEntry(admin(), "news", { data: { title: "a", cover: "m_000000000000" } }))
    .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "data.cover" })] });
});
it("single: put creates or replaces, and a second create gives conflict", async () => {
  await putSingle(admin(), "site", { data: { catch: "やあ" } });
  await putSingle(admin(), "site", { data: { catch: "こんにちは" } });
  expect((await getSingle(admin(), "site")).data).toEqual({ catch: "こんにちは" });
  await expect(createEntry(admin(), "site", { data: {} })).rejects.toMatchObject({ code: "conflict" });
});

describe("write permission and versions", () => {
  it("only admin can write", async () => {
    await expect(createEntry(pub(), "news", { data: {} })).rejects.toMatchObject({ code: "unauthorized" });
    await expect(createEntry(reader(), "news", { data: {} })).rejects.toMatchObject({ code: "forbidden" });
    const e = await createEntry(admin(), "news", { data: {} });
    await expect(updateEntry(reader(), "news", e.id, { data: {} })).rejects.toMatchObject({ code: "forbidden" });
    await expect(publishEntry(reader(), "news", e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(unpublishEntry(reader(), "news", e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(putSingle(reader(), "site", { data: {} })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("read visibility", () => {
  it("published entries can be read by public/read, and public gets not_found unless the collection is public", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    expect((await getEntryRecord(pub(), "news", e.id)).id).toBe(e.id);
    await createCollection(admin(), { name: "secret", public: false, fields: [{ name: "t", type: "text" }] });
    const s = await createEntry(admin(), "secret", { data: { t: "x" }, status: "published" });
    await expect(getEntryRecord(pub(), "secret", s.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await getEntryRecord(reader(), "secret", s.id)).id).toBe(s.id);
  });
  it("a trashed entry gives not_found even for admin", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await env.DB.prepare("UPDATE entries SET deleted_at = 'now' WHERE id = ?").bind(e.id).run();
    await expect(getEntryRecord(admin(), "news", e.id)).rejects.toMatchObject({ code: "not_found" });
  });
  it("a missing id or slug gives not_found", async () => {
    await expect(getEntryRecord(admin(), "news", "e_000000000000")).rejects.toMatchObject({ code: "not_found" });
    await expect(getEntryRecord(admin(), "news", "nope")).rejects.toMatchObject({ code: "not_found" });
  });
  it("getSingle gives not_found when the single entry is not created, and public cannot see it before it is published", async () => {
    await expect(getSingle(admin(), "site")).rejects.toMatchObject({ code: "not_found" });
    await putSingle(admin(), "site", { data: { catch: "x" } });
    await expect(getSingle(pub(), "site")).rejects.toMatchObject({ code: "not_found" });
    await putSingle(admin(), "site", { data: { catch: "x" }, status: "published" });
    expect((await getSingle(pub(), "site")).status).toBe("published");
  });
});

describe("validation", () => {
  it("types are validated even for drafts, and required applies only on publish", async () => {
    await expect(createEntry(admin(), "news", { data: { title: 1 } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.title" })] });
    await expect(createEntry(admin(), "news", { data: {}, status: "published" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.title", message: "required" })] });
  });
  it("an invalid slug gives validation_failed", async () => {
    await expect(createEntry(admin(), "news", { data: {}, slug: "Bad_Slug" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "slug" })] });
  });
  it("references: trashed media, an entry of another collection and the position inside a list become issues", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    await insertMedia("m_bbbbbbbbbbbb", true);
    await createCollection(admin(), { name: "authors", fields: [{ name: "n", type: "text" }] });
    await createCollection(admin(), { name: "posts", fields: [
      { name: "cover", type: "image" },
      { name: "related", type: "list", fields: [{ name: "a", type: "reference", collection: "authors" }] },
      { name: "author", type: "reference", collection: "authors" } ] });
    const au = await createEntry(admin(), "authors", { data: { n: "x" } });
    const nw = await createEntry(admin(), "news", { data: { title: "t" } });
    const ok = await createEntry(admin(), "posts", { data: { cover: "m_aaaaaaaaaaaa", author: au.id } });
    expect(ok.data).toEqual({ cover: "m_aaaaaaaaaaaa", author: au.id });
    await expect(createEntry(admin(), "posts", { data: {
      cover: "m_bbbbbbbbbbbb",
      related: [{ a: au.id }, { a: nw.id }, { a: "e_000000000000" }],
    } })).rejects.toMatchObject({ code: "validation_failed", issues: [
      expect.objectContaining({ path: "data.cover" }),
      expect.objectContaining({ path: "data.related[1].a" }),
      expect.objectContaining({ path: "data.related[2].a" }) ] });
    await env.DB.prepare("UPDATE entries SET deleted_at = 'now' WHERE id = ?").bind(au.id).run();
    await expect(createEntry(admin(), "posts", { data: { author: au.id } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.author" })] });
  });
  it("image multiple: a missing id becomes an issue at data.gallery[i]", async () => {
  await insertMedia("m_aaaaaaaaaaaa");
  await createCollection(admin(), { name: "albums", fields: [{ name: "gallery", type: "image", multiple: true }] });
  const ok = await createEntry(admin(), "albums", { data: { gallery: ["m_aaaaaaaaaaaa", { id: "m_aaaaaaaaaaaa" }] } });
  expect(ok.data).toEqual({ gallery: ["m_aaaaaaaaaaaa", "m_aaaaaaaaaaaa"] });
  await expect(createEntry(admin(), "albums", { data: { gallery: ["m_aaaaaaaaaaaa", "m_000000000000"] } })).rejects.toMatchObject({
    code: "validation_failed", issues: [expect.objectContaining({ path: "data.gallery[1]" })] });
});
it("a missing collection gives not_found", async () => {
    await expect(createEntry(admin(), "nope", { data: {} })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("updateEntry (R1, R8)", () => {
  it("merges at the top level, and null removes the field", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a", body: "b" } });
    const u = await updateEntry(admin(), "news", e.id, { data: { body: null, category: "info" } });
    expect(u.data).toEqual({ title: "a", category: "info" });
  });
  it("an unknown field in the patch gives validation_failed", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await expect(updateEntry(admin(), "news", e.id, { data: { nope: 1 } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.nope" })] });
  });
  describe("a save stores only defined fields", () => {
    const storedOf = async (id: string) =>
      JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as Record<string, unknown>;
    const withOld = async () => {
      const e = await createEntry(admin(), "news", { data: { title: "a" } });
      await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind('{"title":"a","old":"x"}', e.id).run();
      return e;
    };
    it("an update drops a stored key the collection does not define", async () => {
      const e = await withOld();
      const u = await updateEntry(admin(), "news", e.id, { data: { title: "b" } });
      expect(u.data).toEqual({ title: "b" });
      expect(await storedOf(e.id)).toEqual({ title: "b" });
    });
    it("a publish drops it too", async () => {
      const e = await withOld();
      await publishEntry(admin(), "news", e.id);
      expect(await storedOf(e.id)).toEqual({ title: "a" });
    });
  });
  it("for a published entry, required is enforced on update too", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await expect(updateEntry(admin(), "news", e.id, { data: { title: null } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.title" })] });
  });
  it("slug and publishedAt can be updated, and a slug clash gives conflict", async () => {
    await createEntry(admin(), "news", { data: { title: "a" }, slug: "one" });
    const e = await createEntry(admin(), "news", { data: { title: "b" }, slug: "two" });
    const u = await updateEntry(admin(), "news", "two", { slug: null, publishedAt: "2026-01-02T03:04:05Z" });
    expect(u.slug).toBeNull();
    expect(u.publishedAt).toBe("2026-01-02T03:04:05.000Z");
    await expect(updateEntry(admin(), "news", e.id, { slug: "one" })).rejects.toMatchObject({ code: "conflict" });
    await expect(updateEntry(admin(), "news", e.id, { publishedAt: "yesterday" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "publishedAt" })] });
  });
  it("the default of a field that is not in the patch does not overwrite the stored value", async () => {
    await updateCollection(admin(), "news", { fields: [
      { name: "title", type: "text" }, { name: "category", type: "select", options: ["info", "event"], default: "info" }] });
    const e = await createEntry(admin(), "news", { data: { title: "a", category: "event" } });
    expect((await updateEntry(admin(), "news", e.id, { data: { title: "b" } })).data).toEqual({ title: "b", category: "event" });
  });
});

it("patch validation on update does not apply defaults (it does not fail on the existence check of the default of an image that is not in the patch)", async () => {
  await insertMedia("m_aaaaaaaaaaaa");
  await updateCollection(admin(), "news", { fields: [...news.fields, { name: "cover", type: "image", default: "m_000000000000" }] });
  const e = await createEntry(admin(), "news", { data: { title: "a", cover: "m_aaaaaaaaaaaa" } });
  const u = await updateEntry(admin(), "news", e.id, { data: { title: "b" } });
  expect(u.data).toEqual({ title: "b", cover: "m_aaaaaaaaaaaa" });
});

describe("default is applied only on create (R8)", () => {
  const withDefault = () => updateCollection(admin(), "news", { fields: [
    { name: "title", type: "text" }, { name: "category", type: "select", options: ["info", "event"], default: "info" }] });
  it("on create the default is applied, and after being cleared with null it does not come back on unrelated updates", async () => {
    await withDefault();
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    expect(e.data).toEqual({ title: "a", category: "info" });
    expect((await updateEntry(admin(), "news", e.id, { data: { category: null } })).data).toEqual({ title: "a" });
    expect((await updateEntry(admin(), "news", e.id, { data: { title: "x" } })).data).toEqual({ title: "x" });
  });
  it("does not come back on publish either", async () => {
    await withDefault();
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    await updateEntry(admin(), "news", e.id, { data: { category: null } });
    expect((await publishEntry(admin(), "news", e.id)).data).toEqual({ title: "a" });
  });
  it("putSingle: the default is applied on a new create, but not when replacing an existing entry", async () => {
    await updateCollection(admin(), "site", { fields: [
      { name: "catch", type: "text" }, { name: "lang", type: "text", default: "ja" }] });
    expect((await putSingle(admin(), "site", { data: { catch: "a" } })).data).toEqual({ catch: "a", lang: "ja" });
    expect((await putSingle(admin(), "site", { data: { catch: "b" } })).data).toEqual({ catch: "b" });
  });
});

describe("publish / unpublish", () => {
  it("unpublish keeps publishedAt, and republishing does not change it", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    const p = await publishEntry(admin(), "news", e.id);
    const d = await unpublishEntry(admin(), "news", e.id);
    expect(d.status).toBe("draft");
    expect(d.publishedAt).toBe(p.publishedAt);
    await expect(getEntryRecord(pub(), "news", e.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await publishEntry(admin(), "news", e.id)).publishedAt).toBe(p.publishedAt);
  });
  it("create with published sets publishedAt, and an explicit value can be used", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    expect(a.publishedAt).not.toBeNull();
    const b = await createEntry(admin(), "news", { data: { title: "b" }, status: "published", publishedAt: "2020-05-06T00:00:00Z" });
    expect(b.publishedAt).toBe("2020-05-06T00:00:00.000Z");
  });
  it("on publish, a stored reference that no longer exists gives validation_failed", async () => {
    await insertMedia("m_aaaaaaaaaaaa");
    await updateCollection(admin(), "news", { fields: [...news.fields, { name: "cover", type: "image" }] });
    const e = await createEntry(admin(), "news", { data: { title: "a", cover: "m_aaaaaaaaaaaa" } });
    await env.DB.prepare("UPDATE media SET deleted_at = 'now'").run();
    await expect(publishEntry(admin(), "news", e.id)).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.cover" })] });
  });
});

describe("single", () => {
  it("put stores only defined fields, and the conflict has a hint", async () => {
    await putSingle(admin(), "site", { data: { catch: "a" } });
    await env.DB.prepare("UPDATE entries SET data = ?").bind(JSON.stringify({ catch: "a", legacy: 1 })).run();
    await putSingle(admin(), "site", { data: { catch: "b" } });
    const raw = await env.DB.prepare("SELECT data FROM entries").first<{ data: string }>();
    expect(JSON.parse(raw!.data)).toEqual({ catch: "b" });
    await expect(createEntry(admin(), "site", { data: {} })).rejects.toMatchObject({
      code: "conflict", hint: expect.stringContaining("PUT /api/<name>") });
  });
  it("put keeps status and can publish when it is given; it cannot be used on a list collection", async () => {
    const a = await putSingle(admin(), "site", { data: { catch: "a" }, status: "published" });
    expect(a.publishedAt).not.toBeNull();
    expect((await putSingle(admin(), "site", { data: { catch: "b" } })).status).toBe("published");
    await expect(putSingle(admin(), "news", { data: {} })).rejects.toMatchObject({ code: "bad_request" });
    await expect(getSingle(admin(), "news")).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("number of queries for reference existence checks (D1 query limit)", () => {
  /** A ctx whose D1 records every prepared SQL. */
  function spied() {
    const ctx = admin();
    const prepared: string[] = [];
    const spy = { ...ctx, db: new Proxy(ctx.db, { get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "prepare") return (sql: string) => { prepared.push(sql); return t.prepare(sql); };
      return typeof v === "function" ? v.bind(t) : v;
    } }) } as typeof ctx;
    return { ctx: spy, prepared };
  }
  const id = (prefix: string, i: number) => `${prefix}_${String(i).padStart(12, "0")}`;

  beforeEach(async () => {
    await createCollection(admin(), { name: "albums", fields: [
      { name: "photos", type: "image", multiple: true },
      { name: "related", type: "reference", collection: "news", multiple: true },
    ] });
    await env.DB.batch(Array.from({ length: 60 }, (_, i) => env.DB.prepare(
      "INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, 'a.png', 'image/png', 1, 'now')").bind(id("m", i))));
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    await env.DB.batch(Array.from({ length: 60 }, (_, i) => env.DB.prepare(
      "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) VALUES (?, ?, 'draft', '{}', 'now', 'now')").bind(id("e", i), c!.id)));
  });

  it("creating an entry with 60 images and 60 references still needs only 1 media query and 1 entries query for the existence check", async () => {
    const { ctx, prepared } = spied();
    const photos = Array.from({ length: 60 }, (_, i) => id("m", i));
    const related = Array.from({ length: 60 }, (_, i) => id("e", i));
    const e = await createEntry(ctx, "albums", { data: { photos, related } });
    expect(e.data.photos).toHaveLength(60);
    expect(prepared.filter((s) => /FROM media/i.test(s))).toHaveLength(1);
    // The existence check, not the target read (which also joins collections).
    expect(prepared.filter((s) => /FROM entries e JOIN collections .* WHERE e\.id IN/i.test(s))).toHaveLength(1);
    expect(prepared.length).toBeLessThanOrEqual(9); // 8, and the definition guard of the write batch
  });

  it("even when checked in bulk, missing, trashed and other-collection references are each reported at their own path", async () => {
    await env.DB.prepare("UPDATE media SET deleted_at = 'now' WHERE id = ?").bind(id("m", 1)).run();
    await env.DB.prepare("UPDATE entries SET deleted_at = 'now' WHERE id = ?").bind(id("e", 1)).run();
    const other = await createEntry(admin(), "albums", { data: {} });
    const { ctx, prepared } = spied();
    const err = await createEntry(ctx, "albums", { data: {
      photos: [id("m", 0), id("m", 1), "m_zzzzzzzzzzzz"], related: [id("e", 0), id("e", 1), other.id, "e_zzzzzzzzzzzz"],
    } }).then(() => null, (x) => x);
    expect(err).toMatchObject({ code: "validation_failed" });
    expect((err as { issues: { path: string; message: string }[] }).issues.map((i) => [i.path, i.message])).toEqual([
      ["data.photos[1]", "media not found (missing, in the trash, private to another collection, or a file you may not open)"],
      ["data.photos[2]", "media not found (missing, in the trash, private to another collection, or a file you may not open)"],
      ["data.related[1]", "referenced entry not found (missing or in trash)"],
      ["data.related[2]", 'referenced entry belongs to "albums"'],
      ["data.related[3]", "referenced entry not found (missing or in trash)"],
    ]);
    expect(prepared.filter((s) => /FROM media/i.test(s))).toHaveLength(1);
  });
});

describe("contributors and editors", () => {
  const PUBLISH_HINT = "A contributor cannot publish. Request a review with entries request-review <collection> <id> (request_review over MCP) and ask an editor, manager or admin to publish it.";
  const PUBLISHED_HINT = "A contributor cannot change what is published. Ask an editor, manager or admin to change it.";
  const hanako = () => userCtx("contributor", "u_hanako", "hanako");
  const taro = () => userCtx("editor", "u_taro", "taro");
  const insertLegacyDraft = async (id: string) => {
    const c = await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>();
    await env.DB.prepare(
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) VALUES (?, ?, NULL, 'draft', '{}', 'now', 'now')",
    ).bind(id, c!.id).run();
  };

  it("a contributor creates a draft owned by its user id, but cannot create as published or publish", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    expect(e.status).toBe("draft");
    expect(e.createdBy).toBe("u_hanako");
    await expect(createEntry(hanako(), "news", { data: { title: "b" }, status: "published" }))
      .rejects.toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
    await expect(publishEntry(hanako(), "news", e.id)).rejects.toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
    await expect(unpublishEntry(hanako(), "news", e.id)).rejects.toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
    expect((await getEntryRecord(admin(), "news", e.id)).status).toBe("draft");
  });

  it("entries created by an admin record its user id; internal contexts without a user record NULL", async () => {
    const named = userCtx("admin", "u_owner", "owner");
    expect((await createEntry(named, "news", { data: {} })).createdBy).toBe("u_owner");
    expect((await createEntry(admin(), "news", { data: {} })).createdBy).toBeNull();
  });

  it("a forbidden create is rejected before validation", async () => {
    await expect(createEntry(hanako(), "news", { data: { nope: 1 }, status: "published" }))
      .rejects.toMatchObject({ code: "forbidden" });
  });

  it("a contributor edits its own draft but does not find another user's draft or a draft that is nobody's", async () => {
    const own = await createEntry(hanako(), "news", { data: { title: "a" } });
    expect((await updateEntry(hanako(), "news", own.id, { data: { title: "b" } })).data).toEqual({ title: "b" });
    const other = await createEntry(taro(), "news", { data: { title: "t" } });
    await expect(updateEntry(hanako(), "news", other.id, { data: { title: "x" } }))
      .rejects.toMatchObject({ code: "not_found", message: `Entry "${other.id}" not found in collection "news"` });
    await insertLegacyDraft("e_legacy000001");
    await expect(updateEntry(hanako(), "news", "e_legacy000001", { data: { title: "x" } }))
      .rejects.toMatchObject({ code: "not_found" });
    // Before validation: an invalid patch still answers not_found.
    await expect(updateEntry(hanako(), "news", other.id, { data: { nope: 1 } })).rejects.toMatchObject({ code: "not_found" });
    // An editor can edit a draft that is nobody's.
    expect((await updateEntry(taro(), "news", "e_legacy000001", { data: { title: "y" } })).data).toEqual({ title: "y" });
  });

  it("a contributor cannot change publishedAt of a published entry", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await publishEntry(taro(), "news", e.id);
    await expect(updateEntry(hanako(), "news", e.id, { publishedAt: "2020-01-01T00:00:00.000Z" }))
      .rejects.toMatchObject({ code: "forbidden", hint: PUBLISHED_HINT });
  });

  it("putSingle by a contributor: creates when empty, edits its own draft, cannot publish or edit a published single", async () => {
    const created = await putSingle(hanako(), "site", { data: { catch: "a" } });
    expect(created).toMatchObject({ status: "draft", createdBy: "u_hanako" });
    expect((await putSingle(hanako(), "site", { data: { catch: "b" } })).data).toEqual({ catch: "b" });
    await expect(putSingle(hanako(), "site", { data: { catch: "c" }, status: "published" }))
      .rejects.toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
    await publishEntry(taro(), "site", created.id);
    await expect(putSingle(hanako(), "site", { data: { catch: "d" } }))
      .rejects.toMatchObject({ code: "forbidden", hint: PUBLISHED_HINT });
    expect((await getSingle(admin(), "site")).data).toEqual({ catch: "b" });
  });

  it("putSingle by a contributor on another user's draft single is refused by the edit rule", async () => {
    await putSingle(taro(), "site", { data: { catch: "a" } });
    await expect(putSingle(hanako(), "site", { data: { catch: "b" } }))
      .rejects.toMatchObject({ code: "forbidden", message: "A contributor can only edit drafts they created" });
  });

  it("putSingle by a contributor cannot create a published single", async () => {
    await expect(putSingle(hanako(), "site", { data: { catch: "a" }, status: "published" }))
      .rejects.toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
  });

  it("putSingle by an editor: creates, edits a draft it did not create, publishes and edits the published single", async () => {
    const created = await putSingle(hanako(), "site", { data: { catch: "a" } });
    expect((await putSingle(taro(), "site", { data: { catch: "b" } })).data).toEqual({ catch: "b" });
    expect((await putSingle(taro(), "site", { data: { catch: "c" }, status: "published" })).status).toBe("published");
    const edited = await putSingle(taro(), "site", { data: { catch: "d" } });
    expect(edited).toMatchObject({ status: "published", data: { catch: "d" }, createdBy: "u_hanako" });
    expect(edited.id).toBe(created.id);
    await env.DB.prepare("DELETE FROM entries").run();
    expect((await putSingle(taro(), "site", { data: { catch: "e" }, status: "published" })).createdBy).toBe("u_taro");
  });

  it("editing keeps createdBy", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    expect((await updateEntry(taro(), "news", e.id, { data: { title: "b" } })).createdBy).toBe("u_hanako");
    expect((await publishEntry(taro(), "news", e.id)).createdBy).toBe("u_hanako");
    expect((await unpublishEntry(taro(), "news", e.id)).createdBy).toBe("u_hanako");
  });

  it("a contributor edits their draft with a second key and after a rename; createdBy shows the new name", async () => {
    const owner = userCtx("admin", "u_owner", "owner");
    const { user } = await addUser(owner, { name: "hana", roles: { "*": "contributor" } });
    const viaKey = async (key: string) => {
      const { role, user: u } = await resolveCaller(env, `Bearer ${key}`);
      return createCtx(env, "https://cms.test", role, u!);
    };
    const first = await createKey(owner, "hana");
    const draft = await createEntry(await viaKey(first.key), "news", { data: { title: "a" } });
    expect(draft.createdBy).toBe(user.id);

    const second = await createKey(owner, "hana");
    expect((await updateEntry(await viaKey(second.key), "news", draft.id, { data: { title: "b" } })).data).toEqual({ title: "b" });

    await updateUser(owner, "hana", { name: "Hanako" });
    const renamed = await viaKey(first.key);
    expect(renamed.user).toMatchObject({ id: user.id, name: "Hanako", role: "contributor", roles: { "*": "contributor" }, canInvite: false });
    const saved = await updateEntry(renamed, "news", draft.id, { data: { title: "c" } });
    const shown = await presentEntry(owner, await getCollection(owner, "news"), saved, {});
    expect(shown).toMatchObject({ createdBy: "Hanako", updatedBy: "Hanako", data: { title: "c" } });

    // Someone else's key does not find it.
    await expect(updateEntry(userCtx("contributor", "u_other", "Hana"), "news", draft.id, { data: { title: "x" } }))
      .rejects.toMatchObject({ code: "not_found" });
  });
});

describe("review requests", () => {
  const hanako = () => userCtx("contributor", "u_hanako", "hanako");
  const taro = () => userCtx("editor", "u_taro", "taro");
  const stamp = (id: string) =>
    env.DB.prepare("SELECT review_requested_at AS at FROM entries WHERE id = ?").bind(id).first<{ at: string | null }>().then(r => r!.at);

  it("a new entry is not review-requested", async () => {
    expect((await createEntry(admin(), "news", { data: { title: "a" } })).reviewRequested).toBe(false);
  });

  it("requesting review keeps the draft a draft and sets reviewRequested (ISO time stored)", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    const r = await requestReview(hanako(), "news", e.id);
    expect(r).toMatchObject({ id: e.id, status: "draft", reviewRequested: true });
    expect(await stamp(e.id)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await getEntryRecord(admin(), "news", e.id)).toMatchObject({ reviewRequested: true });
  });

  it("requesting twice is idempotent", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await requestReview(hanako(), "news", e.id);
    expect((await requestReview(hanako(), "news", e.id)).reviewRequested).toBe(true);
  });

  it("editing keeps the flag", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await requestReview(hanako(), "news", e.id);
    expect((await updateEntry(hanako(), "news", e.id, { data: { title: "b" } })).reviewRequested).toBe(true);
    expect((await updateEntry(taro(), "news", e.id, { data: { title: "c" } })).reviewRequested).toBe(true);
  });

  it("publishing clears it, and unpublishing does not bring it back", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await requestReview(hanako(), "news", e.id);
    expect((await publishEntry(taro(), "news", e.id)).reviewRequested).toBe(false);
    expect(await stamp(e.id)).toBeNull();
    expect((await unpublishEntry(taro(), "news", e.id)).reviewRequested).toBe(false);
  });

  it("a contributor does not find another user's draft to request review on; an editor can; admin can", async () => {
    const e = await createEntry(taro(), "news", { data: { title: "a" } });
    await expect(requestReview(hanako(), "news", e.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await stamp(e.id)).toBeNull();
    const own = await createEntry(hanako(), "news", { data: { title: "b" } });
    expect((await requestReview(taro(), "news", own.id)).reviewRequested).toBe(true);
  });

  it("readers and the public cannot request a review", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    for (const [ctx, code] of [[reader(), "forbidden"], [pub(), "unauthorized"]] as const) {
      await expect(requestReview(ctx, "news", e.id)).rejects.toMatchObject({ code });
    }
  });

  it("a published entry cannot be sent for review", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await expect(requestReview(admin(), "news", e.id)).rejects.toMatchObject({
      code: "bad_request", message: `Entry "${e.id}" is published, so it cannot be sent for review`,
      hint: "Only drafts can be sent for review." });
    await expect(requestReview(taro(), "news", e.id)).rejects.toMatchObject({ code: "bad_request" });
  });

  it("a missing entry is not_found", async () => {
    await expect(requestReview(admin(), "news", "e_000000000000")).rejects.toMatchObject({ code: "not_found" });
  });

  it("createEntry and putSingle writing published leave the flag off", async () => {
    expect((await createEntry(admin(), "news", { data: { title: "a" }, status: "published" })).reviewRequested).toBe(false);
    const s = await putSingle(hanako(), "site", { data: { catch: "x" } });
    await requestReview(hanako(), "site", s.id);
    expect(await stamp(s.id)).not.toBeNull();
    expect((await putSingle(taro(), "site", { data: { catch: "y" }, status: "published" })).reviewRequested).toBe(false);
    expect(await stamp(s.id)).toBeNull();
  });
});

describe("a status change between the permission check and the write (guarded writes)", () => {
  const RETRY_HINT = "The entry changed while saving; read it again and retry.";
  const hanako = () => userCtx("contributor", "u_hanako", "hanako");
  const taro = () => userCtx("editor", "u_taro", "taro");
  const fixer = () => userCtx("editor", "u_fixer", "fixer");
  const settled = <T>(p: Promise<T>) => p.then(() => null, (e: unknown) => e);

  it("a contributor's edit of its pending draft loses to a concurrent publish", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    await requestReview(hanako(), "news", e.id);
    const h = holdEntryUpdate(hanako());
    const edit = settled(updateEntry(h.ctx, "news", e.id, { data: { title: "b" } }));
    await h.reached;
    await publishEntry(taro(), "news", e.id);
    h.release();
    expect(await edit).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect(await getEntryRecord(admin(), "news", e.id)).toMatchObject({ status: "published", data: { title: "a" } });
  });

  it("an editor's edit of a published entry loses to a concurrent unpublish, so the entry stays a draft", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    const h = holdEntryUpdate(fixer());
    const edit = settled(updateEntry(h.ctx, "news", e.id, { data: { title: "b" } }));
    await h.reached;
    await unpublishEntry(taro(), "news", e.id);
    h.release();
    expect(await edit).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect(await getEntryRecord(admin(), "news", e.id)).toMatchObject({ status: "draft", data: { title: "a" } });
  });

  it("a review request loses to a concurrent publish", async () => {
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    const h = holdEntryUpdate(hanako());
    const request = settled(requestReview(h.ctx, "news", e.id));
    await h.reached;
    await publishEntry(taro(), "news", e.id);
    h.release();
    expect(await request).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect(await getEntryRecord(admin(), "news", e.id)).toMatchObject({ status: "published", reviewRequested: false });
  });

  it("a contributor's putSingle on its draft loses to a concurrent publish", async () => {
    const s = await putSingle(hanako(), "site", { data: { catch: "a" } });
    const h = holdEntryUpdate(hanako());
    const put = settled(putSingle(h.ctx, "site", { data: { catch: "b" } }));
    await h.reached;
    await publishEntry(taro(), "site", s.id);
    h.release();
    expect(await put).toMatchObject({ code: "conflict", hint: RETRY_HINT });
    expect(await getSingle(admin(), "site")).toMatchObject({ status: "published", data: { catch: "a" } });
  });

  it("without a concurrent change the guarded write goes through, and a slug clash is still a slug conflict", async () => {
    await createEntry(hanako(), "news", { data: { title: "x" }, slug: "taken" });
    const e = await createEntry(hanako(), "news", { data: { title: "a" } });
    const h = holdEntryUpdate(hanako());
    const edit = updateEntry(h.ctx, "news", e.id, { data: { title: "b" } });
    await h.reached;
    h.release();
    expect((await edit).data).toEqual({ title: "b" });
    await expect(updateEntry(hanako(), "news", e.id, { slug: "taken" })).rejects.toMatchObject({
      code: "conflict", hint: "Use a different slug." });
  });
});

describe("scheduled publishing", () => {
  const at = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) });
  const LATER = "2030-01-01T00:00:00.000Z";
  const before = "2029-12-31T23:59:59.000Z";
  let a: Awaited<ReturnType<typeof createEntry>>;
  let b: Awaited<ReturnType<typeof createEntry>>;
  let ref: Awaited<ReturnType<typeof createEntry>>;
  beforeEach(async () => {
    a = await createEntry(admin(), "news", { data: { title: "a" }, slug: "later", status: "published", publishedAt: LATER });
    b = await createEntry(admin(), "news", { data: { title: "b" }, status: "published" });
    await createCollection(admin(), { name: "posts", fields: [{ name: "about", type: "reference", collection: "news" }] });
    ref = await createEntry(admin(), "posts", { data: { about: a.id }, status: "published" });
  });

  it("hides a scheduled entry from the public and readers until its time", async () => {
    for (const base of [pub(), reader()]) {
      const ctx = at(base, before);
      await expect(getEntryRecord(ctx, "news", a.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(getEntryRecord(ctx, "news", "later")).rejects.toMatchObject({ code: "not_found" });
      const list = await listEntryRecords(ctx, "news", {});
      expect(list.items.map((e) => e.id)).toEqual([b.id]);
      expect(list.items).toHaveLength(1);
      const posts = await getCollection(ctx, "posts");
      const shown = await presentEntry(ctx, posts, ref, { expand: ["about"] });
      expect(shown.data.about).toBeNull();
    }

    for (const base of [pub(), reader()]) {
      const ctx = at(base, LATER);
      expect(await getEntryRecord(ctx, "news", a.id)).toMatchObject({ id: a.id });
      expect(await getEntryRecord(ctx, "news", "later")).toMatchObject({ id: a.id });
      const list = await listEntryRecords(ctx, "news", {});
      expect(list.items.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
      expect(list.items).toHaveLength(2);
    }
  });

  it("staff see scheduled entries", async () => {
    const editor = at(userCtx("editor", "u_taro", "taro"), before);
    const contributor = at(userCtx("contributor", "u_hanako", "hanako"), before);
    for (const ctx of [editor, contributor]) {
      expect((await listEntryRecords(ctx, "news", {})).items.map((e) => e.id)).toContain(a.id);
      expect((await listEntryRecords(ctx, "news", { status: "all" })).items.map((e) => e.id)).toContain(a.id);
      expect(await getEntryRecord(ctx, "news", a.id)).toMatchObject({ id: a.id });
    }
  });

  it("publishEntry takes publishedAt", async () => {
    const d = await createEntry(admin(), "news", { data: { title: "d" } });
    const p = await publishEntry(admin(), "news", d.id, { publishedAt: "2030-01-01T09:00:00+09:00" });
    expect(p).toMatchObject({ status: "published", publishedAt: LATER });
    const e = await createEntry(admin(), "news", { data: { title: "e" } });
    await expect(publishEntry(admin(), "news", e.id, { publishedAt: "tomorrow" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "publishedAt" })] });
    expect(await getEntryRecord(admin(), "news", e.id)).toMatchObject({ status: "draft", publishedAt: null });
    expect((await publishEntry(admin(), "news", a.id)).publishedAt).toBe(LATER);
  });

  it("clearing publishedAt is refused on a published entry (it would vanish) but allowed on a draft", async () => {
    await expect(updateEntry(admin(), "news", b.id, { publishedAt: null as unknown as string })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "publishedAt" })] });
    expect(await getEntryRecord(pub(), "news", b.id)).toMatchObject({ status: "published" });
    expect((await getEntryRecord(admin(), "news", b.id)).publishedAt).not.toBeNull();
    const d = await createEntry(admin(), "news", { data: { title: "d" }, publishedAt: LATER });
    expect((await updateEntry(admin(), "news", d.id, { publishedAt: null as unknown as string })).publishedAt).toBeNull();
  });
});

describe("pattern on writes", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "codes", fields: [{ name: "code", type: "text", pattern: "[a-z]+" }] });
  });

  it("a value that does not match is refused; a matching one is saved", async () => {
    await expect(createEntry(admin(), "codes", { data: { code: "ABC" } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.code", message: "does not match the pattern" })] });
    const e = await createEntry(admin(), "codes", { data: { code: "abc" } });
    expect(e.data).toEqual({ code: "abc" });
  });

  it("changing the pattern does not re-check existing entries; their next write is checked", async () => {
    const e = await createEntry(admin(), "codes", { data: { code: "abc" } });
    await updateCollection(admin(), "codes", { fields: [{ name: "code", type: "text", pattern: "[0-9]+" }] });
    expect((await getEntryRecord(admin(), "codes", e.id)).data).toEqual({ code: "abc" });
    await expect(updateEntry(admin(), "codes", e.id, { data: { code: "abc" } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.code" })] });
  });
});

describe("unpublishAt (expiring entries)", () => {
  const at = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) });
  const START = "2030-01-01T00:00:00.000Z";
  const END = "2030-01-31T00:00:00.000Z";
  const during = "2030-01-15T00:00:00.000Z";
  let a: Awaited<ReturnType<typeof createEntry>>;
  let b: Awaited<ReturnType<typeof createEntry>>;
  let ref: Awaited<ReturnType<typeof createEntry>>;
  beforeEach(async () => {
    a = await createEntry(admin(), "news", { data: { title: "a" }, slug: "sale", status: "published", publishedAt: START, unpublishAt: "2030-01-31T09:00:00+09:00" });
    b = await createEntry(admin(), "news", { data: { title: "b" }, status: "published", publishedAt: START });
    await createCollection(admin(), { name: "posts", fields: [{ name: "about", type: "reference", collection: "news" }] });
    ref = await createEntry(admin(), "posts", { data: { about: a.id }, status: "published", publishedAt: START });
  });

  it("is stored as UTC and returned on the record and the presented entry", async () => {
    expect(a.unpublishAt).toBe("2030-01-31T00:00:00.000Z");
    const c = await getCollection(admin(), "news");
    expect((await presentEntry(admin(), c, a, {})).unpublishAt).toBe(END);
    expect(b.unpublishAt).toBeNull();
  });

  it("the public and readers see the entry only before unpublishAt; staff still see it after", async () => {
    for (const base of [pub(), reader()]) {
      const ctx = at(base, during);
      expect(await getEntryRecord(ctx, "news", "sale")).toMatchObject({ id: a.id });
      expect((await listEntryRecords(ctx, "news", {})).items).toHaveLength(2);
    }
    for (const base of [pub(), reader()]) {
      for (const now of [END, "2030-02-01T00:00:00.000Z"]) {
        const ctx = at(base, now);
        await expect(getEntryRecord(ctx, "news", a.id)).rejects.toMatchObject({ code: "not_found" });
        const list = await listEntryRecords(ctx, "news", {});
        expect(list.items.map((e) => e.id)).toEqual([b.id]);
        expect(list.items).toHaveLength(1);
        const shown = await presentEntry(ctx, await getCollection(ctx, "posts"), ref, { expand: ["about"] });
        expect(shown.data.about).toBeNull();
      }
    }
    const editor = at(userCtx("editor", "u_taro", "taro"), END);
    expect(await getEntryRecord(editor, "news", a.id)).toMatchObject({ id: a.id, status: "published" });
    expect((await listEntryRecords(editor, "news", {})).items).toHaveLength(2);
  });

  it("must be later than publishedAt, on create, update and publish", async () => {
    const issue = { code: "validation_failed", issues: [expect.objectContaining({ path: "unpublishAt" })] };
    await expect(createEntry(admin(), "news", { data: { title: "x" }, status: "published", publishedAt: START, unpublishAt: START })).rejects.toMatchObject(issue);
    await expect(updateEntry(admin(), "news", a.id, { unpublishAt: "2029-12-31T00:00:00Z" })).rejects.toMatchObject(issue);
    await expect(updateEntry(admin(), "news", a.id, { publishedAt: "2030-02-01T00:00:00Z" })).rejects.toMatchObject(issue);
    await expect(updateEntry(admin(), "news", a.id, { unpublishAt: "soon" })).rejects.toMatchObject(issue);
    const d = await createEntry(admin(), "news", { data: { title: "d" }, unpublishAt: "2020-01-01T00:00:00Z" }); // a draft has no publishedAt yet
    await expect(publishEntry(admin(), "news", d.id)).rejects.toMatchObject(issue); // now is after it: it would vanish at once
    expect((await publishEntry(admin(), "news", d.id, { unpublishAt: "2999-01-01T00:00:00Z" })).unpublishAt).toBe("2999-01-01T00:00:00.000Z");
  });

  it("publishing again after unpublishAt has passed is refused, not reported as published while hidden", async () => {
    const later = at(admin(), "2030-03-01T00:00:00.000Z");
    const passed = { code: "validation_failed", issues: [expect.objectContaining({ path: "unpublishAt", message: expect.stringContaining("already passed") })] };
    await expect(publishEntry(later, "news", a.id)).rejects.toMatchObject(passed);
    await unpublishEntry(later, "news", a.id);
    await expect(publishEntry(later, "news", a.id)).rejects.toMatchObject(passed);
    await expect(publishEntry(later, "news", a.id, { unpublishAt: "2030-02-15T00:00:00Z" })).rejects.toMatchObject(passed);
    expect((await publishEntry(later, "news", a.id, { unpublishAt: null })).unpublishAt).toBeNull();
    expect(await getEntryRecord(at(pub(), "2030-03-01T00:00:00.000Z"), "news", a.id)).toMatchObject({ id: a.id });
  });

  it("publish sets it, update with null clears it, unpublish keeps it", async () => {
    const d = await createEntry(admin(), "news", { data: { title: "d" } });
    const p = await publishEntry(admin(), "news", d.id, { publishedAt: START, unpublishAt: END });
    expect(p).toMatchObject({ status: "published", publishedAt: START, unpublishAt: END });
    expect((await unpublishEntry(admin(), "news", d.id)).unpublishAt).toBe(END);
    expect((await updateEntry(admin(), "news", d.id, { unpublishAt: null })).unpublishAt).toBeNull();
    expect((await updateEntry(admin(), "news", d.id, { data: { title: "d2" } })).unpublishAt).toBeNull();
    expect((await publishEntry(admin(), "news", a.id)).unpublishAt).toBe(END); // publishing again keeps the stored one
  });

  it("filter and sort by unpublishAt (staff list what has expired)", async () => {
    const editor = at(userCtx("editor", "u_taro", "taro"), "2030-02-01T00:00:00.000Z");
    const expired = await listEntryRecords(editor, "news", { filter: { unpublishAt: { lte: "2030-02-01T00:00:00.000Z" } } });
    expect(expired.items.map((e) => e.id)).toEqual([a.id]);
    const sorted = await listEntryRecords(editor, "news", { sort: "-unpublishAt" });
    expect(sorted.items[0]!.id).toBe(a.id);
  });
});

describe("unique values", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "items", fields: [
      { name: "sku", type: "text", unique: true }, { name: "no", type: "number", unique: true }, { name: "note", type: "text" },
      { name: "rows", type: "list", fields: [{ name: "code", type: "text" }] },
    ] });
  });
  const dup = (path: string, received: unknown) => ({
    code: "validation_failed",
    issues: [{ path, message: "already used by another entry", expected: "a value no other entry has", received }],
  });

  it("a second entry with the same value is refused, naming the holder in the hint", async () => {
    const a = await createEntry(admin(), "items", { data: { sku: "A-1", no: 1 }, slug: "first" });
    const err = await createEntry(admin(), "items", { data: { sku: "A-1" } }).catch((e: unknown) => e);
    expect(err).toMatchObject(dup("data.sku", "A-1"));
    expect((err as { hint: string }).hint).toContain(a.id);
    expect((err as { hint: string }).hint).toContain("first");
    await expect(createEntry(admin(), "items", { data: { no: 1.0 } })).rejects.toMatchObject(dup("data.no", 1));
    await expect(createEntry(admin(), "items", { data: { sku: "a-1", no: 2 } })).resolves.toBeTruthy(); // case-sensitive
    await expect(createEntry(admin(), "items", { data: { sku: "1" } })).resolves.toBeTruthy(); // "1" is not 1
  });

  it("empty and missing values are not checked; non-unique fields and list items may repeat", async () => {
    await createEntry(admin(), "items", { data: { sku: "", note: "n", rows: [{ code: "c" }] } });
    await expect(createEntry(admin(), "items", { data: { sku: "", note: "n", rows: [{ code: "c" }] } })).resolves.toBeTruthy();
    await createEntry(admin(), "items", { data: {} });
    await expect(createEntry(admin(), "items", { data: { sku: null } })).resolves.toBeTruthy();
  });

  it("an entry keeps its own value on update; taking another entry's value is refused", async () => {
    const a = await createEntry(admin(), "items", { data: { sku: "A" } });
    const b = await createEntry(admin(), "items", { data: { sku: "B" } });
    await expect(updateEntry(admin(), "items", a.id, { data: { note: "x" } })).resolves.toMatchObject({ data: { sku: "A", note: "x" } });
    await expect(updateEntry(admin(), "items", a.id, { data: { sku: "A" } })).resolves.toBeTruthy();
    await expect(updateEntry(admin(), "items", b.id, { data: { sku: "A" } })).rejects.toMatchObject(dup("data.sku", "A"));
  });

  it("an entry in the trash still holds its value, so it can be restored", async () => {
    const { trashEntry } = await import("../src/core/trash");
    const a = await createEntry(admin(), "items", { data: { sku: "T" } });
    await trashEntry(admin(), "items", a.id);
    const err = await createEntry(admin(), "items", { data: { sku: "T" } }).catch((e: unknown) => e);
    expect(err).toMatchObject(dup("data.sku", "T"));
    expect((err as { hint: string }).hint).toContain(
      "Use another value, or restore that entry (trash restore <id>, or restore_from_trash over MCP) and change it. Emptying the trash also frees it, but only a manager or admin can, and it deletes everything in the trash.",
    );
  });

  it("restoring a revision that would duplicate another entry's value is refused", async () => {
    const { listRevisions } = await import("../src/core/revisions");
    const { restoreRevision } = await import("../src/core/entries");
    const a = await createEntry(admin(), "items", { data: { sku: "OLD" } });
    await updateEntry(admin(), "items", a.id, { data: { sku: "NEW" } });
    await createEntry(admin(), "items", { data: { sku: "OLD" } });
    const [rev] = await listRevisions(admin(), "items", a.id);
    await expect(restoreRevision(admin(), "items", a.id, rev!.id)).rejects.toMatchObject(dup("data.sku", "OLD"));
  });

  it("a value taken between the check and the save fails the guarded write with conflict", async () => {
    const a = await createEntry(admin(), "items", { data: { sku: "A" } });
    const held = holdEntryUpdate(admin());
    const saving = updateEntry(held.ctx, "items", a.id, { data: { sku: "RACE" } }).catch((e: unknown) => e);
    await held.reached;
    await createEntry(admin(), "items", { data: { sku: "RACE" } });
    held.release();
    expect(await saving).toMatchObject({ code: "conflict" });
    expect((await getEntryRecord(admin(), "items", a.id)).data.sku).toBe("A");
  });
});

describe("image fields take images only; file fields take any file", () => {
  const insertFile = (id: string, filename: string, mime: string) =>
    env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, ?, ?, 1, 'now')").bind(id, filename, mime).run();
  const PDF = "m_pdfpdfpdf000";
  const PNG = "m_pngpngpng000";
  const ZIP = "m_zipzipzip000";
  beforeEach(async () => {
    await insertFile(PDF, "manual.pdf", "application/pdf");
    await insertFile(PNG, "a.png", "image/png");
    await insertFile(ZIP, "Bundle.ZIP", "application/octet-stream");
    await createCollection(admin(), { name: "docs", fields: [
      { name: "title", type: "text" },
      { name: "pic", type: "image" },
      { name: "any", type: "file" },
      { name: "pdfonly", type: "file", accept: ["application/pdf"] },
      { name: "archive", type: "file", accept: [".zip"] },
      { name: "gallery", type: "list", fields: [{ name: "pic", type: "image" }] },
    ] });
  });

  it("image field rejects a PDF", async () => {
    await expect(createEntry(admin(), "docs", { data: { pic: PDF } })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [{ path: "data.pic", message: "media is not an image", expected: "image media id", received: "application/pdf" }],
    });
    await expect(createEntry(admin(), "docs", { data: { gallery: [{ pic: PNG }, { pic: PDF }] } })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: "data.gallery[1].pic", message: "media is not an image" })],
    });
    expect((await createEntry(admin(), "docs", { data: { pic: PNG } })).data.pic).toBe(PNG);
  });
  it("file field accepts a PDF", async () => {
    const e = await createEntry(admin(), "docs", { data: { any: PDF, pdfonly: PDF } });
    expect(e.data).toEqual({ any: PDF, pdfonly: PDF });
  });
  it("file field with accept [\"application/pdf\"] rejects a PNG", async () => {
    await expect(createEntry(admin(), "docs", { data: { pdfonly: PNG } })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ path: "data.pdfonly", message: expect.stringContaining("application/pdf"), expected: expect.stringContaining("application/pdf") })],
    });
  });
  it("accept \".zip\" matches by extension", async () => {
    expect((await createEntry(admin(), "docs", { data: { archive: ZIP } })).data.archive).toBe(ZIP);
    await expect(createEntry(admin(), "docs", { data: { archive: PDF } })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: "data.archive" })],
    });
  });
  it("accept type/* matches by type", async () => {
    await updateCollection(admin(), "docs", { fields: [{ name: "any", type: "file", accept: ["image/*"] }] });
    expect((await createEntry(admin(), "docs", { data: { any: PNG } })).data.any).toBe(PNG);
    await expect(createEntry(admin(), "docs", { data: { any: PDF } })).rejects.toMatchObject({ code: "validation_failed" });
  });
  it("publishing an entry that still holds a PDF in an image field fails with a hint to pick an image", async () => {
    const e = await createEntry(admin(), "docs", { data: { title: "t", any: PDF } });
    // The field was a file field when the value was written; now it is an image field.
    await updateCollection(admin(), "docs", { fields: [{ name: "any", type: "image" }], allowRemove: ["title"] });
    const err = await publishEntry(admin(), "docs", e.id).catch((x) => x);
    expect(err).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "data.any", message: "media is not an image" })] });
    expect(err.hint).toBe('An image field takes images only: pick an image. Only if the field is meant to hold other files too, make it a "file" field (collections update, or update_collection over MCP).');
    // Changing the field to file (always valid) lets the entry publish again.
    await updateCollection(admin(), "docs", { fields: [{ name: "any", type: "file" }] });
    expect((await publishEntry(admin(), "docs", e.id)).status).toBe("published");
  });
  it("restoring a revision that holds a PDF in an image field fails with the same hint", async () => {
    const e = await createEntry(admin(), "docs", { data: { title: "a", any: PDF } });
    await updateEntry(admin(), "docs", e.id, { data: { title: "b" } });
    await updateCollection(admin(), "docs", { fields: [{ name: "any", type: "image" }], allowRemove: ["title"] });
    const { listRevisions } = await import("../src/core/revisions");
    const { restoreRevision } = await import("../src/core/entries");
    const revs = await listRevisions(admin(), "docs", e.id);
    const err = await restoreRevision(admin(), "docs", e.id, revs[0]!.id).catch((x) => x);
    expect(err.hint).toBe('An image field takes images only: pick an image. Only if the field is meant to hold other files too, make it a "file" field (collections update, or update_collection over MCP).');
  });
});

describe("maxSize", () => {
  const insert = (id: string, size: number) =>
    env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, ?, ?, ?, 'now')").bind(id, `${id}.png`, "image/png", size).run();
  const BIG = "m_bigbigbig000";
  const FIT = "m_fitfitfit000";
  beforeEach(async () => {
    await insert(BIG, 67);
    await insert(FIT, 10);
    await createCollection(admin(), { name: "docs", fields: [
      { name: "p", type: "image", maxSize: 10 },
      { name: "many", type: "image", multiple: true, maxSize: 10 },
      { name: "items", type: "list", fields: [{ name: "doc", type: "file", maxSize: 10 }] },
    ] });
  });

  it("a write that puts a file over the field's maxSize is refused, at the field's path", async () => {
    await expect(createEntry(admin(), "docs", { data: { p: BIG } })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [{ path: "data.p", message: "media is larger than the field's maxSize (10 bytes)", expected: "media of at most 10 bytes", received: "67 bytes" }],
    });
    await expect(createEntry(admin(), "docs", { data: { many: [FIT, BIG] } })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: "data.many[1]", message: "media is larger than the field's maxSize (10 bytes)" })],
    });
    await expect(createEntry(admin(), "docs", { data: { items: [{ doc: FIT }, { doc: BIG }] } })).rejects.toMatchObject({
      issues: [{ path: "data.items[1].doc", message: "media is larger than the field's maxSize (10 bytes)", expected: "media of at most 10 bytes", received: "67 bytes" }],
    });
  });
  it("a file at or under maxSize is saved", async () => {
    const e = await createEntry(admin(), "docs", { data: { p: FIT, many: [FIT], items: [{ doc: FIT }] } });
    expect(e.data).toEqual({ p: FIT, many: [FIT], items: [{ doc: FIT }] });
  });
  it("an update is checked too", async () => {
    const e = await createEntry(admin(), "docs", { data: { p: FIT } });
    await expect(updateEntry(admin(), "docs", e.id, { data: { p: BIG } })).rejects.toMatchObject({ code: "validation_failed" });
  });
  it("a field without maxSize takes any size", async () => {
    await createCollection(admin(), { name: "free", fields: [{ name: "p", type: "image" }] });
    expect((await createEntry(admin(), "free", { data: { p: BIG } })).data.p).toBe(BIG);
  });
});

describe("D1 round trips of a write", () => {
  const owner = () => userCtx("admin", "u_owner", "owner");
  const counted = () => {
    const c = countingDb(env.DB);
    return { ctx: createCtx({ ...env, DB: c.db }, "https://cms.test", "admin", { id: "u_owner", name: "owner" }), calls: c.calls };
  };
  const BODY = "See ![photo](/media/m_photo0000001/a.png)";
  const fresh = async (id: string) =>
    presentEntry(owner(), await getCollection(owner(), "products"), await getEntryRecord(owner(), "products", id), {});
  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await insertMedia("m_photo0000001");
    await createCollection(admin(), { name: "products", fields: [
      { name: "sku", type: "text", unique: true }, { name: "price", type: "number" },
      { name: "category", type: "reference", collection: "news" }, { name: "photo", type: "image" },
      { name: "body", type: "markdown" },
    ] });
  });

  it("a write checks references, media, names and unique values in one batch", async () => {
    const cat = await createEntry(admin(), "news", { data: { title: "c" } });
    const p = await createEntry(owner(), "products", { data: { sku: "A-1" } });
    const { ctx, calls } = counted();
    const record = await updateEntry(ctx, "products", p.id, { data: { sku: "A-2", category: cat.id, photo: "m_photo0000001", body: BODY } });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatch(/^SELECT \* FROM collections/);
    expect(calls[1]).toMatch(/^SELECT m\.\* FROM media m /);
    const out = await entryOut(ctx, "products", record);
    expect(calls).toHaveLength(3);
    expect(out).toEqual(await fresh(p.id));
    expect(out).toMatchObject({ data: { sku: "A-2", category: cat.id, photo: { id: "m_photo0000001" } }, createdBy: "owner" });
    expect(out).not.toHaveProperty("html");
    expect(out.data.body).toBe(BODY);
  });

  it("unpublish and a review request answer what a read then shows, with no D1 call to present them", async () => {
    const cat = await createEntry(admin(), "news", { data: { title: "c" } });
    const p = await createEntry(owner(), "products", {
      data: { sku: "A-1", category: cat.id, photo: "m_photo0000001", body: BODY }, status: "published",
    });
    for (const action of [unpublishEntry, requestReview]) {
      const { ctx, calls } = counted();
      const record = await action(ctx, "products", p.id);
      const made = calls.length;
      expect(made).toBe(2); // the target, then the write with the presentation lookups and the saved row
      const out = await entryOut(ctx, "products", record);
      expect(calls).toHaveLength(made);
      expect(out).toEqual(await fresh(p.id));
      expect(out).not.toHaveProperty("html");
      expect(out.data.body).toBe(BODY);
    }
  });

  it("error precedence is unchanged", async () => {
    const taken = await createEntry(owner(), "products", { data: { sku: "TAKEN" } });
    const p = await createEntry(owner(), "products", { data: { sku: "MINE" } });
    const both = await updateEntry(owner(), "products", p.id, { data: { sku: "TAKEN", price: "x", category: "e_missing00000" } })
      .catch((e: unknown) => e) as { code: string; issues: { path: string; message: string }[] };
    expect(both.code).toBe("validation_failed");
    expect(both.issues.map((i) => [i.path, i.message])).toEqual([
      ["data.price", expect.any(String)],
      ["data.category", "referenced entry not found (missing or in trash)"],
    ]);
    const dup = await updateEntry(owner(), "products", p.id, { data: { sku: "TAKEN", price: 1 } })
      .catch((e: unknown) => e) as { code: string; issues: { path: string; message: string }[]; hint: string };
    expect(dup).toMatchObject({ code: "validation_failed", issues: [{ path: "data.sku", message: "already used by another entry" }] });
    expect(dup.hint).toContain(`sku is used by ${taken.id}`);
  });
});

describe("publishing with references the public cannot see", () => {
  const at = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) });
  const notPublic = (path: string, id: string, state: string) =>
    `${path} points at ${id}, which the public cannot see (${state}), so public pages show nothing for it.`;
  let facet: Awaited<ReturnType<typeof createEntry>>;
  let live: Awaited<ReturnType<typeof createEntry>>;

  beforeEach(async () => {
    await createCollection(admin(), { name: "facets", fields: [{ name: "n", type: "text" }] });
    await createCollection(admin(), { name: "products", fields: [
      { name: "sku", type: "text" },
      { name: "category", type: "reference", collection: "facets" },
      { name: "related", type: "reference", collection: "facets", multiple: true },
    ] });
    facet = await createEntry(admin(), "facets", { data: { n: "draft" } });
    live = await createEntry(admin(), "facets", { data: { n: "live" }, status: "published" });
  });

  it("publishing an entry that references a draft warns and succeeds", async () => {
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id } });
    const p = await publishEntry(admin(), "products", d.id);
    expect(p.status).toBe("published");
    const out = await entryOut(admin(), "products", p);
    expect(out.warnings).toEqual([notPublic("data.category", facet.id, "draft")]);
  });

  it("names a scheduled and an expired target by their state", async () => {
    const later = await createEntry(admin(), "facets", { data: { n: "s" }, status: "published", publishedAt: "2999-01-01T00:00:00Z" });
    // An already-expired window cannot be written through the API, so the expired facet is set up in D1.
    const expired = await createEntry(admin(), "facets", { data: { n: "g" }, status: "published" });
    await env.DB.prepare("UPDATE entries SET unpublish_at = '2020-06-01T00:00:00.000Z', published_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(expired.id).run();
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: later.id, related: [expired.id] } });
    const out = await entryOut(admin(), "products", await publishEntry(admin(), "products", d.id));
    expect(out.warnings).toEqual([
      notPublic("data.category", later.id, "scheduled for 2999-01-01T00:00:00.000Z"),
      notPublic("data.related[0]", expired.id, "unpublished since 2020-06-01T00:00:00.000Z"),
    ]);
  });

  it("an entry that is public now does not warn, and a published one in the past does not either", async () => {
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: live.id, related: [live.id] } });
    const p = await publishEntry(admin(), "products", d.id);
    expect((await entryOut(admin(), "products", p)).warnings).toBeUndefined();
  });

  it("one warning per path with a multiple reference", async () => {
    const d = await createEntry(admin(), "products", { data: { sku: "A", related: [live.id, facet.id, facet.id] } });
    const out = await entryOut(admin(), "products", await publishEntry(admin(), "products", d.id));
    expect(out.warnings).toEqual([
      notPublic("data.related[1]", facet.id, "draft"),
      notPublic("data.related[2]", facet.id, "draft"),
    ]);
  });

  it("covers all of the resulting data, not only the patch", async () => {
    const p = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id }, status: "published" });
    expect((await entryOut(admin(), "products", p)).warnings).toEqual([notPublic("data.category", facet.id, "draft")]);
    const u = await updateEntry(admin(), "products", p.id, { data: { sku: "B" } });
    expect((await entryOut(admin(), "products", u)).warnings).toEqual([notPublic("data.category", facet.id, "draft")]);
  });

  it("a draft write never warns, and unpublishing does not either", async () => {
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id } });
    expect((await entryOut(admin(), "products", d)).warnings).toBeUndefined();
    expect((await entryOut(admin(), "products", await updateEntry(admin(), "products", d.id, { data: { sku: "B" } }))).warnings).toBeUndefined();
    const p = await publishEntry(admin(), "products", d.id);
    expect((await entryOut(admin(), "products", await unpublishEntry(admin(), "products", p.id))).warnings).toBeUndefined();
  });

  it("a target in a collection that is not public warns, even when it is published", async () => {
    await createCollection(admin(), { name: "secrets", public: false, fields: [{ name: "n", type: "text" }] });
    await createCollection(admin(), { name: "notes", fields: [{ name: "about", type: "reference", collection: "secrets" }] });
    const s = await createEntry(admin(), "secrets", { data: { n: "x" }, status: "published" });
    const n = await createEntry(admin(), "notes", { data: { about: s.id }, status: "published" });
    expect((await entryOut(admin(), "notes", n)).warnings).toEqual([notPublic("data.about", s.id, "in a collection that is not public")]);
  });

  it("a collection that is not public never warns: no public page shows its entries; a public one keeps the warning", async () => {
    await createCollection(admin(), { name: "inside", public: false, fields: [{ name: "about", type: "reference", collection: "facets" }] });
    const p = await createEntry(admin(), "inside", { data: { about: facet.id }, status: "published" });
    expect((await entryOut(admin(), "inside", p)).warnings).toBeUndefined();
    const u = await updateEntry(admin(), "inside", p.id, { data: { about: facet.id } });
    expect((await entryOut(admin(), "inside", u)).warnings).toBeUndefined();
    const d = await createEntry(admin(), "inside", { data: { about: facet.id } });
    expect((await entryOut(admin(), "inside", await publishEntry(admin(), "inside", d.id))).warnings).toBeUndefined();
    // The same reference from a public collection still warns.
    const q = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id }, status: "published" });
    expect((await entryOut(admin(), "products", q)).warnings).toEqual([notPublic("data.category", facet.id, "draft")]);
  });

  it("putSingle of a published single warns", async () => {
    await createCollection(admin(), { name: "home", kind: "single", fields: [{ name: "feature", type: "reference", collection: "facets" }] });
    const h = await putSingle(admin(), "home", { data: { feature: facet.id }, status: "published" });
    expect((await entryOut(admin(), "home", h)).warnings).toEqual([notPublic("data.feature", facet.id, "draft")]);
    const again = await putSingle(admin(), "home", { data: { feature: facet.id } });
    expect((await entryOut(admin(), "home", again)).warnings).toEqual([notPublic("data.feature", facet.id, "draft")]);
    const live2 = await putSingle(admin(), "home", { data: { feature: live.id } });
    expect((await entryOut(admin(), "home", live2)).warnings).toBeUndefined();
  });

  it("restoring a revision of a published entry warns about what it restores", async () => {
    const { restoreRevision } = await import("../src/core/entries");
    const { listRevisions } = await import("../src/core/revisions");
    const p = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id }, status: "published" });
    await updateEntry(admin(), "products", p.id, { data: { category: null } });
    const [rev] = await listRevisions(admin(), "products", p.id);
    const restored = await restoreRevision(admin(), "products", p.id, rev!.id);
    expect((await entryOut(admin(), "products", restored)).warnings).toEqual([notPublic("data.category", facet.id, "draft")]);
  });

  it("the entry itself is not named when it references itself", async () => {
    await createCollection(admin(), { name: "pages", fields: [{ name: "next", type: "reference", collection: "pages" }] });
    const a = await createEntry(admin(), "pages", { data: {} });
    await updateEntry(admin(), "pages", a.id, { data: { next: a.id } });
    const p = await publishEntry(admin(), "pages", a.id);
    expect((await entryOut(admin(), "pages", p)).warnings).toBeUndefined();
  });

  it("does not need another D1 call", async () => {
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: facet.id } });
    const c = countingDb(env.DB);
    const ctx = createCtx({ ...env, DB: c.db }, "https://cms.test", "admin");
    const p = await publishEntry(ctx, "products", d.id);
    const before = c.calls.length;
    expect((await entryOut(ctx, "products", p)).warnings).toHaveLength(1);
    expect(c.calls).toHaveLength(before);
  });

  it("a facet published for a later time warns until its time (checked at the write's clock)", async () => {
    const later = await createEntry(admin(), "facets", { data: { n: "s" }, status: "published", publishedAt: "2030-01-01T00:00:00Z" });
    const d = await createEntry(admin(), "products", { data: { sku: "A", category: later.id } });
    const ctx = at(admin(), "2030-01-02T00:00:00Z");
    expect((await entryOut(ctx, "products", await publishEntry(ctx, "products", d.id))).warnings).toBeUndefined();
  });
});

describe("list pages: hasMore, and total only on request", () => {
  /** `n` published entries of "news", written by SQL; created and published an hour apart, e_0 the oldest. */
  async function seedNews(n: number): Promise<void> {
    const c = await getCollection(admin(), "news");
    const rows = Array.from({ length: n }, (_, i) => {
      const t = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString();
      return { id: `e_${String(i).padStart(12, "0")}`, title: `t${i}`, at: t };
    });
    for (let i = 0; i < rows.length; i += 50) {
      await env.DB.prepare(
        "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at, published_at) " +
          "SELECT json_extract(value, '$.id'), ?, 'published', json_object('title', json_extract(value, '$.title')), " +
          "json_extract(value, '$.at'), json_extract(value, '$.at'), json_extract(value, '$.at') FROM json_each(?)",
      ).bind(c.id, JSON.stringify(rows.slice(i, i + 50))).run();
    }
  }

  it("hasMore at the edges", async () => {
    await seedNews(5);
    const five = await listEntryRecords(pub(), "news", { limit: 5 });
    expect(five.items).toHaveLength(5);
    expect(five.hasMore).toBe(false);
    expect(five).not.toHaveProperty("total");
    expect(Object.keys(five)).toEqual(["items", "limit", "offset", "hasMore"]);
    expect(await listEntryRecords(pub(), "news", { limit: 4 })).toMatchObject({ hasMore: true, limit: 4, offset: 0 });
    expect((await listEntryRecords(pub(), "news", { limit: 4 })).items).toHaveLength(4);
    const last = await listEntryRecords(pub(), "news", { offset: 4, limit: 1 });
    expect(last.items.map((e) => e.id)).toEqual(["e_000000000000"]);
    expect(last.hasMore).toBe(false);
    expect(await listEntryRecords(pub(), "news", { offset: 9 })).toEqual({ items: [], limit: 10, offset: 9, hasMore: false });
  });

  it("limit=100 of 101 entries fetches 101 rows and returns 100", async () => {
    await seedNews(101);
    const m = rowsDb(env.DB);
    const page = await listEntryRecords(createCtx({ ...env, DB: m.db }, "https://cms.test", "public"), "news", { limit: 100 });
    expect(page.items).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]!.id).toBe("e_000000000100");
    const [stmt] = m.trips.flat().filter((s) => s.sql.includes(" FROM entries WHERE collection_id"));
    expect(stmt!.sql).toMatch(/ LIMIT 101 OFFSET 0$/);
    expect((await listEntryRecords(pub(), "news", { limit: 100, offset: 100 })).hasMore).toBe(false);
  });

  it("total only on request", async () => {
    await seedNews(5);
    const withTotal = await listEntryRecords(pub(), "news", { limit: 2, total: true });
    expect(withTotal).toMatchObject({ limit: 2, offset: 0, hasMore: true, total: 5 });
    expect(Object.keys(withTotal)).toEqual(["items", "limit", "offset", "hasMore", "nextOffset", "total"]);
    // The same count 0.15.0 gave (a COUNT(*) over the same WHERE), also with a filter.
    const filtered = await listEntryRecords(pub(), "news", { filter: { title: { in: "t1,t3" } }, total: true });
    expect(filtered).toMatchObject({ hasMore: false, total: 2 });
    expect(filtered.items.map((e) => e.data.title)).toEqual(["t3", "t1"]);
    expect(await listEntryRecords(pub(), "news", { total: false })).not.toHaveProperty("total");
  });

  it("without total the page is one statement; total adds a count statement to the same trip", async () => {
    await seedNews(3);
    const col = await getCollection(admin(), "news");
    const m = rowsDb(env.DB);
    const ctx = createCtx({ ...env, DB: m.db }, "https://cms.test", "public");
    await listEntryRecords(ctx, "news", {}, col);
    const kind = (sql: string) => sql.startsWith("SELECT COUNT(*)") ? "count" : sql.includes(" FROM entries WHERE ") ? "page" : sql;
    expect(m.trips.map((t) => t.map((s) => kind(s.sql)))).toEqual([["page"]]);
    await listEntryRecords(ctx, "news", { total: true }, col);
    expect(m.trips[1]!.map((s) => kind(s.sql))).toEqual(["page", "count"]);
  });
});

describe("write planner", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "prods", fields: [
      { name: "title", type: "text", required: true }, { name: "sku", type: "text", unique: true },
      { name: "maker", type: "reference", collection: "news" },
    ] });
  });
  const rowOf = (id: string) => env.DB.prepare("SELECT * FROM entries WHERE id = ?").bind(id).first<EntryRow>();
  /** startWrite, the check a single write makes (refs and unique values), then finish. */
  const plan = async (ctx: Ctx, id: string, op: WriteOp) => {
    const c = await getCollection(ctx, "prods");
    const s = startWrite(ctx, c, await rowOf(id), op);
    const lookups = await loadLookups(ctx, {
      media: s.refs?.media ?? [], entries: s.refs?.entries.map((r) => r.id) ?? [], users: [],
    });
    const statements = s.store ? uniqueStatements(env.DB, c, s.store.data, s.store.selfId) : [];
    const unique = statements.length ? await env.DB.batch(statements) : [];
    return s.finish({ lookups, unique });
  };
  const fields = (e: unknown) => {
    const f = e as FemtoError;
    return { code: f.code, message: f.message, issues: f.issues, hint: f.hint };
  };

  it("finish returns the errors updateEntry throws", async () => {
    await createEntry(admin(), "prods", { data: { title: "held", sku: "A" } });
    const e = await createEntry(admin(), "prods", { data: { title: "mine", sku: "B" } });
    for (const patch of [
      { data: { title: 5 } }, { data: { maker: "e_000000000000" } }, { data: { sku: "A" } }, { slug: "Bad Slug" },
      { publishedAt: "2027-01-02T00:00:00Z", unpublishAt: "2027-01-01T00:00:00Z" },
    ]) {
      const planned = await plan(admin(), e.id, { op: "edit", patch });
      const thrown = await updateEntry(admin(), "prods", e.id, patch).catch((x: unknown) => x);
      expect(planned).toBeInstanceOf(FemtoError);
      expect(fields(planned)).toEqual(fields(thrown));
    }
  });

  it("a valid patch plans the change updateEntry saves", async () => {
    const e = await createEntry(admin(), "prods", { data: { title: "a", sku: "S" }, status: "published" });
    const patch = { data: { title: "b", sku: null }, slug: "b" };
    const planned = await plan(admin(), e.id, { op: "edit", patch });
    expect(planned).not.toBeInstanceOf(FemtoError);
    await updateEntry(admin(), "prods", e.id, patch);
    const row = (await rowOf(e.id))!;
    expect((planned as PlannedWrite).change).toEqual({
      data: JSON.parse(row.data), status: row.status, slug: row.slug, publishedAt: row.published_at, unpublishAt: row.unpublish_at,
    });
    expect((planned as PlannedWrite).id).toBe(e.id);
  });

  it("edit with a status publishes against the merged data, or leaves a draft unchecked", async () => {
    const d = await createEntry(admin(), "prods", { data: { sku: "D" } });
    const publishing = await plan(admin(), d.id, { op: "edit", patch: { data: { sku: "E" } }, status: "published" });
    expect(publishing).toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.title" })],
    });
    const draft = await plan(admin(), d.id, { op: "edit", patch: { data: { sku: "E" } }, status: "draft" });
    expect(draft).toMatchObject({ change: { status: "draft", data: { sku: "E" } } });
    const ok = await plan(admin(), d.id, { op: "edit", patch: { data: { title: "t" } }, status: "published" });
    expect(ok).toMatchObject({ change: { status: "published", data: { sku: "D", title: "t" } } });
    expect((ok as PlannedWrite).change.publishedAt).not.toBeNull();
  });
});
