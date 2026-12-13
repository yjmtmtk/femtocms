import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, getEntryRecord, publishEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { createPreviewUrl, readEntryWithPreview } from "../src/core/preview";
import { listRevisions } from "../src/core/revisions";
import { restoreRevision } from "../src/core/entries";
import { emptyTrash, trashEntry } from "../src/core/trash";
import { holdEntryUpdate } from "./fixtures/held-db";

const admin = () => createCtx(env, "https://cms.test", "admin");
const news = { name: "news", kind: "list", fields: [{ name: "title", type: "text" }] };
const pub = () => createCtx(env, "https://cms.test", "public");
const get = (path: string) => SELF.fetch(`https://cms.test${path}`);
/** A published entry first called `old`, now `fresh`. */
async function renamed(extra: Record<string, unknown> = {}) {
  const e = await createEntry(admin(), "news", { slug: "old", data: { title: "T" }, status: "published", ...extra });
  await updateEntry(admin(), "news", e.id, { slug: "fresh" });
  return e;
}

beforeEach(async () => {
  await createCollection(admin(), news);
});

const rows = async () =>
  (await env.DB.prepare("SELECT slug, entry_id FROM entry_former_slugs ORDER BY slug").all<{ slug: string; entry_id: string }>()).results;

describe("keeping former slugs", () => {
  it("changing a slug records the old one; taking a slug clears its row", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { slug: "b" });
    expect(await rows()).toEqual([{ slug: "a", entry_id: a.id }]);
    await createEntry(admin(), "news", { slug: "a", data: { title: "B" } });
    expect(await rows()).toEqual([]);
  });

  it("clearing a slug records it", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { slug: null });
    expect(await rows()).toEqual([{ slug: "a", entry_id: a.id }]);
  });

  it("an edit that keeps the slug records nothing", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { data: { title: "A2" } });
    await publishEntry(admin(), "news", a.id);
    expect(await rows()).toEqual([]);
  });

  it("the last entry to leave a slug owns it", async () => {
    const a = await createEntry(admin(), "news", { slug: "x", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { slug: "a2" });
    const b = await createEntry(admin(), "news", { slug: "x", data: { title: "B" } });
    await updateEntry(admin(), "news", b.id, { slug: "b2" });
    expect(await rows()).toEqual([{ slug: "x", entry_id: b.id }]);
  });

  it("a slug swap leaves consistent rows", async () => {
    const a = await createEntry(admin(), "news", { slug: "x", data: { title: "A" } });
    const b = await createEntry(admin(), "news", { slug: "y", data: { title: "B" } });
    await updateEntry(admin(), "news", a.id, { slug: "tmp" });
    await updateEntry(admin(), "news", b.id, { slug: "x" });
    await updateEntry(admin(), "news", a.id, { slug: "y" });
    expect(await rows()).toEqual([{ slug: "tmp", entry_id: a.id }]);
  });

  it("a write that does not apply records nothing", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    const h = holdEntryUpdate(admin());
    const edit = updateEntry(h.ctx, "news", a.id, { slug: "b" }).then(() => null, (e: unknown) => e);
    await h.reached;
    await publishEntry(admin(), "news", a.id);
    h.release();
    expect(await edit).toMatchObject({ code: "conflict" });
    expect(await rows()).toEqual([]);
  });

  it("restoring a revision with another slug records and clears like an edit", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { slug: "b" });
    const [rev] = await listRevisions(admin(), "news", a.id);
    await restoreRevision(admin(), "news", a.id, rev!.id);
    expect(await rows()).toEqual([{ slug: "b", entry_id: a.id }]);
  });

  it("moving to the trash keeps the rows; emptying the trash removes them", async () => {
    const a = await createEntry(admin(), "news", { slug: "a", data: { title: "A" } });
    await updateEntry(admin(), "news", a.id, { slug: "b" });
    const keep = await createEntry(admin(), "news", { slug: "k", data: { title: "K" } });
    await updateEntry(admin(), "news", keep.id, { slug: "k2" });
    await trashEntry(admin(), "news", a.id);
    expect(await rows()).toEqual([{ slug: "a", entry_id: a.id }, { slug: "k", entry_id: keep.id }]);
    await emptyTrash(admin(), admin().siteName);
    expect(await rows()).toEqual([{ slug: "k", entry_id: keep.id }]);
  });
});

describe("reading by a former slug", () => {
  it("a public read by a former slug returns the entry with its current slug", async () => {
    const e = await renamed();
    const res = await get("/api/news/old");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: e.id, slug: "fresh", data: { title: "T" } });
  });

  it("the current holder wins over a former slug", async () => {
    await renamed();
    const b = await createEntry(admin(), "news", { slug: "old", data: { title: "B" }, status: "published" });
    expect(await (await get("/api/news/old")).json()).toMatchObject({ id: b.id, slug: "old" });
  });

  it("a former slug of a hidden entry is not_found for the public, found for staff", async () => {
    const draft = await createEntry(admin(), "news", { slug: "d-old", data: { title: "D" } });
    await updateEntry(admin(), "news", draft.id, { slug: "d-new" });
    const later = await createEntry(admin(), "news", { slug: "f-old", data: { title: "F" } });
    await publishEntry(admin(), "news", later.id, { publishedAt: "2999-01-01T00:00:00Z" });
    await updateEntry(admin(), "news", later.id, { slug: "f-new" });
    const gone = await renamed();
    await env.DB.prepare("UPDATE entries SET unpublish_at = '2000-01-02T00:00:00.000Z', published_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(gone.id).run();
    const trashed = await createEntry(admin(), "news", { slug: "t-old", data: { title: "X" }, status: "published" });
    await updateEntry(admin(), "news", trashed.id, { slug: "t-new" });
    await trashEntry(admin(), "news", trashed.id);
    for (const key of ["d-old", "f-old", "old", "t-old"]) expect((await get(`/api/news/${key}`)).status).toBe(404);
    expect((await getEntryRecord(admin(), "news", "d-old")).id).toBe(draft.id);
    await expect(getEntryRecord(admin(), "news", "t-old")).rejects.toMatchObject({ code: "not_found" });
  });

  it("writes by a former slug are not_found", async () => {
    await renamed();
    await expect(updateEntry(admin(), "news", "old", { data: { title: "x" } })).rejects.toMatchObject({ code: "not_found" });
    await expect(unpublishEntry(admin(), "news", "old")).rejects.toMatchObject({ code: "not_found" });
    await expect(trashEntry(admin(), "news", "old")).rejects.toMatchObject({ code: "not_found" });
  });

  it("a preview read by a former slug opens the draft", async () => {
    const d = await createEntry(admin(), "news", { slug: "old", data: { title: "D" } });
    await updateEntry(admin(), "news", d.id, { slug: "fresh" });
    const { token } = await createPreviewUrl(admin(), "news", d.id);
    expect(await readEntryWithPreview(pub(), "news", "old", token, {})).toMatchObject({ id: d.id, slug: "fresh" });
  });
});
