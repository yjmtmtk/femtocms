import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import {
  createEntry, getEntryRecord, listEntryRecords, publishEntry, putSingle, requestReview, restoreRevision, unpublishEntry, updateEntry, writeInfo,
} from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { getRevision, listRevisions, sameContent, sameJson } from "../src/core/revisions";
import { goneFields } from "../src/core/write-plan";
import type { FieldDef } from "../src/core/types";
import { trashMediaMany } from "../src/core/media-delete";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import { holdEntryUpdate } from "./fixtures/held-db";
import { fixtures } from "./fixtures/images";
import { seedUser, userCtx } from "./fixtures/users";

const ORIGIN = "https://cms.test";
const owner = () => userCtx("admin", "u_owner", "owner");
const hanako = () => userCtx("editor", "u_hanako", "hanako");
const contributor = () => userCtx("contributor", "u_jiro", "jiro");
const polisher = () => userCtx("editor", "u_polisher", "polisher");
const reader = () => userCtx("reader", "u_site", "site");
const pub = () => createCtx(env, ORIGIN, "public");

interface RevisionRow {
  id: string; entry_id: string; slug: string | null; status: string; data: string; published_at: string | null;
  authored_by: string | null; replaced_by: string | null; replaced_at: string;
}
const revisions = async (entryId: string) => (await env.DB
  .prepare("SELECT * FROM entry_revisions WHERE entry_id = ? ORDER BY replaced_at, rowid").bind(entryId)
  .all<RevisionRow>()).results;

beforeEach(async () => {
  // Revision summaries show the authors' current names, so the users exist.
  await seedUser("u_owner", "owner", "admin");
  await seedUser("u_hanako", "hanako", "editor");
  await seedUser("u_jiro", "jiro", "contributor");
  await createCollection(owner(), {
    name: "news", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }],
  });
  await createCollection(owner(), { name: "site", kind: "single", fields: [{ name: "catch", type: "text" }] });
});

