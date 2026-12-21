import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { readBalance } from "../src/core/balance";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import {
  createEntry, getEntryRecord, listEntryRecords, publishEntry, putSingle, requestReview, restoreRevision, updateEntry,
} from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { trashMediaMany } from "../src/core/media-delete";
import { getUsage } from "../src/core/media-usage";
import { presentEntry } from "../src/core/present";
import { createPreviewUrl } from "../src/core/preview";
import { getRevision, listRevisions } from "../src/core/revisions";
import { seesDraftsOf, viewerIn } from "../src/core/role-table";
import { readStats } from "../src/core/stats";
import { listTrash, restoreFromTrash, trashEntry } from "../src/core/trash";
import type { ListStatus } from "../src/core/query";
import { fixtures } from "./fixtures/images";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const c1 = () => userCtx({ inbox: "contributor", ledger: "contributor" }, "u_c1", "c1");
const c2 = () => userCtx({ inbox: "contributor", ledger: "contributor" }, "u_c2", "c2");
const ed = () => userCtx({ inbox: "editor" }, "u_ed", "ed");

const notFound = (id: string) => ({ code: "not_found", message: `Entry "${id}" not found in collection "inbox"` });

interface Site { mine: string; theirs: string; published: string; edDraft: string; nobody: string }

/** `inbox` (not public): a draft of c1, a draft of c2, a published entry and a draft of ed, and a draft with no creator. */
async function site(): Promise<Site> {
  await createCollection(admin(), {
    name: "inbox", public: false,
    fields: [
      { name: "title", type: "text" },
      { name: "amount", type: "number" },
      { name: "ref", type: "reference", collection: "inbox" },
      { name: "refs", type: "reference", collection: "inbox", multiple: true },
    ],
  });
  const mine = (await createEntry(c1(), "inbox", { data: { title: "mine", amount: 1 } })).id;
  const theirs = (await createEntry(c2(), "inbox", { data: { title: "theirs", amount: 2 } })).id;
  const published = (await createEntry(ed(), "inbox", { data: { title: "published", amount: 4 }, status: "published" })).id;
  const edDraft = (await createEntry(ed(), "inbox", { data: { title: "ed draft", amount: 8 } })).id;
  const nobody = (await createEntry(ed(), "inbox", { data: { title: "nobody", amount: 16 } })).id;
  await env.DB.prepare("UPDATE entries SET created_by = NULL WHERE id = ?").bind(nobody).run();
  return { mine, theirs, published, edDraft, nobody };
}

const ids = async (ctx: ReturnType<typeof admin>, status?: ListStatus) =>
  (await listEntryRecords(ctx, "inbox", { status, total: true })).items.map((e) => e.id).sort();

let s: Site;
beforeEach(async () => {
  s = await site();
});

