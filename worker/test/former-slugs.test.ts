import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, publishEntry, updateEntry } from "../src/core/entries";
import { listRevisions } from "../src/core/revisions";
import { restoreRevision } from "../src/core/entries";
import { emptyTrash, trashEntry } from "../src/core/trash";
import { holdEntryUpdate } from "./fixtures/held-db";

const admin = () => createCtx(env, "https://cms.test", "admin");
const news = { name: "news", kind: "list", fields: [{ name: "title", type: "text" }] };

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
