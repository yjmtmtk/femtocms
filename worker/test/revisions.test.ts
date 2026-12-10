import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import {
  createEntry, getEntryRecord, publishEntry, putSingle, requestReview, unpublishEntry, updateEntry, withdrawReview,
} from "../src/core/entries";
import { PRESETS } from "../src/core/permissions";
import { sameContent } from "../src/core/revisions";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import { holdEntryUpdate } from "./fixtures/held-db";

const ORIGIN = "https://cms.test";
const owner = () => createCtx(env, ORIGIN, "admin", { name: "owner" });
const hanako = () => createCtx(env, ORIGIN, "member", { name: "hanako", permissions: PRESETS.editor });
const contributor = () => createCtx(env, ORIGIN, "member", { name: "jiro", permissions: PRESETS.contributor });

interface RevisionRow {
  id: string; entry_id: string; slug: string | null; status: string; data: string; published_at: string | null;
  authored_by: string | null; replaced_by: string | null; replaced_at: string;
}
const revisions = async (entryId: string) => (await env.DB
  .prepare("SELECT * FROM entry_revisions WHERE entry_id = ? ORDER BY replaced_at, rowid").bind(entryId)
  .all<RevisionRow>()).results;

beforeEach(async () => {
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
      authored_by: "owner", replaced_by: "hanako", replaced_at: expect.any(String),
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

  it("no revision on create, on an identical update, on request/withdraw review, on trash and restore from trash", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a", body: "b" } });
    expect(await revisions(e.id)).toEqual([]);
    // Stored with the keys in another order: the content is still the same.
    await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind('{"body":"b","title":"a"}', e.id).run();
    await updateEntry(hanako(), "news", e.id, { data: { title: "a" } });
    await updateEntry(hanako(), "news", e.id, { data: { body: "b", title: "a" } });
    await requestReview(hanako(), "news", e.id);
    await withdrawReview(hanako(), "news", e.id);
    await trashEntry(hanako(), "news", e.id);
    await restoreFromTrash(owner(), e.id);
    expect(await revisions(e.id)).toEqual([]);
  });

  it("retention keeps 20 plus each author's newest", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    for (let i = 2; i <= 31; i++) await updateEntry(hanako(), "news", e.id, { data: { title: `v${i}` } });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(21);
    expect(revs[0]).toMatchObject({ authored_by: "owner", replaced_by: "hanako" });
    expect(JSON.parse(revs[0]!.data)).toEqual({ title: "v1" });
    expect(revs.slice(1).map((r) => (JSON.parse(r.data) as { title: string }).title))
      .toEqual(Array.from({ length: 20 }, (_, i) => `v${i + 11}`));
  });

  it("updatedBy follows the last content change", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "a" } });
    expect(e.updatedBy).toBe("owner");
    expect((await updateEntry(hanako(), "news", e.id, { data: { title: "b" } })).updatedBy).toBe("hanako");
    // Not a content change: the review flag, or a save that changes nothing.
    expect((await requestReview(owner(), "news", e.id)).updatedBy).toBe("hanako");
    expect((await updateEntry(owner(), "news", e.id, { data: { title: "b" } })).updatedBy).toBe("hanako");
    expect((await publishEntry(owner(), "news", e.id)).updatedBy).toBe("owner");
    const revs = await revisions(e.id);
    expect(revs.map((r) => [r.authored_by, r.replaced_by])).toEqual([["owner", "hanako"], ["hanako", "owner"]]);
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
    expect((await revisions(e.id)).map((r) => [r.status, r.replaced_by])).toEqual([["draft", "hanako"]]);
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
      .toEqual([["v1", "owner", "hanako"]]);
    expect(await getEntryRecord(owner(), "news", e.id)).toMatchObject({ data: { title: "v2" }, updatedBy: "hanako" });
  });

  it("a save that changes nothing does not overwrite a concurrent edit", async () => {
    const e = await createEntry(owner(), "news", { data: { title: "v1" } });
    const h = holdEntryUpdate(owner());
    const same = updateEntry(h.ctx, "news", e.id, { data: { title: "v1" } }).then(() => null, (err: unknown) => err);
    await h.reached;
    await updateEntry(hanako(), "news", e.id, { data: { title: "v2" } });
    h.release();
    expect(await same).toMatchObject({ code: "conflict" });
    expect(await getEntryRecord(owner(), "news", e.id)).toMatchObject({ data: { title: "v2" }, updatedBy: "hanako" });
    expect((await revisions(e.id)).map((r) => (JSON.parse(r.data) as { title: string }).title)).toEqual(["v1"]);
  });
});

describe("sameContent", () => {
  const row = {
    id: "e_1", collection_id: "c_1", slug: "a", status: "draft" as const, data: '{"a":1,"b":{"x":[1,{"p":1,"q":2}],"y":2}}',
    created_at: "t", updated_at: "t", published_at: null, deleted_at: null, created_by: null, updated_by: null,
    review_requested_at: null,
  };
  const next = { data: { b: { y: 2, x: [1, { q: 2, p: 1 }] }, a: 1 }, status: "draft" as const, slug: "a", publishedAt: null };

  it("compares data regardless of key order, plus slug, status and publishedAt", () => {
    expect(sameContent(row, next)).toBe(true);
    expect(sameContent(row, { ...next, data: { a: 1, b: { y: 2, x: [{ q: 2, p: 1 }, 1] } } })).toBe(false);
    expect(sameContent(row, { ...next, data: { a: 1 } })).toBe(false);
    expect(sameContent(row, { ...next, slug: "b" })).toBe(false);
    expect(sameContent(row, { ...next, status: "published" })).toBe(false);
    expect(sameContent(row, { ...next, publishedAt: "2026-01-01T00:00:00.000Z" })).toBe(false);
  });
});