describe("recording revisions", () => {
  it("update keeps the previous state", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "old" }, slug: "a" });
    await updateEntry(hanako(), "news", e.id, { data: { title: "new" } });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({
      id: expect.stringMatching(/^r_[0-9a-z]{12}$/), entry_id: e.id, slug: "a", status: "draft", published_at: null,
      authored_by: "u_owner", replaced_by: "u_hanako", replaced_at: expect.any(String),
    });
    expect(JSON.parse(revs[0]!.data)).toEqual({ title: "old" });
  });

  it("publish, unpublish and putSingle each keep one revision", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a" } });
    await publishEntry(hanako(), "news", e.id);
    expect(await revisions(e.id)).toEqual([expect.objectContaining({ status: "draft", published_at: null })]);
    const published = await getEntryRecord(owner(), "news", e.id);
    await unpublishEntry(hanako(), "news", e.id);
    expect((await revisions(e.id)).map((r) => [r.status, r.published_at])).toEqual([
      ["draft", null], ["published", published.publishedAt],
    ]);

    const s = await putSingle(owner(), "site", { data: { catch: "x" } });
    expect(await revisions(s.id)).toEqual([]);
    await putSingle(hanako(), "site", { data: { catch: "y" } });
    const revs = await revisions(s.id);
    expect(revs).toHaveLength(1);
    expect(JSON.parse(revs[0]!.data)).toEqual({ catch: "x" });
  });

  it("no revision on create, on an identical update, on a review request, on trash and restore from trash", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a", body: "b" } });
    expect(await revisions(e.id)).toEqual([]);
    // Stored with the keys in another order: the content is still the same.
    await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind('{"body":"b","title":"a"}', e.id).run();
    await updateEntry(hanako(), "news", e.id, { data: { title: "a" } });
    await updateEntry(hanako(), "news", e.id, { data: { body: "b", title: "a" } });
    await requestReview(hanako(), "news", e.id);
    await trashEntry(hanako(), "news", e.id);
    await restoreFromTrash(owner(), e.id);
    expect(await revisions(e.id)).toEqual([]);
  });

  it("retention keeps 20 plus each author's newest", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    for (let i = 2; i <= 31; i++) await updateEntry(hanako(), "news", e.id, { data: { title: `v${i}` } });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(21);
    expect(revs[0]).toMatchObject({ authored_by: "u_owner", replaced_by: "u_hanako" });
    expect(JSON.parse(revs[0]!.data)).toEqual({ title: "v1" });
    expect(revs.slice(1).map((r) => (JSON.parse(r.data) as { title: string }).title))
      .toEqual(Array.from({ length: 20 }, (_, i) => `v${i + 11}`));
  });

  it("updatedBy follows the last content change", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a" } });
    expect(e.updatedBy).toBe("u_owner");
    expect((await updateEntry(hanako(), "news", e.id, { data: { title: "b" } })).updatedBy).toBe("u_hanako");
    // Not a content change: the review flag, or a save that changes nothing.
    expect((await requestReview(owner(), "news", e.id)).updatedBy).toBe("u_hanako");
    expect((await updateEntry(owner(), "news", e.id, { data: { title: "b" } })).updatedBy).toBe("u_hanako");
    expect((await publishEntry(owner(), "news", e.id)).updatedBy).toBe("u_owner");
    const revs = await revisions(e.id);
    expect(revs.map((r) => [r.authored_by, r.replaced_by])).toEqual([["u_owner", "u_hanako"], ["u_hanako", "u_owner"]]);
  });

  it("a lost race leaves no revision", async () => {
    const e = await createEntry(contributor(), "news", { data: { title: "a" } });
    const h = holdEntryUpdate(contributor());
    const edit = updateEntry(h.ctx, "news", e.id, { data: { title: "b" } }).then(() => null, (err: unknown) => err);
    await h.reached;
    await publishEntry(hanako(), "news", e.id);
    h.release();
    expect(await edit).toMatchObject({ code: "conflict" });
    // Only the publish left a revision; the lost edit wrote none.
    expect((await revisions(e.id)).map((r) => [r.status, r.replaced_by])).toEqual([["draft", "u_hanako"]]);
    expect(await getEntryRecord(owner(), "news", e.id)).toMatchObject({ status: "published", data: { title: "a" } });
  });

  it("a save racing a same-status edit gets conflict, and the edit survives in the entry and its history", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    const h = holdEntryUpdate(owner());
    const first = updateEntry(h.ctx, "news", e.id, { data: { title: "v3" } }).then(() => null, (err: unknown) => err);
    await h.reached;
    await updateEntry(hanako(), "news", e.id, { data: { title: "v2" } });
    h.release();
    expect(await first).toMatchObject({ code: "conflict", hint: "The entry changed while saving; read it again and retry." });
    expect((await revisions(e.id)).map((r) => [(JSON.parse(r.data) as { title: string }).title, r.authored_by, r.replaced_by]))
      .toEqual([["v1", "u_owner", "u_hanako"]]);
    expect(await getEntryRecord(owner(), "news", e.id)).toMatchObject({ data: { title: "v2" }, updatedBy: "u_hanako" });
  });

  it("a save that changes nothing does not overwrite a concurrent edit", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    const h = holdEntryUpdate(owner());
    const same = updateEntry(h.ctx, "news", e.id, { data: { title: "v1" } }).then(() => null, (err: unknown) => err);
    await h.reached;
    await updateEntry(hanako(), "news", e.id, { data: { title: "v2" } });
    h.release();
    expect(await same).toMatchObject({ code: "conflict" });
    expect(await getEntryRecord(owner(), "news", e.id)).toMatchObject({ data: { title: "v2" }, updatedBy: "u_hanako" });
    expect((await revisions(e.id)).map((r) => (JSON.parse(r.data) as { title: string }).title)).toEqual(["v1"]);
  });
});

describe("reading revisions", () => {
  it("lists summaries newest first and reads one in full", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1", body: "b" }, slug: "a" });
    await updateEntry(hanako(), "news", e.id, { data: { title: "v2" } });
    await updateEntry(owner(), "news", e.id, { data: { title: "" }, slug: "b" });
    const list = await listRevisions(hanako(), "news", "b");
    expect(list).toEqual([
      {
        id: expect.stringMatching(/^r_/), replacedAt: expect.any(String), authoredBy: "hanako", replacedBy: "owner",
        message: null, status: "draft", slug: "a", title: "v2",
      },
      {
        id: expect.stringMatching(/^r_/), replacedAt: expect.any(String), authoredBy: "owner", replacedBy: "hanako",
        message: null, status: "draft", slug: "a", title: "v1",
      },
    ]);
    expect(await getRevision(hanako(), "news", e.id, list[1]!.id)).toEqual({
      ...list[1], entryId: e.id, data: { title: "v1", body: "b" }, publishedAt: null, unpublishAt: null,
    });
  });

  it("the title falls back to the slug, then the entry id", async () => {
    const e = await createEntry(owner(), "news", { data: { body: "x" }, slug: "s" });
    await updateEntry(owner(), "news", e.id, { slug: null });
    await updateEntry(owner(), "news", e.id, { data: { title: "t" } });
    expect((await listRevisions(owner(), "news", e.id)).map((r) => r.title)).toEqual([e.id, "s"]);
  });
});

