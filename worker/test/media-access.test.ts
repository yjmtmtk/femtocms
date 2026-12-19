// Who may open a private file (0.28.0): unscoped staff everything; visitors and submitters only public files; scoped staff
// and readers what a live entry they read holds in an image or file field, and their own uploads.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, publishEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { findOpenMedia, hiddenMedia, mediaFieldSql, mediaOpenSql, mediaReach } from "../src/core/media-access";
import { trashEntry, trashMediaMany } from "../src/core/trash";
import type { FieldDef } from "../src/core/types";
import { ctxOf, PDF, PNG, privateSite, uploadAs } from "./fixtures/private";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const owner = () => ctxOf("owner");
const at = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) });

const APPLICATION_FIELDS: FieldDef[] = [
  { name: "name", type: "text" },
  { name: "cv", type: "file", accept: ["application/pdf"] },
  { name: "photos", type: "image", multiple: true },
  { name: "docs", type: "list", fields: [{ name: "doc", type: "file" }] },
];

/** The ids among `ids` that `ctx` may open per mediaOpenSql (with `opts`), live or trashed. */
async function opens(ctx: Ctx, ids: string[], opts?: Parameters<typeof mediaOpenSql>[1]): Promise<Set<string>> {
  const a = opts?.alias ?? "m";
  const open = await mediaOpenSql(ctx, opts);
  const { results } = await env.DB.prepare(`SELECT ${a}.id AS id FROM media ${a} WHERE ${a}.id IN (SELECT value FROM json_each(?)) AND (${open.sql})`)
    .bind(JSON.stringify(ids), ...open.binds).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

describe("mediaFieldSql", () => {
  it("tests image and file fields only, at the top, in multiple and in one list level", () => {
    const sql = mediaFieldSql(APPLICATION_FIELDS, "m.id")!;
    expect(sql).toContain("json_extract(e.data, '$.cv') = m.id");
    expect(sql).toContain("json_each(e.data, '$.photos') j WHERE j.value = m.id");
    expect(sql).toContain("json_each(e.data, '$.docs') i WHERE json_extract(i.value, '$.doc') = m.id");
    expect(sql).not.toContain("'$.name'");
    expect(mediaFieldSql([{ name: "body", type: "markdown" }], "m.id")).toBeNull();
    expect(mediaFieldSql([{ name: "rows", type: "list", fields: [{ name: "t", type: "text" }] }], "m.id")).toBeNull();
  });
  it("tests every media field of a list item, multiple ones through json_each", () => {
    const sql = mediaFieldSql([{ name: "rows", type: "list", fields: [
      { name: "t", type: "text" }, { name: "pic", type: "image", multiple: true }, { name: "att", type: "file" },
    ] }], "x.id")!;
    expect(sql).toBe("EXISTS (SELECT 1 FROM json_each(e.data, '$.rows') i WHERE (EXISTS (SELECT 1 FROM json_each(i.value, '$.pic') j " +
      "WHERE j.value = x.id) OR json_extract(i.value, '$.att') = x.id))");
  });
  it("refuses a field name unsafe in a JSON path", () => {
    expect(() => mediaFieldSql([{ name: "a') OR 1 --", type: "image" }], "m.id")).toThrow();
  });
});

describe("mediaReach", () => {
  it("all for unscoped staff, none for visitors and submitters, check for scoped staff and readers", () => {
    expect([admin(), owner(), ctxOf("hanako")].map(mediaReach)).toEqual(["all", "all", "all"]);
    expect([pub(), ctxOf("sam"), userCtx("submitter", "u_x", "x")].map(mediaReach)).toEqual(["none", "none", "none"]);
    expect([ctxOf("sae"), ctxOf("rui"), ctxOf("ria"), userCtx("contributor", "u_y", "y", ["quotes"])].map(mediaReach))
      .toEqual(["check", "check", "check", "check"]);
  });
});

describe("who may open a private file", () => {
  it("unscoped staff open everything; visitors and submitters nothing", async () => {
    const s = await privateSite();
    for (const c of [admin(), ctxOf("hanako")]) expect((await findOpenMedia(c, s.photo))?.id).toBe(s.photo);
    for (const c of [pub(), ctxOf("sam")]) {
      for (const id of [s.cv, s.photo, s.quotePdf]) expect(await findOpenMedia(c, id)).toBeNull();
      expect((await findOpenMedia(c, s.pub))?.id).toBe(s.pub);
    }
    // An unscoped reader is not staff: a private file nothing uses stays closed to it.
    expect(await findOpenMedia(ctxOf("ria"), s.photo)).toBeNull();
    expect(await findOpenMedia(admin(), "m_000000000000")).toBeNull();
  });

  it("a scoped editor opens what an entry of its scope holds, and its own uploads", async () => {
    const s = await privateSite();
    expect((await findOpenMedia(ctxOf("sae"), s.cv))?.id).toBe(s.cv); // in the draft app
    expect(await findOpenMedia(ctxOf("sae"), s.photo)).toBeNull();
    expect(await findOpenMedia(ctxOf("sae"), s.quotePdf)).toBeNull(); // quotes is outside its scope
    const own = await uploadMedia(ctxOf("sae"), { bytes: PNG, filename: "own.png" }, { private: "applications" });
    expect((await findOpenMedia(ctxOf("sae"), own.id))?.id).toBe(own.id);
    // In a multiple field and inside a list item.
    const [p, d] = [await uploadAs("u_owner", { private: "applications" }), await uploadAs("u_owner", { private: "applications", bytes: PDF, filename: "d.pdf" })];
    expect(await opens(ctxOf("sae"), [p, d])).toEqual(new Set());
    await createEntry(owner(), "applications", { data: { name: "B", photos: [s.pub, p], docs: [{ doc: d }] } });
    expect(await opens(ctxOf("sae"), [p, d])).toEqual(new Set([p, d]));
    // A trashed entry counts for nobody.
    await trashEntry(owner(), "applications", s.app);
    expect(await findOpenMedia(ctxOf("sae"), s.cv)).toBeNull();
  });

  it("a reader opens files of published entries it reads, not of drafts, scheduled, expired or trashed ones", async () => {
    const s = await privateSite(); // quote is published in quotes (rui's scope)
    const rui = () => ctxOf("rui");
    expect((await findOpenMedia(rui(), s.quotePdf))?.id).toBe(s.quotePdf);
    expect(await findOpenMedia(rui(), s.cv)).toBeNull(); // applications is outside its scope
    // Unpublished (a draft again).
    await unpublishEntry(owner(), "quotes", s.quote);
    expect(await findOpenMedia(rui(), s.quotePdf)).toBeNull();
    expect((await findOpenMedia(ctxOf("ria"), s.quotePdf))).toBeNull();
    await publishEntry(owner(), "quotes", s.quote);
    expect((await findOpenMedia(rui(), s.quotePdf))?.id).toBe(s.quotePdf);
    // Scheduled for 2099.
    await updateEntry(owner(), "quotes", s.quote, { publishedAt: "2099-01-01T00:00:00.000Z" });
    expect(await findOpenMedia(rui(), s.quotePdf)).toBeNull();
    expect((await findOpenMedia(at(rui(), "2099-01-02T00:00:00.000Z"), s.quotePdf))?.id).toBe(s.quotePdf);
    // Expired: unpublishAt reached.
    await updateEntry(owner(), "quotes", s.quote, { unpublishAt: "2099-02-01T00:00:00.000Z" });
    expect((await findOpenMedia(at(rui(), "2099-01-31T00:00:00.000Z"), s.quotePdf))?.id).toBe(s.quotePdf);
    expect(await findOpenMedia(at(rui(), "2099-02-01T00:00:00.000Z"), s.quotePdf)).toBeNull();
    expect(await findOpenMedia(at(rui(), "2099-03-01T00:00:00.000Z"), s.quotePdf)).toBeNull();
    // Trashed.
    await updateEntry(owner(), "quotes", s.quote, { publishedAt: "2026-01-01T00:00:00.000Z", unpublishAt: null });
    expect((await findOpenMedia(rui(), s.quotePdf))?.id).toBe(s.quotePdf);
    await trashEntry(owner(), "quotes", s.quote);
    expect(await findOpenMedia(rui(), s.quotePdf)).toBeNull();
  });

  it("only field values count: a Markdown mention, a revision or a field of a collection read as a visitor does not", async () => {
    const s = await privateSite();
    const [rui, ria] = [ctxOf("rui"), ctxOf("ria")];
    // A Markdown mention in a published news entry, which both read (rui as a visitor, ria as a reader).
    await createEntry(owner(), "news", { data: { title: "Md", body: `![p](/media/${s.photo}/photo.png)` }, status: "published" });
    // The id as text in a field of a published quote rui reads.
    await createEntry(owner(), "quotes", { data: { title: `see ${s.photo}` }, status: "published" });
    // In an old revision of the quote: the pdf was the photo, then quotePdf again.
    await updateEntry(owner(), "quotes", s.quote, { data: { title: "Quote 1", pdf: s.photo } });
    await updateEntry(owner(), "quotes", s.quote, { data: { title: "Quote 1", pdf: s.quotePdf } });
    const inRevisions = await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE instr(data, ?) > 0").bind(s.photo).first<{ n: number }>();
    expect(inRevisions!.n).toBeGreaterThan(0);
    for (const c of [rui, ria]) expect(await findOpenMedia(c, s.photo)).toBeNull();
    // In the image field of a published news entry: ria reads news as a reader and opens it; rui reads news as a visitor.
    await createEntry(owner(), "news", { data: { title: "Pic", image: s.photo }, status: "published" });
    expect((await findOpenMedia(ria, s.photo))?.id).toBe(s.photo);
    expect(await findOpenMedia(rui, s.photo)).toBeNull();
    expect(await findOpenMedia(pub(), s.photo)).toBeNull();
  });

  it("hiddenMedia names what exists and may not be opened, nothing else", async () => {
    const s = await privateSite();
    expect(await hiddenMedia(ctxOf("sae"), [s.photo, s.cv, s.pub, "m_000000000000"])).toEqual(new Set([s.photo]));
    expect(await hiddenMedia(pub(), [s.photo, s.cv, s.pub, s.quotePdf])).toEqual(new Set([s.photo, s.cv, s.quotePdf]));
    expect(await hiddenMedia(ctxOf("sam"), [s.cv, s.pub])).toEqual(new Set([s.cv]));
    expect(await hiddenMedia(admin(), [s.photo, s.cv])).toEqual(new Set());
    expect(await hiddenMedia(ctxOf("sae"), [])).toEqual(new Set());
    // A trashed item still exists: hidden from whoever may not open it, found with `trashed` by whoever may.
    await trashMediaMany(owner(), [s.photo]);
    expect(await hiddenMedia(ctxOf("sae"), [s.photo])).toEqual(new Set([s.photo]));
    expect(await findOpenMedia(admin(), s.photo)).toBeNull();
    expect((await findOpenMedia(admin(), s.photo, { trashed: true }))?.id).toBe(s.photo);
    expect(await findOpenMedia(ctxOf("sae"), s.photo, { trashed: true })).toBeNull();
    expect(await findOpenMedia(admin(), s.cv, { trashed: true })).toBeNull();
  });

  it("a reader's own file and nothing for a caller without a user", async () => {
    const s = await privateSite();
    const mine = await uploadAs("u_ria", { private: "applications" });
    expect(await opens(ctxOf("ria"), [mine, s.photo])).toEqual(new Set([mine]));
    // An item nobody uploaded is not "its own" for a reader context without a user.
    const nobodys = await uploadAs("u_owner", { private: "applications" });
    await env.DB.prepare("UPDATE media SET created_by = NULL WHERE id = ?").bind(nobodys).run();
    const bare = createCtx(env, "https://cms.test", "reader");
    expect(await opens(bare, [nobodys, s.pub])).toEqual(new Set([s.pub]));
    expect(await hiddenMedia(bare, [nobodys, s.pub])).toEqual(new Set([nobodys]));
    expect(await hiddenMedia(ctxOf("rui"), [nobodys])).toEqual(new Set([nobodys]));
  });

  it("a submitter writing may use only its own private uploads that no entry holds", async () => {
    const s = await privateSite();
    const sam = ctxOf("sam");
    const own = await uploadAs("u_sam", { private: "applications", bytes: PDF, filename: "cv.pdf" });
    const ownPublic = await uploadAs("u_sam");
    const others = await uploadAs("u_hanako", { private: "applications" });
    const all = [own, ownPublic, others, s.pub, s.photo, s.cv];
    expect(await opens(sam, all, { write: true })).toEqual(new Set([own]));
    expect(await opens(sam, all)).toEqual(new Set([ownPublic, s.pub])); // reading: public files only
    // Once an entry holds it (any entry, in any field, trashed too), no more.
    const e = await createEntry(owner(), "applications", { data: { name: "Sam", cv: own } });
    expect(await opens(sam, all, { write: true })).toEqual(new Set());
    await trashEntry(owner(), "applications", e.id);
    expect(await opens(sam, all, { write: true })).toEqual(new Set());
    // `write` changes nothing for other callers.
    expect(await opens(ctxOf("sae"), all, { write: true })).toEqual(await opens(ctxOf("sae"), all));
  });

  it("a grant opens the named ids for every reach, over any alias", async () => {
    const s = await privateSite();
    for (const c of [pub(), ctxOf("sam"), ctxOf("rui"), ctxOf("sae")]) {
      expect(await opens(c, [s.photo, s.cv], { grant: [s.photo], alias: "x" })).toContain(s.photo);
    }
    expect(await opens(pub(), [s.photo, s.cv], { grant: [s.photo], alias: "x" })).toEqual(new Set([s.photo]));
    expect(await opens(ctxOf("sam"), [s.photo], { grant: [s.photo], write: true })).toEqual(new Set([s.photo]));
    expect(await opens(admin(), [s.photo, s.cv], { grant: [] })).toEqual(new Set([s.photo, s.cv]));
  });
});
