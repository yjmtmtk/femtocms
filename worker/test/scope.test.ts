import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCollection, getCollection, listCollections } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import {
  createEntry, getEntryRecord, listEntryRecords, publishEntry, putSingle, requestReview, restoreRevision, unpublishEntry, updateEntry,
} from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { presentEntry, readCollectionEntries } from "../src/core/present";
import { createPreviewUrl } from "../src/core/preview";
import { getRevision, listRevisions } from "../src/core/revisions";
import { assertInScope, inScope, roleIn, scopeOf } from "../src/core/scope";
import { listTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { seedUser, userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
/** Editor A works only in news. */
const a = () => userCtx("editor", "u_a", "a", ["news"]);
/** The same editor without a scope. */
const whole = () => userCtx("editor", "u_a", "a");

const title = [{ name: "title", type: "text" }];
const SCOPE_ERROR = {
  code: "forbidden", message: "This key works only in news",
  hint: "Ask a manager or admin to add this collection to your collections.",
};

let draftId: string; // a columns draft
let pubId: string; // a published columns entry
let privId: string; // a published ledger entry
let newsId: string; // a news draft

beforeEach(async () => {
  await seedUser("u_a", "a", "editor", { collections: ["news"] });
  await createCollection(admin(), {
    name: "news", fields: [...title, { name: "related", type: "reference", collection: "columns" }],
  });
  await createCollection(admin(), { name: "columns", fields: title });
  await createCollection(admin(), { name: "ledger", public: false, fields: title });
  await createCollection(admin(), { name: "about", kind: "single", fields: title });
  draftId = (await createEntry(admin(), "columns", { data: { title: "c draft" } })).id;
  pubId = (await createEntry(admin(), "columns", { data: { title: "c pub" }, status: "published" })).id;
  privId = (await createEntry(admin(), "ledger", { data: { title: "l pub" }, status: "published" })).id;
  newsId = (await createEntry(admin(), "news", { data: { title: "n draft" } })).id;
});

describe("scope helpers", () => {
  it("scopeOf, inScope, roleIn and assertInScope", () => {
    expect(scopeOf(a())).toEqual(["news"]);
    expect(scopeOf(whole())).toBeNull();
    expect(scopeOf(pub())).toBeNull();
    expect(scopeOf(admin())).toBeNull();
    expect(inScope(a(), "news")).toBe(true);
    expect(inScope(a(), "columns")).toBe(false);
    expect(inScope(whole(), "columns")).toBe(true);
    expect(roleIn(a(), "news")).toBe("editor");
    expect(roleIn(a(), "columns")).toBe("public");
    expect(roleIn(whole(), "columns")).toBe("editor");
    expect(roleIn(userCtx("submitter", "u_f", "f", ["news"]), "news")).toBe("public");
    expect(() => assertInScope(a(), "news")).not.toThrow();
    expect(() => assertInScope(a(), "columns")).toThrow(expect.objectContaining(SCOPE_ERROR));
    expect(() => assertInScope(userCtx("editor", "u_b", "b", ["news", "events"]), "x"))
      .toThrow(expect.objectContaining({ message: "This key works only in news, events" }));
  });
});

describe("a scoped editor", () => {
  it("works in its collections only", async () => {
    await createEntry(a(), "news", { data: { title: "n" }, status: "published" });
    await expect(createEntry(a(), "columns", { data: { title: "c" } })).rejects.toMatchObject(SCOPE_ERROR);
    // Reads as a visitor: the published entry only, whatever it asks for.
    expect((await listEntryRecords(a(), "columns", { status: "draft" })).items.map((e) => e.id)).toEqual([pubId]);
    await expect(getEntryRecord(a(), "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    expect((await listCollections(a())).map((c) => c.name)).toEqual(["news"]);
  });

  it("reads outside its scope what a visitor reads", async () => {
    await expect(getEntryRecord(a(), "columns", draftId)).rejects.toMatchObject({ code: "not_found" });
    expect((await getEntryRecord(a(), "columns", pubId)).id).toBe(pubId);
    expect((await listEntryRecords(a(), "columns", { status: "all" })).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listEntryRecords(a(), "ledger", {})).rejects.toMatchObject({ code: "not_found" });
    await expect(getCollection(a(), "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await getCollection(a(), "columns")).name).toBe("columns");
    // Authorship is for staff: outside the scope it is left out, as for a visitor.
    const shown = await presentEntry(a(), await getCollection(a(), "columns"), await getEntryRecord(a(), "columns", pubId), {});
    expect(shown).not.toHaveProperty("createdBy");
    const own = await presentEntry(a(), await getCollection(a(), "news"), await getEntryRecord(a(), "news", newsId), {});
    expect(own).toHaveProperty("createdBy");
    // In its scope it reads drafts.
    expect((await listEntryRecords(a(), "news", { status: "draft" })).items.map((e) => e.id)).toEqual([newsId]);
  });

  it("is refused every write outside its scope, before anything about the collection is told", async () => {
    const refused = [
      () => updateEntry(a(), "columns", draftId, { data: { title: "x" } }),
      () => publishEntry(a(), "columns", draftId),
      () => unpublishEntry(a(), "columns", pubId),
      () => requestReview(a(), "columns", draftId),
      () => trashEntry(a(), "columns", draftId),
      () => restoreRevision(a(), "columns", draftId, "r_000000000000"),
      () => putSingle(a(), "about", { data: { title: "x" } }),
      () => createEntry(a(), "no-such", { data: {} }),
      () => updateEntry(a(), "ledger", "no-such", {}),
      async () => saveEntries(a(), "columns", [{ id: draftId, data: { title: "x" } }],
        await env.DB.batch(batchReads(env.DB, "columns", [{ id: draftId }]))),
      () => createPreviewUrl(a(), "columns", draftId),
      () => createPreviewUrl(a(), "columns", pubId),
    ];
    for (const f of refused) await expect(f()).rejects.toMatchObject(SCOPE_ERROR);
    expect((await getEntryRecord(admin(), "columns", draftId)).data).toEqual({ title: "c draft" });
  });

  it("finds no revisions outside its scope, as a visitor finds no drafts", async () => {
    await updateEntry(admin(), "columns", pubId, { data: { title: "c pub 2" } });
    const [rev] = await listRevisions(admin(), "columns", pubId);
    await expect(listRevisions(a(), "columns", pubId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getRevision(a(), "columns", pubId, rev!.id)).rejects.toMatchObject({ code: "not_found" });
    await updateEntry(a(), "news", newsId, { data: { title: "n2" } });
    expect(await listRevisions(a(), "news", newsId)).toHaveLength(1);
  });

  it("expand outside the scope shows what a visitor sees", async () => {
    const draftRef = await createEntry(admin(), "news", { data: { title: "to draft", related: draftId }, status: "published" });
    const pubRef = await createEntry(admin(), "news", { data: { title: "to pub", related: pubId }, status: "published" });
    const page = await readCollectionEntries(a(), "news", { status: "all", expand: ["related"] });
    if (!("items" in page)) throw new Error("expected a list");
    const byId = new Map(page.items.map((e) => [e.id, e]));
    expect(byId.get(draftRef.id)!.data.related).toBeNull(); // the columns draft is not shown
    const expanded = byId.get(pubRef.id)!.data.related as Record<string, unknown>;
    expect(expanded).toMatchObject({ id: pubId, data: { title: "c pub" } });
    expect(expanded).not.toHaveProperty("createdBy"); // authorship of an out-of-scope entry stays hidden
    expect(byId.get(pubRef.id)).toHaveProperty("createdBy"); // the in-scope entry keeps it
    // Unscoped, the draft expands.
    const all = await readCollectionEntries(whole(), "news", { status: "all", expand: ["related"] });
    if (!("items" in all)) throw new Error("expected a list");
    expect((all.items.find((e) => e.id === draftRef.id)!.data.related as { id: string }).id).toBe(draftId);
  });

  it("the trash list holds the scope's entries and media, never collections; out-of-scope restore is forbidden", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.DB.prepare("UPDATE media SET deleted_at = ? WHERE id = ?").bind("2026-12-01T00:00:00.000Z", m.id).run();
    await trashEntry(admin(), "news", newsId);
    await trashEntry(admin(), "columns", draftId);
    await trashCollection(admin(), "ledger");
    const items = await listTrash(a());
    expect(items.map((i) => i.id).sort()).toEqual([newsId, m.id].sort());
    expect((await listTrash(whole())).map((i) => i.type).sort()).toEqual(["collection", "entry", "entry", "media"]);
    await expect(restoreFromTrash(a(), draftId)).rejects.toMatchObject(SCOPE_ERROR);
    await expect(restoreFromTrash(a(), pubId)).rejects.toMatchObject(SCOPE_ERROR); // live, out of scope: refused all the same
    expect((await restoreFromTrash(a(), newsId)).id).toBe(newsId);
  });
});

describe("an unscoped editor is unchanged", () => {
  it("reads and writes everywhere", async () => {
    expect((await listCollections(whole())).map((c) => c.name)).toEqual(["about", "columns", "ledger", "news"]);
    expect((await getEntryRecord(whole(), "columns", draftId)).id).toBe(draftId);
    expect((await getEntryRecord(whole(), "ledger", privId)).id).toBe(privId);
    expect((await listEntryRecords(whole(), "columns", { status: "draft" })).items.map((e) => e.id)).toEqual([draftId]);
    await createEntry(whole(), "columns", { data: { title: "c" } });
    await updateEntry(whole(), "columns", draftId, { data: { title: "x" } });
    await publishEntry(whole(), "columns", draftId);
    await unpublishEntry(whole(), "columns", draftId);
    await requestReview(whole(), "columns", draftId);
    await createPreviewUrl(whole(), "columns", draftId);
    expect(await listRevisions(whole(), "columns", draftId)).not.toHaveLength(0);
    await trashEntry(whole(), "columns", draftId);
    await restoreFromTrash(whole(), draftId);
  });
});

describe("other scoped roles", () => {
  const readerIn = (collections: string[]): Ctx => userCtx("reader", "u_r", "r", collections);

  it("a scoped reader reads its private collection, and others as a visitor", async () => {
    expect((await getEntryRecord(readerIn(["ledger"]), "ledger", privId)).id).toBe(privId);
    expect((await listCollections(readerIn(["ledger"]))).map((c) => c.name)).toEqual(["ledger"]);
    await expect(getEntryRecord(readerIn(["news"]), "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    await expect(createEntry(readerIn(["news"]), "columns", { data: {} })).rejects.toMatchObject(SCOPE_ERROR);
  });

  it("a submitter reads as a visitor everywhere, its scope included", async () => {
    const form = userCtx("submitter", "u_f", "f", ["ledger"]);
    expect((await listCollections(form)).map((c) => c.name)).toEqual((await listCollections(pub())).map((c) => c.name));
    await expect(getEntryRecord(form, "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getCollection(form, "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await listEntryRecords(form, "columns", { status: "draft" })).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listTrash(form)).rejects.toMatchObject({ code: "forbidden" });
    await expect(createEntry(form, "columns", { data: {} })).rejects.toMatchObject({ code: "forbidden", message: "This key works only in ledger" });
  });
});