describe("revision titles", () => {
  it("use `title`, not an earlier text field", async () => {
    await createCollection(owner(), { name: "products", fields: [{ name: "sku", type: "text" }, { name: "title", type: "text" }] });
    const e = await createEntry(owner(), "products", { data: { sku: "A-1", title: "Blue shirt" }, slug: "blue" });
    await updateEntry(owner(), "products", e.id, { data: { sku: "A-2", title: "Red shirt" } });
    expect((await listRevisions(owner(), "products", e.id)).map((x) => x.title)).toEqual(["Blue shirt"]);
  });
});

describe("restoring a revision", () => {
  const D1 = "2026-01-01T00:00:00.000Z";
  const D2 = "2026-02-01T00:00:00.000Z";

  it("restore brings back data, slug and publishedAt and keeps status", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" }, slug: "a", status: "published", publishedAt: D1 });
    await updateEntry(hanako(), "news", e.id, { data: { title: "v2" }, slug: "b", publishedAt: D2 });
    const [rev] = await listRevisions(owner(), "news", e.id);
    const restored = await restoreRevision(hanako(), "news", "b", rev!.id);
    expect(restored).toMatchObject({
      id: e.id, slug: "a", data: { title: "v1" }, publishedAt: D1, status: "published", updatedBy: "u_hanako",
    });
    expect(await getEntryRecord(pub(), "news", "a")).toMatchObject({ data: { title: "v1" } });

    // The restore kept the pre-restore state as a revision: restoring that one undoes the restore.
    const list = await listRevisions(owner(), "news", e.id);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ slug: "b", title: "v2", status: "published", authoredBy: "hanako", replacedBy: "hanako" });
    await restoreRevision(owner(), "news", "a", list[0]!.id);
    expect(await getEntryRecord(owner(), "news", e.id))
      .toMatchObject({ slug: "b", data: { title: "v2" }, publishedAt: D2, status: "published", updatedBy: "u_owner" });
  });

  it("a change of unpublishAt alone keeps a revision, and restore brings unpublishAt back with publishedAt", async () => {
    const END = "2026-03-01T00:00:00.000Z";
    const e = await createEntry(owner(), "news", { data: { title: "v1" }, status: "published", publishedAt: D1, unpublishAt: END });
    await updateEntry(hanako(), "news", e.id, { unpublishAt: null });
    const list = await listRevisions(owner(), "news", e.id);
    expect(list).toHaveLength(1);
    expect(await getRevision(owner(), "news", e.id, list[0]!.id)).toMatchObject({ publishedAt: D1, unpublishAt: END });
    expect(await restoreRevision(owner(), "news", e.id, list[0]!.id)).toMatchObject({ publishedAt: D1, unpublishAt: END });
  });

  it("a revision with no publishedAt keeps the current date", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    await updateEntry(owner(), "news", e.id, { data: { title: "v2" } });
    const published = await publishEntry(owner(), "news", e.id);
    const draftEra = (await listRevisions(owner(), "news", e.id)).find((r) => r.title === "v1")!;
    expect(draftEra).toMatchObject({ status: "draft" });
    const restored = await restoreRevision(owner(), "news", e.id, draftEra.id);
    expect(restored).toMatchObject({ data: { title: "v1" }, status: "published", publishedAt: published.publishedAt });
  });

  it("restore needs permission for the current state", async () => {
    // A draft-era revision of a published entry: a contributor cannot restore it, an editor can and the entry stays published.
    const p = await createEntry(owner(), "news", { data: { title: "draft" } });
    await updateEntry(owner(), "news", p.id, { data: { title: "final" } });
    await publishEntry(owner(), "news", p.id);
    const draftEra = (await listRevisions(owner(), "news", p.id)).find((r) => r.title === "draft")!;
    await expect(restoreRevision(contributor(), "news", p.id, draftEra.id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await getEntryRecord(owner(), "news", p.id)).toMatchObject({ data: { title: "final" }, status: "published" });
    expect(await restoreRevision(hanako(), "news", p.id, draftEra.id)).toMatchObject({ data: { title: "draft" }, status: "published" });

    const own = await createEntry(contributor(), "news", { data: { title: "mine" } });
    await updateEntry(contributor(), "news", own.id, { data: { title: "mine 2" } });
    const [ownRev] = await listRevisions(contributor(), "news", own.id);
    expect(await restoreRevision(contributor(), "news", own.id, ownRev!.id)).toMatchObject({ data: { title: "mine" }, status: "draft" });

    const others = await createEntry(owner(), "news", { data: { title: "theirs" } });
    await updateEntry(owner(), "news", others.id, { data: { title: "theirs 2" } });
    // Another's draft: its revisions are not found for a contributor, as the entry is not.
    const [othersRev] = await listRevisions(owner(), "news", others.id);
    await expect(listRevisions(contributor(), "news", others.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(restoreRevision(contributor(), "news", others.id, othersRev!.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await getEntryRecord(owner(), "news", others.id)).toMatchObject({ data: { title: "theirs 2" } });
  });

  it("restoring a draft-era revision onto a published entry keeps it published and publicly listed", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "draft" }, slug: "a" });
    await updateEntry(owner(), "news", e.id, { data: { title: "final" } });
    await publishEntry(owner(), "news", e.id);
    const draftEra = (await listRevisions(owner(), "news", e.id)).find((r) => r.title === "draft")!;
    expect(draftEra).toMatchObject({ status: "draft" });

    const restored = await restoreRevision(polisher(), "news", e.id, draftEra.id);
    expect(restored).toMatchObject({ status: "published", data: { title: "draft" }, updatedBy: "u_polisher" });
    const listed = await listEntryRecords(pub(), "news", {});
    expect(listed.items.map((i) => ({ id: i.id, title: i.data.title }))).toEqual([{ id: e.id, title: "draft" }]);
  });

  it("restoring a published-era revision onto a draft keeps it a draft the public cannot see", async () => {
    const e = await createEntry(contributor(), "news", { data: { title: "v1" }, slug: "a" });
    await publishEntry(owner(), "news", e.id);
    await unpublishEntry(owner(), "news", e.id);
    await updateEntry(contributor(), "news", e.id, { data: { title: "v2" } });
    const publishedEra = (await listRevisions(owner(), "news", e.id)).find((r) => r.status === "published")!;
    expect(publishedEra).toBeDefined();

    const restored = await restoreRevision(contributor(), "news", e.id, publishedEra.id);
    expect(restored).toMatchObject({ status: "draft", data: { title: "v1" } });
    expect((await listEntryRecords(pub(), "news", {})).items).toEqual([]);
    await expect(getEntryRecord(pub(), "news", "a")).rejects.toMatchObject({ code: "not_found" });
  });

  it("restore validates against today's collection", async () => {
    // A revision that uses media now in the trash.
    await createCollection(owner(), { name: "posts", fields: [{ name: "title", type: "text" }, { name: "cover", type: "image" }] });
    const m = await uploadMedia(owner(), { bytes: fixtures.png, filename: "a.png" });
    const post = await createEntry(owner(), "posts", { data: { title: "t", cover: m.id } });
    await updateEntry(owner(), "posts", post.id, { data: { cover: null } });
    await trashMediaMany(owner(), [m.id]);
    const [coverRev] = await listRevisions(owner(), "posts", post.id);
    await expect(restoreRevision(owner(), "posts", post.id, coverRev!.id)).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.cover" })], hint: expect.stringContaining("trash"),
    });

    // A revision whose slug another entry uses now.
    const a = await createEntry(owner(), "news", { data: { title: "a" }, slug: "a" });
    await updateEntry(owner(), "news", a.id, { slug: "a2" });
    await createEntry(owner(), "news", { data: { title: "b" }, slug: "a" });
    const [slugRev] = await listRevisions(owner(), "news", a.id);
    await expect(restoreRevision(owner(), "news", a.id, slugRev!.id)).rejects.toMatchObject({ code: "conflict" });
    expect(await getEntryRecord(owner(), "news", a.id)).toMatchObject({ slug: "a2" });

    // A published entry and a revision without a field that is required.
    await createCollection(owner(), { name: "docs", fields: [{ name: "title", type: "text", required: true }] });
    const d = await createEntry(owner(), "docs", { data: {} });
    await updateEntry(owner(), "docs", d.id, { data: { title: "t" } });
    await publishEntry(owner(), "docs", d.id);
    const empty = (await listRevisions(owner(), "docs", d.id)).find((r) => r.title === d.id)!;
    await expect(restoreRevision(owner(), "docs", d.id, empty.id)).rejects.toMatchObject({ code: "validation_failed" });
    expect(await getEntryRecord(owner(), "docs", d.id)).toMatchObject({ data: { title: "t" }, status: "published" });
  });

  describe("a revision holding fields the collection no longer has", () => {
    const WARNING = "This revision holds values for fields the collection no longer has: body, items.sku. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.";
    const setFields = (fields: unknown[]) => env.DB
      .prepare("UPDATE collections SET fields = ?, updated_at = ? WHERE name = 'posts'")
      .bind(JSON.stringify(fields), "2026-12-20T00:00:00.000Z").run();
    const makePost = async () => {
      await createCollection(owner(), {
        name: "posts", fields: [
          { name: "title", type: "text" }, { name: "body", type: "text" },
          { name: "items", type: "list", fields: [{ name: "sku", type: "text" }, { name: "qty", type: "number" }] },
        ],
      });
      const e = await createEntry(owner(), "posts", { data: { title: "v1", body: "b", items: [{ sku: "s1", qty: 2 }] } });
      await updateEntry(owner(), "posts", e.id, { data: { title: "v2" } });
      const [rev] = await listRevisions(owner(), "posts", e.id);
      return { e, rev: rev! };
    };

    it("is restored without them, and the answer warns", async () => {
      const { e, rev } = await makePost();
      await setFields([
        { name: "title", type: "text" }, { name: "items", type: "list", fields: [{ name: "qty", type: "number" }] },
      ]);
      const restored = await restoreRevision(owner(), "posts", e.id, rev.id);
      expect(restored.data).toEqual({ title: "v1", items: [{ qty: 2 }] });
      expect(writeInfo(restored)!.warnings[0]).toBe(WARNING);
      const raw = await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(e.id).first<{ data: string }>();
      expect(JSON.parse(raw!.data)).toEqual({ title: "v1", items: [{ qty: 2 }] });
    });

    it("is refused when a field came back with another type", async () => {
      const { e, rev } = await makePost();
      await setFields([
        { name: "title", type: "text" }, { name: "body", type: "number" },
        { name: "items", type: "list", fields: [{ name: "sku", type: "text" }, { name: "qty", type: "number" }] },
      ]);
      await expect(restoreRevision(owner(), "posts", e.id, rev.id)).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "data.body" })],
      });
    });

    it("a restore with nothing gone carries no warning", async () => {
      const { e, rev } = await makePost();
      expect(writeInfo(await restoreRevision(owner(), "posts", e.id, rev.id))!.warnings).toEqual([]);
    });
  });

  it("restoring a revision from before the rename brings the value back under the new name", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1", body: "first" } });
    await updateEntry(owner(), "news", e.id, { data: { title: "v2", body: "second" } });
    const [rev] = await listRevisions(owner(), "news", e.id);
    await updateCollection(owner(), "news", {
      fields: [{ name: "title", type: "text" }, { name: "text", type: "markdown", renamedFrom: "body" }],
    });
    expect(await getRevision(owner(), "news", e.id, rev!.id)).toMatchObject({ data: { title: "v1", text: "first" } });
    const restored = await restoreRevision(owner(), "news", e.id, rev!.id);
    expect(restored.data).toStrictEqual({ title: "v1", text: "first" });
    expect((await revisions(e.id)).map((r) => JSON.parse(r.data) as unknown))
      .toStrictEqual([{ title: "v1", text: "first" }, { title: "v2", text: "second" }]);
  });

  it("ids must match", async () => {
    const a = await createEntry(owner(), "news", { data: { title: "a1" } });
    await updateEntry(owner(), "news", a.id, { data: { title: "a2" } });
    const b = await createEntry(owner(), "news", { data: { title: "b1" } });
    const [aRev] = await listRevisions(owner(), "news", a.id);
    await expect(restoreRevision(owner(), "news", b.id, aRev!.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(getRevision(owner(), "news", b.id, aRev!.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await getEntryRecord(owner(), "news", b.id)).toMatchObject({ data: { title: "b1" } });
    await expect(listRevisions(owner(), "news", "e_000000000000")).rejects.toMatchObject({ code: "not_found" });

    // An entry in the trash: its revisions can be read, not restored.
    await trashEntry(owner(), "news", a.id);
    await expect(restoreRevision(owner(), "news", a.id, aRev!.id))
      .rejects.toMatchObject({ code: "not_found", hint: expect.stringMatching(/restore.*from the trash first/i) });
    expect(await listRevisions(hanako(), "news", a.id)).toEqual([aRev]);
    expect(await getRevision(hanako(), "news", a.id, aRev!.id)).toMatchObject({ entryId: a.id, data: { title: "a1" } });
    expect(await revisions(a.id)).toHaveLength(1);
  });

  it("read keys and the public cannot list revisions", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a" }, status: "published" });
    await updateEntry(owner(), "news", e.id, { data: { title: "b" } });
    const [rev] = await listRevisions(owner(), "news", e.id);
    await expect(listRevisions(reader(), "news", e.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(listRevisions(pub(), "news", e.id)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(getRevision(reader(), "news", e.id, rev!.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(getRevision(pub(), "news", e.id, rev!.id)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(restoreRevision(reader(), "news", e.id, rev!.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(restoreRevision(pub(), "news", e.id, rev!.id)).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("sameContent", () => {
  const row = {
    id: "e_1", collection_id: "c_1", slug: "a", status: "draft" as const, data: '{"a":1,"b":{"x":[1,{"p":1,"q":2}],"y":2}}',
    created_at: "t", updated_at: "t", published_at: null, unpublish_at: null, deleted_at: null, created_by: null, updated_by: null,
    review_requested_at: null,
  };
  const next = { data: { b: { y: 2, x: [1, { q: 2, p: 1 }] }, a: 1 }, status: "draft" as const, slug: "a", publishedAt: null, unpublishAt: null };

  it("compares data regardless of key order, plus slug, status and publishedAt", () => {
    expect(sameContent(row, next)).toBe(true);
    expect(sameContent(row, { ...next, data: { a: 1, b: { y: 2, x: [{ q: 2, p: 1 }, 1] } } })).toBe(false);
    expect(sameContent(row, { ...next, data: { a: 1 } })).toBe(false);
    expect(sameContent(row, { ...next, slug: "b" })).toBe(false);
    expect(sameContent(row, { ...next, status: "published" })).toBe(false);
    expect(sameContent(row, { ...next, publishedAt: "2026-01-01T00:00:00.000Z" })).toBe(false);
    expect(sameContent(row, { ...next, unpublishAt: "2026-01-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("sameJson", () => {
  // What sameContent compared before 0.19.0: the JSON texts with object keys sorted.
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : typeof v === "object" && v !== null
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
    : v;
  const text = (v: unknown) => JSON.stringify(canonical(v));

  it("answers as the key-sorted JSON texts did", () => {
    const values: unknown[] = [
      null, 0, -0, 1, 1.5, "1", "", "a", true, false, [], {}, [1, 2], [2, 1], ["1"], [null], [undefined], [[1], { a: 1 }],
      { a: 1 }, { a: "1" }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: undefined }, { a: 1, b: undefined }, { a: null },
      { a: { x: [1, { y: 2, z: 3 }] } }, { a: { x: [1, { z: 3, y: 2 }] } }, { a: { x: [1, { z: 3 }] } }, { a: [] }, { a: {} },
    ];
    for (const a of values) for (const b of values) expect(sameJson(a, b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(text(a) === text(b));
  });
});

describe("goneFields", () => {
  const fields: FieldDef[] = [
    { name: "title", type: "text" },
    { name: "items", type: "list", fields: [{ name: "qty", type: "number" }] },
    { name: "flag", type: "boolean" },
  ];
  it("names top-level keys and list sub-keys the definition lacks, distinct, in data key order", () => {
    expect(goneFields(fields, {
      zed: 1, title: "t", items: [{ qty: 1, sku: "a" }, { sku: "b", note: "n" }], flag: false, old: true,
    })).toEqual(["zed", "items.sku", "items.note", "old"]);
  });
  it("ignores non-object list items and a list stored as a string", () => {
    expect(goneFields(fields, { items: [1, "x", null, ["y"]], flag: true })).toEqual([]);
    expect(goneFields(fields, { items: "not an array", gone: false })).toEqual(["gone"]);
  });
});