describe("a contributor reads only its own drafts", () => {
  it("seesDraftsOf and viewerIn: editors and above all drafts, a contributor its own, anyone else none", () => {
    expect(seesDraftsOf(ed(), "inbox")).toBe("all");
    expect(seesDraftsOf(admin(), "inbox")).toBe("all");
    expect(seesDraftsOf(c1(), "inbox")).toBe("own");
    expect(seesDraftsOf(createCtx(env, "https://cms.test", "contributor"), "inbox")).toBe("own");
    expect(seesDraftsOf(userCtx({ inbox: "reader" }, "u_r", "r"), "inbox")).toBe("none");
    expect(seesDraftsOf(userCtx({ inbox: "submitter" }, "u_f", "f"), "inbox")).toBe("none");
    expect(seesDraftsOf(c1(), "other")).toBe("none");
    expect(viewerIn(c1(), "inbox")).toEqual({ role: "contributor", userId: "u_c1" });
    expect(viewerIn(admin(), "inbox")).toEqual({ role: "admin", userId: null });
    expect(viewerIn(userCtx({ inbox: "submitter" }, "u_f", "f"), "inbox")).toEqual({ role: "public", userId: "u_f" });
  });

  it("a contributor lists published entries and its own drafts", async () => {
    expect(await ids(c1(), "draft")).toEqual([s.mine]);
    expect(await ids(c1(), "all")).toEqual([s.mine, s.published].sort());
    expect(await ids(c1())).toEqual([s.published]);
    expect(await ids(c1(), "pending")).toEqual([]);
    await requestReview(c1(), "inbox", s.mine);
    await requestReview(c2(), "inbox", s.theirs);
    expect(await ids(c1(), "pending")).toEqual([s.mine]);
    expect(await ids(ed(), "pending")).toEqual([s.mine, s.theirs].sort());
    expect(await ids(ed(), "all")).toEqual(Object.values(s).sort());
    expect(await ids(ed(), "draft")).toEqual([s.mine, s.theirs, s.edDraft, s.nobody].sort());
  });

  it("a contributor's total and stats count only published entries and its own drafts", async () => {
    expect((await listEntryRecords(c1(), "inbox", { status: "all", total: true })).total).toBe(2);
    expect((await listEntryRecords(c1(), "inbox", { status: "draft", total: true })).total).toBe(1);
    expect((await listEntryRecords(ed(), "inbox", { status: "all", total: true })).total).toBe(5);
    expect(await readStats(c1(), "inbox", { fields: ["amount"], status: "all" }))
      .toMatchObject({ entries: 2, stats: { amount: { count: 2, sum: 5 } } });
    expect(await readStats(c1(), "inbox", { fields: ["amount"], status: "draft" }))
      .toMatchObject({ entries: 1, stats: { amount: { sum: 1 } } });
    expect(await readStats(ed(), "inbox", { fields: ["amount"], status: "all" }))
      .toMatchObject({ entries: 5, stats: { amount: { sum: 31 } } });
  });

  it("another's draft is not found on get, request-review, preview, revisions, update, trash and restore", async () => {
    await updateEntry(c2(), "inbox", s.theirs, { data: { title: "theirs 2" } });
    await updateEntry(c1(), "inbox", s.mine, { data: { title: "mine 2" } });
    const theirRev = (await listRevisions(ed(), "inbox", s.theirs))[0]!.id;
    const myRev = (await listRevisions(c1(), "inbox", s.mine))[0]!.id;
    const t = s.theirs;
    await expect(getEntryRecord(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    await expect(requestReview(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    await expect(createPreviewUrl(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    await expect(listRevisions(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    await expect(getRevision(c1(), "inbox", t, theirRev)).rejects.toMatchObject(notFound(t));
    await expect(restoreRevision(c1(), "inbox", t, theirRev)).rejects.toMatchObject(notFound(t));
    await expect(updateEntry(c1(), "inbox", t, { data: { title: "x" } })).rejects.toMatchObject(notFound(t));
    await expect(trashEntry(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    const batch = (ctx: ReturnType<typeof admin>, items: unknown[]) =>
      env.DB.batch(batchReads(env.DB, "inbox", items)).then((reads) => saveEntries(ctx, "inbox", items, reads));
    await expect(batch(c1(), [{ id: t, data: { title: "x" } }])).rejects.toMatchObject({
      code: "validation_failed", items: [{ index: 0, ...notFound(t) }],
    });
    // In the trash, its revisions stay not found, and its restore from the trash answers as an unknown id.
    await trashEntry(c2(), "inbox", t);
    await expect(listRevisions(c1(), "inbox", t)).rejects.toMatchObject(notFound(t));
    await expect(restoreRevision(c1(), "inbox", t, theirRev)).rejects.toMatchObject(notFound(t));
    await expect(restoreFromTrash(c1(), t)).rejects.toMatchObject({ code: "not_found", message: `"${t}" not found in the trash` });

    // Its own draft works on each.
    const m = s.mine;
    expect((await getEntryRecord(c1(), "inbox", m)).id).toBe(m);
    expect((await createPreviewUrl(c1(), "inbox", m)).url).toContain("/preview/");
    expect((await listRevisions(c1(), "inbox", m)).length).toBe(1);
    expect((await getRevision(c1(), "inbox", m, myRev)).entryId).toBe(m);
    expect((await restoreRevision(c1(), "inbox", m, myRev)).data).toMatchObject({ title: "mine" });
    expect((await updateEntry(c1(), "inbox", m, { data: { title: "mine 3" } })).data).toMatchObject({ title: "mine 3" });
    expect((await batch(c1(), [{ id: m, data: { title: "mine 4" } }])).items[0]).toMatchObject({ id: m, result: "updated" });
    expect((await requestReview(c1(), "inbox", m)).reviewRequested).toBe(true);
    await trashEntry(c1(), "inbox", m);
    expect((await restoreFromTrash(c1(), m)).id).toBe(m);
  });

  it("a batch item naming another's draft by slug does not find it; with create its slug is taken", async () => {
    await updateEntry(c2(), "inbox", s.theirs, { slug: "theirs" });
    const batch = (list: unknown[]) =>
      env.DB.batch(batchReads(env.DB, "inbox", list)).then((reads) => saveEntries(c1(), "inbox", list, reads));
    await expect(batch([{ slug: "theirs", data: { title: "x" } }])).rejects.toMatchObject({
      items: [{ index: 0, code: "not_found", message: 'Entry "theirs" not found in collection "inbox"' }],
    });
    await expect(batch([{ slug: "theirs", create: true, data: { title: "x" } }])).rejects.toMatchObject({
      items: [{ index: 0, code: "conflict", message: 'slug "theirs" is already in use in collection "inbox"', hint: "Use a different slug." }],
    });
    expect((await getEntryRecord(ed(), "inbox", s.theirs)).data).toMatchObject({ title: "theirs" });
  });

  it("a reader is still refused before not found", async () => {
    const reader = userCtx({ inbox: "reader" }, "u_r", "r");
    await expect(updateEntry(reader, "inbox", s.theirs, { data: {} })).rejects.toMatchObject({ code: "forbidden" });
    await expect(trashEntry(reader, "inbox", s.theirs)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("a published entry stays readable, and its edit is refused as before", async () => {
    expect((await getEntryRecord(c1(), "inbox", s.published)).id).toBe(s.published);
    await expect(updateEntry(c1(), "inbox", s.published, { data: { title: "x" } }))
      .rejects.toMatchObject({ code: "forbidden", message: "Editing a published entry requires the editor, manager or admin role" });
  });

  it("a reference or embed to another's draft reads as unseen", async () => {
    const holder = await createEntry(c1(), "inbox", { data: { title: "holder", ref: s.theirs, refs: [s.theirs, s.published, s.mine] } });
    const c = (await import("../src/core/collections")).getCollection;
    const inbox = await c(admin(), "inbox");
    const shown = await presentEntry(c1(), inbox, holder, { expand: ["ref", "refs"] });
    expect(shown.data.ref).toBeNull();
    expect((shown.data.refs as { id: string }[]).map((e) => e.id)).toEqual([s.published, s.mine]);
    const byEditor = await presentEntry(ed(), inbox, holder, { expand: ["ref", "refs"] });
    expect((byEditor.data.ref as { id: string }).id).toBe(s.theirs);
  });

  it("a contributor's trash list holds published entries and its own drafts", async () => {
    await trashEntry(c1(), "inbox", s.mine);
    await trashEntry(c2(), "inbox", s.theirs);
    await trashEntry(ed(), "inbox", s.published);
    await trashEntry(ed(), "inbox", s.nobody);
    const trashed = async (ctx: ReturnType<typeof admin>) =>
      (await listTrash(ctx)).filter((i) => i.type === "entry").map((i) => i.id).sort();
    expect(await trashed(c1())).toEqual([s.mine, s.published].sort());
    expect(await trashed(ed())).toEqual([s.mine, s.theirs, s.published, s.nobody].sort());
  });

  it("a draft with no creator is invisible to contributors", async () => {
    expect(await ids(c1(), "all")).not.toContain(s.nobody);
    await expect(getEntryRecord(c1(), "inbox", s.nobody)).rejects.toMatchObject(notFound(s.nobody));
    await expect(updateEntry(c1(), "inbox", s.nobody, { data: {} })).rejects.toMatchObject(notFound(s.nobody));
    // A context without a user (as createCtx builds one) owns no draft: it sees published entries only.
    expect(await ids(createCtx(env, "https://cms.test", "contributor"), "all")).toEqual([s.published]);
  });

  it("a balance counts every line for a contributor", async () => {
    await createCollection(admin(), {
      name: "ledger", public: false,
      fields: [{ name: "qty", type: "number", integer: true, balance: { min: -100 } }],
    });
    await createEntry(c1(), "ledger", { data: { qty: 3 } });
    await createEntry(c2(), "ledger", { data: { qty: 5 } });
    expect((await readBalance(c1(), "ledger", {})).items).toEqual([{ qty: 8 }]);
  });

  it("usage counts what the contributor can read", async () => {
    await updateEntry(c1(), "inbox", s.mine, { data: { title: "mine 2" } });
    await updateEntry(c2(), "inbox", s.theirs, { data: { title: "theirs 2" } });
    await trashEntry(c2(), "inbox", s.theirs);
    expect((await getUsage(c1())).entries).toEqual({ count: 2, drafts: 1, trashed: 0, revisions: 1 });
    expect((await getUsage(ed())).entries).toEqual({ count: 4, drafts: 3, trashed: 1, revisions: 2 });
  });

  it("publishing another's draft by an editor makes it readable", async () => {
    await publishEntry(ed(), "inbox", s.theirs);
    expect((await getEntryRecord(c1(), "inbox", s.theirs)).id).toBe(s.theirs);
  });
});

describe("a contributor's conflicts and refusals name only entries it can read", () => {
  const roles = { inbox: "contributor", uniq: "contributor" } as const;
  const k1 = () => userCtx(roles, "u_c1", "c1");
  const k2 = () => userCtx(roles, "u_c2", "c2");
  const k3 = () => userCtx({ inbox: "contributor", uniq: "editor" }, "u_ed", "ed");
  const sub = () => userCtx({ uniq: "submitter" }, "u_sub", "sub");
  const batch = (ctx: ReturnType<typeof admin>, list: unknown[]) =>
    env.DB.batch(batchReads(env.DB, "uniq", list)).then((reads) => saveEntries(ctx, "uniq", list, reads));
  const TRASH = /That slug is held by an entry in the trash/;
  let theirs: string; let published: string; let gone: string; let pubGone: string;

  beforeEach(async () => {
    await createCollection(admin(), {
      name: "uniq", public: false,
      fields: [{ name: "code", type: "text", unique: true }, { name: "photo", type: "image" }],
    });
    theirs = (await createEntry(k2(), "uniq", { slug: "s-theirs", data: { code: "A" } })).id;
    published = (await createEntry(k3(), "uniq", { slug: "s-pub", data: { code: "B" }, status: "published" })).id;
    gone = (await createEntry(k2(), "uniq", { slug: "s-gone", data: { code: "T" } })).id;
    await trashEntry(k2(), "uniq", gone);
    pubGone = (await createEntry(k3(), "uniq", { slug: "s-pub-gone", data: { code: "PT" }, status: "published" })).id;
    await trashEntry(k3(), "uniq", pubGone);
  });

  it("a unique value held by another's draft is refused without naming it; one held by a published entry is named", async () => {
    for (const code of ["A", "T"]) {
      const err = await createEntry(k1(), "uniq", { data: { code } }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed", message: "Invalid input", hint: "Use another value." });
      expect(JSON.stringify(err)).not.toMatch(new RegExp(`${theirs}|${gone}|s-theirs|s-gone|trash`, "i"));
    }
    await expect(createEntry(k1(), "uniq", { data: { code: "B" } })).rejects.toMatchObject({
      hint: `code is used by ${published} (slug "s-pub"). Use another value.`,
    });
    // A published entry in the trash is read by the contributor too: named with its trash state.
    await expect(createEntry(k1(), "uniq", { data: { code: "PT" } })).rejects.toMatchObject({
      hint: expect.stringContaining(`${pubGone} (slug "s-pub-gone"), which is in the trash`),
    });
    // The caller's own draft is named; an editor reads every holder.
    const mine = (await createEntry(k1(), "uniq", { slug: "s-mine", data: { code: "M" } })).id;
    await expect(createEntry(k1(), "uniq", { data: { code: "M" } })).rejects.toMatchObject({
      hint: `code is used by ${mine} (slug "s-mine"). Use another value.`,
    });
    await expect(createEntry(k3(), "uniq", { data: { code: "A" } })).rejects.toMatchObject({
      hint: `code is used by ${theirs} (slug "s-theirs"). Use another value.`,
    });
    // An update says the same.
    await expect(updateEntry(k1(), "uniq", mine, { data: { code: "A" } })).rejects.toMatchObject({ hint: "Use another value." });
    // A batch item too.
    await expect(batch(k1(), [{ slug: "new-one", create: true, data: { code: "A" } }])).rejects.toMatchObject({
      items: [{ index: 0, code: "validation_failed", hint: "Use another value." }],
    });
    await expect(batch(k1(), [{ slug: "new-two", create: true, data: { code: "B" } }])).rejects.toMatchObject({
      items: [{ index: 0, hint: `code is used by ${published} (slug "s-pub"). Use another value.` }],
    });
  });

  it("restoreRevision and PUT of a single refuse a value held by another's draft as create does; publish names it as create does for an editor", async () => {
    const unnamed = { code: "validation_failed", message: "Invalid input", hint: "Use another value." };
    const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string; hint?: string }) => ({ code: e.code, message: e.message, hint: e.hint }));
    // restoreRevision: the revision holds "X", which another's draft took meanwhile.
    const mine = (await createEntry(k1(), "uniq", { data: { code: "X" } })).id;
    await updateEntry(k1(), "uniq", mine, { data: { code: "Y" } });
    const rev = (await listRevisions(k1(), "uniq", mine))[0]!.id;
    const other = (await createEntry(k2(), "uniq", { slug: "s-x", data: { code: "X" } })).id;
    const restored = await refusal(restoreRevision(k1(), "uniq", mine, rev));
    expect(restored).toEqual(unnamed);
    expect(restored).toEqual(await refusal(createEntry(k1(), "uniq", { data: { code: "X" } })));
    expect(JSON.stringify(restored)).not.toMatch(new RegExp(`${other}|s-x`));

    // PUT of a single: its entry now is the caller's own draft; another's draft in the trash holds "A".
    await createCollection(admin(), { name: "one", kind: "single", public: false, fields: [{ name: "code", type: "text", unique: true }] });
    const o1 = () => userCtx({ one: "contributor" }, "u_c1", "c1");
    const o2 = () => userCtx({ one: "contributor" }, "u_c2", "c2");
    const held = (await putSingle(o2(), "one", { data: { code: "A" } })).id;
    await trashEntry(o2(), "one", held);
    await putSingle(o1(), "one", { data: { code: "B" } });
    const put = await refusal(putSingle(o1(), "one", { data: { code: "A" } }));
    expect(put).toEqual(unnamed);
    expect(JSON.stringify(put)).not.toContain(held);

    // publish: whoever publishes reads every draft there, so the holder is named, as its create names it.
    const dup = (await createEntry(k3(), "uniq", { data: { code: "D" } })).id;
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.code', 'A') WHERE id = ?").bind(dup).run();
    const published = await refusal(publishEntry(k3(), "uniq", dup));
    expect(published).toEqual({ code: "validation_failed", message: "Invalid input", hint: `code is used by ${theirs} (slug "s-theirs"). Use another value.` });
    expect(published).toEqual(await refusal(createEntry(k3(), "uniq", { data: { code: "A" } })));
  });

  it("a submitter's answer is unchanged: no holder is ever named", async () => {
    await expect(createEntry(sub(), "uniq", { data: { code: "B" } })).rejects.toMatchObject({ hint: "Use another value." });
    await expect(createEntry(sub(), "uniq", { slug: "s-pub", data: { code: "Z" } })).rejects.toMatchObject({
      code: "conflict", message: 'slug "s-pub" is already in use in collection "uniq"', hint: "Use a different slug.",
    });
  });

  it("a slug held by another's draft or trashed draft gets the plain hint; a readable trashed holder gets the trash hint", async () => {
    for (const slug of ["s-theirs", "s-gone"]) {
      await expect(createEntry(k1(), "uniq", { slug, data: {} })).rejects.toMatchObject({
        code: "conflict", message: `slug "${slug}" is already in use in collection "uniq"`, hint: "Use a different slug.",
      });
      await expect(batch(k1(), [{ slug, create: true, data: {} }])).rejects.toMatchObject({
        items: [{ index: 0, code: "conflict", message: `slug "${slug}" is already in use in collection "uniq"`, hint: "Use a different slug." }],
      });
    }
    // Without create the unreadable trashed holder is not found at all.
    await expect(batch(k1(), [{ slug: "s-gone", data: {} }])).rejects.toMatchObject({
      items: [{ index: 0, code: "not_found", message: 'Entry "s-gone" not found in collection "uniq"' }],
    });
    // A rename onto another's slug in a batch: the plain hint.
    const mine = (await createEntry(k1(), "uniq", { slug: "s-mine", data: {} })).id;
    await expect(batch(k1(), [{ id: mine, slug: "s-gone", data: {} }])).rejects.toMatchObject({
      items: [{ index: 0, code: "conflict", hint: "Use a different slug." }],
    });
    // A trashed published entry is readable to the contributor: it is told it is in the trash.
    await expect(createEntry(k1(), "uniq", { slug: "s-pub-gone", data: {} })).rejects.toMatchObject({ hint: expect.stringMatching(TRASH) });
    await expect(batch(k1(), [{ slug: "s-pub-gone", create: true, data: {} }])).rejects.toMatchObject({
      items: [{ hint: expect.stringMatching(TRASH) }],
    });
    // An editor reads every holder, trash included.
    await expect(createEntry(k3(), "uniq", { slug: "s-gone", data: {} })).rejects.toMatchObject({ hint: expect.stringMatching(TRASH) });
  });

  it("a media delete refusal names only entries the contributor can read and counts the rest", async () => {
    const png = async (ctx: ReturnType<typeof admin>, name: string) => (await uploadMedia(ctx, { bytes: fixtures.png, filename: name })).id;
    const m = await png(k1(), "m.png");
    const [m2, m3] = [await png(k1(), "m2.png"), await png(k1(), "m3.png")];
    await createEntry(k3(), "uniq", { slug: "pub-use", data: { photo: m }, status: "published" });
    await createEntry(k1(), "uniq", { slug: "mine-use", data: { photo: m } });
    await createEntry(k2(), "uniq", { slug: "secret-a", data: { photo: m } });
    await createEntry(k2(), "uniq", { slug: "secret-b", data: { photo: m } });
    await createEntry(k2(), "uniq", { slug: "secret-c", data: { photo: m2 } });
    await createEntry(k1(), "uniq", { slug: "mine-only", data: { photo: m3 } });
    const err = await trashMediaMany(k1(), [m, m2, m3]).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "forbidden",
      issues: [
        { path: "ids[0]", message: "used by uniq/pub-use", received: m },
        { path: "ids[0]", message: "used by uniq/mine-use", received: m },
        { path: "ids[0]", message: "used by 2 entries you cannot read", received: m },
        { path: "ids[1]", message: "used by an entry you cannot read", received: m2 },
        { path: "ids[2]", message: "used by uniq/mine-only", received: m3 },
      ],
    });
    expect(JSON.stringify(err)).not.toMatch(/secret/);
    // The editor in the collection names everything.
    const edErr = await trashMediaMany(userCtx("editor", "u_ed2", "ed2"), [m2]).catch((e: unknown) => e);
    expect(edErr).toMatchObject({ issues: [{ message: "used by uniq/secret-c" }] });
    // Restoring one of its own files from the trash folds the unreadable use the same way.
    await trashMediaMany(admin(), [m2], { force: true });
    const restore = await restoreFromTrash(k1(), m2).catch((e: unknown) => e);
    expect(restore).toMatchObject({
      code: "forbidden", message: `A contributor can restore only media no entry uses (${m2} is used by an entry you cannot read)`,
    });
    expect(JSON.stringify(restore)).not.toMatch(/secret/);
  });
});
