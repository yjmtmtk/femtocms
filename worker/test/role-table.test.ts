import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { assertStaffIn } from "../src/core/access";
import { readBalance } from "../src/core/balance";
import { batchReads, saveEntries } from "../src/core/batch";
import { listActivity } from "../src/core/activity";
import { createCollection, getCollection, listCollections, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import {
  createEntry, getEntryRecord, listEntryRecords, publishEntry, putSingle, requestReview, restoreRevision, unpublishEntry, updateEntry,
} from "../src/core/entries";
import type { FemtoError } from "../src/core/errors";
import { getMediaRecord, listMedia, updateMedia, uploadMedia } from "../src/core/media";
import { trashMediaMany } from "../src/core/media-delete";
import { getUsage, pruneMedia } from "../src/core/media-usage";
import { presentEntry, readCollectionEntries } from "../src/core/present";
import { createPreviewUrl } from "../src/core/preview";
import { getRevision, listRevisions } from "../src/core/revisions";
import { assertRoleIn, collectionsAtLeast, publicMediaRole, readRoleIn, restrictedNames, roleIn } from "../src/core/role-table";
import { readStats } from "../src/core/stats";
import { listTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

const admin = () => createCtx(env, ORIGIN, "admin");
const pub = () => createCtx(env, ORIGIN, "public");
/** Editor A works only in news. */
const a = () => userCtx({ news: "editor" }, "u_a", "a");
/** The same editor in every collection. */
const whole = () => userCtx({ "*": "editor" }, "u_a", "a");

const title = [{ name: "title", type: "text" }];
/** The refusal of a write in a collection where A has no role. */
const noRole = (c: string, roles = "editor in news") => ({
  code: "forbidden", message: `This key has no role in "${c}"`,
  hint: `Your roles: ${roles}. Ask a manager or admin to give you a role in "${c}".`,
});

let draftId: string; // a columns draft
let pubId: string; // a published columns entry
let privId: string; // a published ledger entry
let newsId: string; // a news draft

beforeEach(async () => {
  await seedUser("u_a", "a", "editor", { collections: ["news"] }); // the stored row only names the user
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

describe("role-table helpers", () => {
  it("role-table helpers", () => {
    const t = userCtx({ "*": "reader", news: "editor", payroll: "visitor" }, "u_t", "t");
    expect([roleIn(t, "news"), roleIn(t, "column"), roleIn(t, "payroll")]).toEqual(["editor", "reader", "public"]);
    expect(readRoleIn(userCtx({ inquiries: "submitter" }, "u_s", "s"), "inquiries")).toBe("public");
    expect(roleIn(userCtx({ inquiries: "submitter" }, "u_s", "s"), "inquiries")).toBe("submitter");
    expect(collectionsAtLeast(userCtx({ "*": "editor", payroll: "reader", hr: "visitor" }, "u", "u"), "editor")).toEqual({ all: true, except: ["hr", "payroll"] });
    expect(collectionsAtLeast(userCtx({ "*": "editor", payroll: "reader", hr: "visitor" }, "u", "u"), "reader")).toEqual({ all: true, except: ["hr"] });
    expect(collectionsAtLeast(userCtx({ news: "editor", column: "contributor" }, "u", "u"), "editor")).toEqual({ all: false, only: ["news"] });
    expect(collectionsAtLeast(userCtx({ news: "editor", column: "contributor" }, "u", "u"), "contributor")).toEqual({ all: false, only: ["column", "news"] });
    const e = (() => { try { assertRoleIn(userCtx({ news: "editor" }, "u", "u"), "column"); } catch (x) { return x as FemtoError; } })()!;
    expect([e.code, e.message, e.hint]).toEqual(["forbidden", 'This key has no role in "column"', 'Your roles: editor in news. Ask a manager or admin to give you a role in "column".']);
    const s = (() => { try { assertStaffIn(t, "column"); } catch (x) { return x as FemtoError; } })()!;
    expect(s.message).toBe("This operation requires the contributor, editor, manager or admin role");
    expect(s.hint).toMatch(/^Your role in "column" is reader\. /);
    // A table of one entry gets the hint as before.
    const r = (() => { try { assertStaffIn(userCtx({ "*": "reader" }, "u", "u"), "column"); } catch (x) { return x as FemtoError; } })()!;
    expect(r.hint).toBe("A reader can only read published entries. Ask a contributor or editor there to do this, or whoever manages you (a manager or admin, or the delegate who invited you) to change your roles.");
    expect(assertStaffIn(t, "news")).toBe("editor");
  });

  it("a context without a user answers with its own role everywhere", () => {
    const adm = admin(), p = pub();
    expect([roleIn(adm, "news"), roleIn(p, "news")]).toEqual(["admin", "public"]);
    expect(collectionsAtLeast(adm, "editor")).toEqual({ all: true, except: [] });
    expect(collectionsAtLeast(p, "reader")).toEqual({ all: false, only: [] });
    expect(publicMediaRole(adm)).toBe("editor");
    expect(publicMediaRole(p)).toBeNull();
    expect(() => assertRoleIn(adm, "news")).not.toThrow();
  });
});

describe("an editor in one collection", () => {
  it("works in its collections only", async () => {
    await createEntry(a(), "news", { data: { title: "n" }, status: "published" });
    await expect(createEntry(a(), "columns", { data: { title: "c" } })).rejects.toMatchObject(noRole("columns"));
    // Reads as a visitor: the published entry only; asking for drafts is refused (no role there).
    expect((await listEntryRecords(a(), "columns", {})).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listEntryRecords(a(), "columns", { status: "draft" })).rejects.toMatchObject({
      code: "forbidden", message: 'Drafts are not visible to you in "columns", so status=draft cannot be used',
      hint: expect.stringMatching(/^You have no role in "columns": /),
    });
    await expect(getEntryRecord(a(), "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    expect((await listCollections(a())).map((c) => c.name)).toEqual(["news"]);
  });

  it("reads where it has no role what a visitor reads", async () => {
    await expect(getEntryRecord(a(), "columns", draftId)).rejects.toMatchObject({ code: "not_found" });
    expect((await getEntryRecord(a(), "columns", pubId)).id).toBe(pubId);
    expect((await listEntryRecords(a(), "columns", { status: "published" })).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listEntryRecords(a(), "ledger", {})).rejects.toMatchObject({ code: "not_found" });
    await expect(getCollection(a(), "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await getCollection(a(), "columns")).name).toBe("columns");
    // Authorship is for staff: where it has no role it is left out, as for a visitor.
    const shown = await presentEntry(a(), await getCollection(a(), "columns"), await getEntryRecord(a(), "columns", pubId), {});
    expect(shown).not.toHaveProperty("createdBy");
    const own = await presentEntry(a(), await getCollection(a(), "news"), await getEntryRecord(a(), "news", newsId), {});
    expect(own).toHaveProperty("createdBy");
    // In its collection it reads drafts.
    expect((await listEntryRecords(a(), "news", { status: "draft" })).items.map((e) => e.id)).toEqual([newsId]);
  });

  it("is refused every write where it has no role, before anything about the collection is told", async () => {
    const refused: [string, () => Promise<unknown>][] = [
      ["columns", () => updateEntry(a(), "columns", draftId, { data: { title: "x" } })],
      ["columns", () => publishEntry(a(), "columns", draftId)],
      ["columns", () => unpublishEntry(a(), "columns", pubId)],
      ["columns", () => requestReview(a(), "columns", draftId)],
      ["columns", () => trashEntry(a(), "columns", draftId)],
      ["columns", () => restoreRevision(a(), "columns", draftId, "r_000000000000")],
      ["about", () => putSingle(a(), "about", { data: { title: "x" } })],
      ["no-such", () => createEntry(a(), "no-such", { data: {} })],
      ["ledger", () => updateEntry(a(), "ledger", "no-such", {})],
      ["columns", async () => saveEntries(a(), "columns", [{ id: draftId, data: { title: "x" } }],
        await env.DB.batch(batchReads(env.DB, "columns", [{ id: draftId }])))],
      ["columns", () => createPreviewUrl(a(), "columns", draftId)],
      ["columns", () => createPreviewUrl(a(), "columns", pubId)],
    ];
    for (const [c, f] of refused) await expect(f()).rejects.toMatchObject(noRole(c));
    expect((await getEntryRecord(admin(), "columns", draftId)).data).toEqual({ title: "c draft" });
  });

  it("finds no revisions where it has no role, as a visitor finds no drafts", async () => {
    await updateEntry(admin(), "columns", pubId, { data: { title: "c pub 2" } });
    const [rev] = await listRevisions(admin(), "columns", pubId);
    await expect(listRevisions(a(), "columns", pubId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getRevision(a(), "columns", pubId, rev!.id)).rejects.toMatchObject({ code: "not_found" });
    await updateEntry(a(), "news", newsId, { data: { title: "n2" } });
    expect(await listRevisions(a(), "news", newsId)).toHaveLength(1);
  });

  it("expand where it has no role shows what a visitor sees", async () => {
    const draftRef = await createEntry(admin(), "news", { data: { title: "to draft", related: draftId }, status: "published" });
    const pubRef = await createEntry(admin(), "news", { data: { title: "to pub", related: pubId }, status: "published" });
    const page = await readCollectionEntries(a(), "news", { status: "all", expand: ["related"] });
    if (!("items" in page)) throw new Error("expected a list");
    const byId = new Map(page.items.map((e) => [e.id, e]));
    expect(byId.get(draftRef.id)!.data.related).toBeNull(); // the columns draft is not shown
    const expanded = byId.get(pubRef.id)!.data.related as Record<string, unknown>;
    expect(expanded).toMatchObject({ id: pubId, data: { title: "c pub" } });
    expect(expanded).not.toHaveProperty("createdBy"); // authorship of an entry where it has no role stays hidden
    expect(byId.get(pubRef.id)).toHaveProperty("createdBy"); // the entry in its collection keeps it
    // With "*", the draft expands.
    const all = await readCollectionEntries(whole(), "news", { status: "all", expand: ["related"] });
    if (!("items" in all)) throw new Error("expected a list");
    expect((all.items.find((e) => e.id === draftRef.id)!.data.related as { id: string }).id).toBe(draftId);
  });

  it("the trash list holds its collection's entries and media, never collections; restore where it has no role is forbidden", async () => {
    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    await env.DB.prepare("UPDATE media SET deleted_at = ? WHERE id = ?").bind("2026-12-01T00:00:00.000Z", m.id).run();
    await trashEntry(admin(), "news", newsId);
    await trashEntry(admin(), "columns", draftId);
    await trashCollection(admin(), "ledger");
    const items = await listTrash(a());
    expect(items.map((i) => i.id).sort()).toEqual([newsId, m.id].sort());
    expect((await listTrash(whole())).map((i) => i.type).sort()).toEqual(["collection", "entry", "entry", "media"]);
    await expect(restoreFromTrash(a(), draftId)).rejects.toMatchObject(noRole("columns"));
    await expect(restoreFromTrash(a(), pubId)).rejects.toMatchObject(noRole("columns")); // live, no role there: refused all the same
    expect((await restoreFromTrash(a(), newsId)).id).toBe(newsId);
  });
});

describe("an editor with \"*\" is unchanged", () => {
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

describe("other tables of named collections", () => {
  const readerIn = (collections: string[]): Ctx => userCtx(Object.fromEntries(collections.map((c) => [c, "reader" as const])), "u_r", "r");

  it("a reader of named collections reads its private collection, and others as a visitor", async () => {
    expect((await getEntryRecord(readerIn(["ledger"]), "ledger", privId)).id).toBe(privId);
    expect((await listCollections(readerIn(["ledger"]))).map((c) => c.name)).toEqual(["ledger"]);
    await expect(getEntryRecord(readerIn(["news"]), "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    await expect(createEntry(readerIn(["news"]), "columns", { data: {} })).rejects.toMatchObject(noRole("columns", "reader in news"));
  });

  it("a submitter reads as a visitor everywhere, its own collections included", async () => {
    const form = userCtx({ ledger: "submitter" }, "u_f", "f");
    expect((await listCollections(form)).map((c) => c.name)).toEqual((await listCollections(pub())).map((c) => c.name));
    await expect(getEntryRecord(form, "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getCollection(form, "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await listEntryRecords(form, "columns", {})).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listEntryRecords(form, "columns", { status: "draft" })).rejects.toMatchObject({
      code: "forbidden", hint: expect.stringMatching(/^You have no role in "columns": /), // a submitter in ledger only
    });
    await expect(listEntryRecords(form, "ledger", { status: "draft" })).rejects.toMatchObject({ code: "not_found" }); // private: the lookup comes first
    await expect(listEntryRecords(userCtx({ columns: "submitter" }, "u_g", "g"), "columns", { status: "draft" })).rejects.toMatchObject({
      code: "forbidden", hint: expect.stringMatching(/^A submitter key reads what a visitor reads: /),
    });
    await expect(listTrash(form)).rejects.toMatchObject({ code: "forbidden" });
    await expect(createEntry(form, "columns", { data: {} })).rejects.toMatchObject(noRole("columns", "submitter in ledger"));
  });
});

describe("per collection", () => {
  const readerEditor = () => userCtx({ "*": "reader", news: "editor" }, "u_t", "t");

  it('{ "*": reader, news: editor } publishes in news, reads but cannot write in columns, reads private collections', async () => {
    await createEntry(readerEditor(), "news", { data: { title: "n" }, status: "published" });
    const refused = await createEntry(readerEditor(), "columns", { data: { title: "c" } }).catch((e: unknown) => e as FemtoError);
    expect(refused).toMatchObject({ code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role" });
    expect((refused as FemtoError).hint).toMatch(/^Your role in "columns" is reader\. /);
    expect((await listEntryRecords(readerEditor(), "columns", {})).items.map((e) => e.id)).toEqual([pubId]);
    await expect(listEntryRecords(readerEditor(), "columns", { status: "all" })).rejects.toMatchObject({
      code: "forbidden", hint: expect.stringMatching(/^Your role in "columns" is reader: /),
    });
    expect((await listCollections(readerEditor())).map((c) => c.name)).toContain("ledger");
    expect((await getEntryRecord(readerEditor(), "ledger", privId)).id).toBe(privId);
  });

  it('{ "*": editor, ledger: reader } reads ledger but cannot write there', async () => {
    const t = userCtx({ "*": "editor", ledger: "reader" }, "u_t", "t");
    const draft = await createEntry(admin(), "ledger", { data: { title: "l draft" } });
    expect((await getEntryRecord(t, "ledger", privId)).id).toBe(privId);
    await expect(getEntryRecord(t, "ledger", draft.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(updateEntry(t, "ledger", privId, { data: { title: "x" } })).rejects.toMatchObject({ code: "forbidden" });
    await updateEntry(t, "columns", draftId, { data: { title: "x" } }); // "*" still edits elsewhere
  });

  it('{ "*": editor, ledger: visitor } reads ledger as a visitor', async () => {
    const t = userCtx({ "*": "editor", ledger: "visitor" }, "u_t", "t");
    await expect(getCollection(t, "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await listCollections(t)).map((c) => c.name)).not.toContain("ledger");
    expect((await listCollections(t)).map((c) => c.name)).toContain("columns");
    await expect(createEntry(t, "ledger", { data: { title: "x" } })).rejects.toMatchObject(noRole("ledger", "editor in every other collection; none in ledger"));
  });

  it("expand into a reader collection and into a visitor collection shows what that role sees", async () => {
    await createCollection(admin(), { name: "notes", fields: [...title, { name: "ref", type: "reference", collection: "ledger" }] });
    const note = await createEntry(admin(), "notes", { data: { title: "n", ref: privId }, status: "published" });
    const related = async (ctx: Ctx) => {
      const page = await readCollectionEntries(ctx, "notes", { expand: ["ref"] });
      if (!("items" in page)) throw new Error("expected a list");
      return page.items.find((e) => e.id === note.id)!.data.ref;
    };
    const asReader = await related(userCtx({ "*": "reader", notes: "editor" }, "u_t", "t"));
    expect(asReader).toEqual(await related(userCtx("reader", "u_r", "r")));
    expect(asReader).toMatchObject({ id: privId });
    const asVisitor = await related(userCtx({ notes: "editor" }, "u_t", "t"));
    expect(asVisitor).toEqual(await related(pub()));
    expect(asVisitor).not.toMatchObject({ id: privId });
  });

  it("stats and balance on a reader collection answer as for a reader", async () => {
    await createCollection(admin(), {
      name: "stock", public: false,
      fields: [{ name: "qty", type: "number", integer: true, balance: { min: 0 } }],
    });
    await createEntry(admin(), "stock", { data: { qty: 5 }, status: "published" });
    await createEntry(admin(), "stock", { data: { qty: 2 } });
    const t = userCtx({ "*": "reader", news: "editor" }, "u_t", "t"), r = userCtx("reader", "u_r", "r");
    expect(await readStats(t, "stock", { fields: ["qty"] })).toEqual(await readStats(r, "stock", { fields: ["qty"] }));
    expect((await readStats(t, "stock", { fields: ["qty"] })).entries).toBe(1); // drafts are for staff
    await expect(readStats(t, "stock", { fields: ["qty"], status: "all" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await readBalance(t, "stock", {})).toEqual(await readBalance(r, "stock", {}));
  });

  it('a visitor entry applies to a collection created after the table, and "*" reaches new collections', async () => {
    const t = userCtx({ "*": "reader", payroll: "visitor" }, "u_t", "t");
    await createCollection(admin(), { name: "payroll", public: false, fields: title });
    await createCollection(admin(), { name: "blog", public: false, fields: title });
    await expect(getCollection(t, "payroll")).rejects.toMatchObject({ code: "not_found" });
    expect((await getCollection(t, "blog")).name).toBe("blog");
  });

  it("revisions and preview need a staff role in the collection", async () => {
    const t = readerEditor();
    await updateEntry(admin(), "columns", pubId, { data: { title: "c pub 2" } });
    await expect(listRevisions(t, "columns", pubId)).rejects.toMatchObject({ code: "not_found" });
    await expect(createPreviewUrl(t, "columns", draftId)).rejects.toMatchObject({ code: "forbidden" });
    await updateEntry(t, "news", newsId, { data: { title: "n2" } });
    expect(await listRevisions(t, "news", newsId)).toHaveLength(1);
    await createPreviewUrl(t, "news", newsId);
  });
});

describe("per collection: media, trash, log", () => {
  // news (made private here), column and payroll are private collections, so each may own files.
  let image: string; // a public image, recent
  let oldPublic: string; // an unused public file, two hours old
  let newsFile: string; // unused, private to news, two hours old
  let columnFile: string; // private to column, recent
  let payrollFile: string; // unused, private to payroll, two hours old
  const at = (hoursAgo: number): Ctx => ({ ...admin(), now: () => new Date(Date.now() - hoursAgo * 3600_000) });
  const upload = async (hoursAgo: number, opts: { private?: string } = {}) =>
    (await uploadMedia(at(hoursAgo), { bytes: fixtures.png, filename: "f.png" }, opts)).id;
  const uploadedBy = (userId: string, ...ids: string[]) =>
    env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE media SET created_by = ? WHERE id = ?").bind(userId, id)));

  beforeEach(async () => {
    await updateCollection(admin(), "news", { public: false });
    await createCollection(admin(), { name: "column", public: false, fields: title });
    await createCollection(admin(), { name: "payroll", public: false, fields: title });
    image = await upload(0);
    oldPublic = await upload(2);
    newsFile = await upload(2, { private: "news" });
    columnFile = await upload(0, { private: "column" });
    payrollFile = await upload(2, { private: "payroll" });
    await createEntry(admin(), "column", { data: { title: "c" } });
    await createEntry(admin(), "payroll", { data: { title: "p" } });
  });

  it('{ "*": reader, news: editor } lists media, cannot prune, has contributor rights on public media and editor rights on news files', async () => {
    const t = userCtx({ "*": "reader", news: "editor" }, "u_t", "t");
    expect((await listMedia(t, {})).items.map((m) => m.id)).not.toContain(payrollFile); // a reader: no entry holds it
    await uploadedBy("u_t", columnFile, payrollFile); // a reader opens its own uploads
    expect((await listMedia(t, {})).items.map((m) => m.id)).toContain(payrollFile);
    const prune = await pruneMedia(t, {}).catch((e: unknown) => e as FemtoError);
    expect(prune).toMatchObject({
      code: "forbidden", message: 'Pruning media requires "*": editor, or the manager or admin role (media is shared across collections)',
      hint: 'An editor in some collections moves only media it uploaded that no entry uses (delete media with its ids). Ask a user with "*": editor, a manager or an admin to prune.',
    });
    await expect(updateMedia(t, image, { alt: "x" })).rejects.toMatchObject({ code: "forbidden" });
    expect((await updateMedia(t, newsFile, { alt: "x" })).alt).toBe("x");
    await expect(updateMedia(t, columnFile, { alt: "x" })).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining('you are reader in "column"') });
    expect((await getMediaRecord(t, columnFile)).id).toBe(columnFile);
  });

  it('{ "*": editor, payroll: reader } has editor rights on public media, and prune leaves payroll files alone', async () => {
    const t = userCtx({ "*": "editor", payroll: "reader" }, "u_t", "t");
    await uploadedBy("u_t", payrollFile); // so it opens for t, a reader in payroll
    expect((await updateMedia(t, image, { alt: "x" })).alt).toBe("x");
    // The refusal names the role in the file's collection, not "*": editor (which this user has).
    await expect(updateMedia(t, payrollFile, { alt: "x" })).rejects.toMatchObject({
      code: "forbidden",
      message: 'Changing a file private to "payroll" (alt text, making it public, replacing the file or restoring a version) requires the editor role or above there: you are reader in "payroll"',
      hint: 'Upload a new file instead, or ask an editor of "payroll", a manager or an admin to change it.',
    });
    const pruned = await pruneMedia(t, { apply: true });
    expect(pruned.items.map((i) => i.id).sort()).toEqual([oldPublic, newsFile].sort());
    expect((await getMediaRecord(admin(), payrollFile)).id).toBe(payrollFile); // still live
  });

  it('{ "*": editor, payroll: reader } cannot move payroll\'s private files to the trash, with or without force; public media moves', async () => {
    const t = userCtx({ "*": "editor", payroll: "reader" }, "u_t", "t");
    // payrollFile has no uploader on record and no entry holds it: a reader in payroll cannot open it, so it is missing.
    for (const ids of [[payrollFile], [oldPublic, payrollFile]]) {
      for (const force of [false, true]) {
        await expect(trashMediaMany(t, ids, { force })).rejects.toMatchObject({
          code: "not_found", message: `Media not found (or already in the trash): ${payrollFile}`,
          hint: "See the existing media with media list, or list_media over MCP; nothing was moved.",
        });
      }
    }
    // Once a published payroll entry holds it, the reader opens it, and the refusal says why it cannot move it.
    await createEntry(admin(), "payroll", { data: { title: payrollFile }, status: "published" });
    const hint = "Leave them, or ask an editor of their collection, a manager or an admin to do this.";
    for (const ids of [[payrollFile], [oldPublic, payrollFile]]) {
      await expect(trashMediaMany(t, ids)).rejects.toMatchObject({
        code: "forbidden", hint,
        message: `Files private to collections where you are not an editor move only when you uploaded them (not ${payrollFile}); nothing was moved`,
      });
      await expect(trashMediaMany(t, ids, { force: true })).rejects.toMatchObject({
        code: "forbidden", hint,
        message: `Files private to collections where you are not an editor cannot be moved with force (${payrollFile}); nothing was moved`,
      });
    }
    expect((await getMediaRecord(admin(), payrollFile)).id).toBe(payrollFile); // still live
    expect(await trashMediaMany(t, [oldPublic, newsFile])).toEqual({ trashed: [oldPublic, newsFile] });
    // The plain "*": editor still moves every file, private ones included (with force: the entry above uses it).
    expect(await trashMediaMany(whole(), [payrollFile], { force: true })).toEqual({ trashed: [payrollFile] });
  });

  it('usage counts entries, revisions and media only of the collections the user reads; "*": editor answers as an admin does', async () => {
    await updateEntry(admin(), "payroll", (await listEntryRecords(admin(), "payroll", { status: "all" })).items[0]!.id, { data: { title: "p2" } });
    const all = await getUsage(admin());
    expect(await getUsage(whole())).toEqual(all);
    const t = await getUsage(userCtx({ "*": "editor", payroll: "visitor" }, "u_t", "t"));
    expect(t.entries.count).toBe(all.entries.count - 1); // payroll's one entry
    expect(t.entries.drafts).toBe(all.entries.drafts - 1);
    expect(t.entries.revisions).toBe(all.entries.revisions - 1); // payroll's one revision
    expect(t.media.count).toBe(all.media.count - 1); // payrollFile
    expect(t.media.bytes).toBeLessThan(all.media.bytes);
    expect(t.database).toEqual(all.database); // the site's own size
  });

  it('the trash lists entries where the user is contributor or above, and collections only through "*"', async () => {
    const n = await createEntry(admin(), "news", { data: { title: "n" } });
    const c = await createEntry(admin(), "column", { data: { title: "c" }, status: "published" }); // a contributor's trash holds published entries
    await trashEntry(admin(), "news", n.id);
    await trashEntry(admin(), "column", c.id);
    await createCollection(admin(), { name: "blog", fields: title });
    await createCollection(admin(), { name: "old-payroll", fields: title });
    await trashCollection(admin(), "blog");
    await trashCollection(admin(), "old-payroll");
    const ids = async (ctx: Ctx) => (await listTrash(ctx)).map((i) => i.id).sort();
    const blog = (await listTrash(admin())).find((i) => i.type === "collection" && i.title === "blog")!.id;
    expect(await ids(userCtx({ news: "editor", column: "contributor" }, "u_t", "t"))).toEqual([n.id, c.id].sort());
    expect(await ids(userCtx({ "*": "editor", "old-payroll": "reader" }, "u_t", "t"))).toEqual([n.id, c.id, blog].sort());
    expect(await ids(userCtx({ "*": "reader", news: "editor" }, "u_t", "t"))).toEqual([n.id]);
  });

  it("the log shows rows of collections where the user is contributor or editor, plus public media", async () => {
    const rows = async (ctx: Ctx) => (await listActivity(ctx, { limit: 100 })).items;
    const a = await rows(userCtx({ "*": "reader", news: "editor" }, "u_t", "t"));
    const b = await rows(userCtx({ "*": "editor", payroll: "reader" }, "u_t", "t"));
    const collections = (items: typeof a) => [...new Set(items.map((i) => i.collection))].sort();
    expect(collections(a)).toEqual(["news", null].sort());
    expect(a.some((i) => i.targetType === "media" && i.collection === null)).toBe(true);
    expect(collections(b)).not.toContain("payroll");
    expect(collections(b)).toContain("column");
    expect(collections(b)).toContain(null);
    for (const i of [...a, ...b]) expect([i.keyId, i.connection]).toEqual([null, null]);
  });
});

describe("restricted collections (0.37.0)", () => {
  const R = ["ledger"];
  const thrown = (f: () => void) => { try { f(); } catch (x) { return x as FemtoError; } return null; };

  it("restrictedNames reads the restricted collections, live or in the trash, sorted", async () => {
    expect(await restrictedNames(admin())).toEqual([]);
    await createCollection(admin(), { name: "hr", public: false, restricted: true, fields: title });
    await updateCollection(admin(), "ledger", { restricted: true });
    expect(await restrictedNames(admin())).toEqual(["hr", "ledger"]);
    await trashCollection(admin(), "hr");
    expect(await restrictedNames(admin())).toEqual(["hr", "ledger"]);
  });

  it('a "*" of reader, contributor or editor does not reach a restricted collection; a named entry, a manager and an admin do', async () => {
    const t = userCtx({ "*": "editor" }, "u_t", "t", undefined, { restricted: R });
    expect(t.user!.roles).toEqual({ "*": "editor", ledger: "visitor" });
    expect(t.user!.storedRoles).toEqual({ "*": "editor" });
    expect(t.user!.hidden).toEqual(["ledger"]);
    expect([roleIn(t, "ledger"), readRoleIn(t, "ledger"), roleIn(t, "news")]).toEqual(["public", "public", "editor"]);
    expect(collectionsAtLeast(t, "reader")).toEqual({ all: true, except: ["ledger"] });
    expect(publicMediaRole(t)).toBe("editor");
    // Hidden: once known non-public, a write is judged by "*" as an unknown name is (and its lookup finds none); not known
    // yet, it is refused as a collection without a role is, never passed.
    expect(assertRoleIn(t, "ledger", { public: false })).toBe("editor");
    expect(assertRoleIn(t, "ledger", null)).toBe("editor");
    const e = thrown(() => assertRoleIn(t, "ledger"))!;
    expect([e.code, e.message]).toEqual(["forbidden", 'This key has no role in "ledger"']);
    expect(thrown(() => assertRoleIn(t, "ledger", { public: true }))!.code).toBe("forbidden");
    await expect(getCollection(t, "ledger")).rejects.toMatchObject({ code: "not_found" });
    expect((await listCollections(t)).map((c) => c.name)).not.toContain("ledger");
    await expect(createEntry(t, "ledger", { data: { title: "x" } })).rejects.toMatchObject({ code: "not_found", message: 'Collection "ledger" not found' });
    const named = userCtx({ "*": "editor", ledger: "reader" }, "u_n", "n", undefined, { restricted: R });
    expect([roleIn(named, "ledger"), named.user!.hidden]).toEqual(["reader", []]);
    for (const who of ["manager", "admin"] as const) {
      const m = userCtx(who, `u_${who}`, who, undefined, { restricted: R });
      expect([roleIn(m, "ledger"), m.user!.hidden], who).toEqual([who, []]);
    }
    // A table without "*" is not expanded, and a context without a user keeps its own role.
    expect(userCtx({ news: "editor" }, "u_a", "a", undefined, { restricted: R }).user!.roles).toEqual({ news: "editor" });
    expect(roleIn(admin(), "ledger")).toBe("admin");
  });

  it("a child key's own table meets the user's table; it never invites", () => {
    const c = userCtx({ "*": "editor" }, "u_c", "c", undefined, { keyRoles: { "*": "reader", news: "editor" }, canInvite: true });
    expect(c.user!.roles).toEqual({ "*": "reader", news: "editor" });
    expect(c.user!.storedRoles).toEqual({ "*": "editor" });
    expect(c.user!.keyRoles).toEqual({ "*": "reader", news: "editor" });
    expect([c.role, c.user!.role, c.user!.canInvite]).toEqual(["editor", "editor", false]);
    const empty = userCtx({ news: "editor" }, "u_c", "c", undefined, { keyRoles: { blog: "editor" } });
    expect([empty.user!.roles, empty.role]).toEqual([{}, "reader"]);
    expect([roleIn(empty, "news"), roleIn(empty, "blog")]).toEqual(["public", "public"]);
    expect(collectionsAtLeast(empty, "reader")).toEqual({ all: false, only: [] });
    expect(publicMediaRole(empty)).toBeNull();
  });
});
