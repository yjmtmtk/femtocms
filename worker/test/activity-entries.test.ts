import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import {
  createEntry, publishEntry, putSingle, requestReview, restoreRevision, unpublishEntry, updateEntry,
} from "../src/core/entries";
import { listRevisions } from "../src/core/revisions";
import { emptyTrash, restoreFromTrash, trashEntry } from "../src/core/trash";
import { holdWrite } from "./fixtures/held-db";
import { paidEnv } from "./fixtures/plan";
import { rowsDb } from "./fixtures/rows-db";
import { ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

// Entry writes are logged in their own batch: one row per save that changed something, none for a no-op or a lost race.

const KEY = testKey("k_ed", "claude.ai");
const ed = (): Ctx => ({ ...userCtx("editor", "u_ed", "ed"), key: KEY });
const admin = () => createCtx(env, ORIGIN, "admin");

interface Row {
  id: number; at: string; user_id: string | null; user_name: string | null; key_id: string | null; connection: string | null;
  action: string; target_type: string; target_id: string | null; collection: string | null; label: string | null; detail: string | null;
}
const activity = async () => (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all<Row>()).results;
const actions = async () => (await activity()).map((r) => `${r.action} ${r.label}`);

async function batch(ctx: Ctx, collection: string, items: unknown[]) {
  const reads = await ctx.db.batch(batchReads(ctx.db, collection, items));
  return saveEntries(ctx, collection, items, reads);
}

beforeEach(async () => {
  await seedUser("u_ed", "ed", "editor");
  await createCollection(admin(), { name: "news", kind: "list", fields: [
    { name: "title", type: "text", required: true }, { name: "body", type: "markdown" },
  ] });
  await createCollection(admin(), { name: "site", kind: "single", fields: [{ name: "title", type: "text" }] });
  await env.DB.exec("DELETE FROM activity"); // the collection.create rows: these tests count entry rows only
});

describe("entry writes are logged", () => {
  it("create, update, publish, unpublish log one row each", async () => {
    const e = await createEntry(ed(), "news", { data: { title: "A" } });
    const [row] = await activity();
    expect(row).toMatchObject({
      action: "entry.create", target_type: "entry", target_id: e.id, collection: "news", label: "A",
      user_id: "u_ed", user_name: "ed", key_id: "k_ed", connection: "claude.ai", detail: null,
    });

    const p = await createEntry(ed(), "news", { data: { title: "P" }, status: "published" });
    expect((await activity())[1]).toMatchObject({ action: "entry.create", target_id: p.id, label: "P", detail: '{"status":"published"}' });

    await updateEntry(ed(), "news", e.id, { data: { title: "B" } });
    await publishEntry(ed(), "news", e.id);
    await unpublishEntry(ed(), "news", e.id);
    expect(await actions()).toEqual(["entry.create A", "entry.create P", "entry.update B", "entry.publish B", "entry.unpublish B"]);
    expect((await activity()).slice(2).every((r) => r.target_id === e.id && r.detail === null)).toBe(true);
  });

  it("a long title is logged as its first 200 characters", async () => {
    await createEntry(ed(), "news", { data: { title: "t".repeat(300) } });
    expect((await activity())[0]!.label).toBe("t".repeat(200));
  });

  it("PUT on a single collection", async () => {
    await putSingle(ed(), "site", { data: { title: "one" } });
    await putSingle(ed(), "site", { data: { title: "two" } });
    await putSingle(ed(), "site", { data: { title: "two" }, status: "published" });
    expect(await actions()).toEqual(["entry.create one", "entry.update two", "entry.publish two"]);
    expect((await activity()).every((r) => r.collection === "site")).toBe(true);
  });

  it("request review and restore revision", async () => {
    const e = await createEntry(ed(), "news", { data: { title: "A" } });
    await requestReview(ed(), "news", e.id);
    await requestReview(ed(), "news", e.id);
    expect(await actions()).toEqual(["entry.create A", "entry.request_review A"]);
    expect((await activity())[1]).toMatchObject({ target_id: e.id, collection: "news", key_id: "k_ed", detail: null });

    await updateEntry(ed(), "news", e.id, { data: { title: "B" } });
    const [rev] = await listRevisions(ed(), "news", e.id);
    await restoreRevision(ed(), "news", e.id, rev!.id);
    expect(await actions()).toEqual(["entry.create A", "entry.request_review A", "entry.update B", "entry.restore_revision A"]);
    expect((await activity()).at(-1)!.detail).toBe(JSON.stringify({ revision: rev!.id }));
  });

  it("no-op saves log nothing", async () => {
    const e = await createEntry(ed(), "news", { data: { title: "A" } });
    const p = await createEntry(ed(), "news", { data: { title: "P" }, status: "published" });
    expect(await activity()).toHaveLength(2);
    await updateEntry(ed(), "news", e.id, { data: { title: "A" } });
    await unpublishEntry(ed(), "news", e.id);
    await publishEntry(ed(), "news", p.id);
    const out = await batch(ed(), "news", [{ id: e.id, data: { title: "A" } }]);
    expect(out.items[0]!.result).toBe("unchanged");
    expect(await activity()).toHaveLength(2);
  });

  it("a save that lost a race logs nothing", async () => {
    const e = await createEntry(ed(), "news", { data: { title: "A" } });
    const h = holdWrite(ed(), /^\s*UPDATE entries\b/i);
    const saving = updateEntry(h.ctx, "news", e.id, { data: { title: "B" } }).then(() => null, (err: unknown) => err);
    await h.reached;
    await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind(JSON.stringify({ title: "Z" }), e.id).run();
    h.release();
    expect(await saving).toMatchObject({ code: "conflict" });
    expect(await actions()).toEqual(["entry.create A"]);
  });
});

describe("entry batches are logged", () => {
  it("a batch logs one row per changed item with its own action", async () => {
    const b = await createEntry(admin(), "news", { data: { title: "B" } });
    const c = await createEntry(admin(), "news", { data: { title: "C" } });
    const d = await createEntry(admin(), "news", { data: { title: "D" }, status: "published" });
    const e = await createEntry(admin(), "news", { data: { title: "E" } });
    await env.DB.exec("DELETE FROM activity");
    const out = await batch(ed(), "news", [
      { slug: "a", create: true, data: { title: "A" } },
      { id: b.id, data: { title: "B2" } },
      { id: c.id, status: "published" },
      { id: d.id, status: "draft" },
      { id: e.id, data: { title: "E" } },
    ]);
    expect(out.items.map((i) => i.result)).toEqual(["created", "updated", "updated", "updated", "unchanged"]);
    const rows = await activity();
    expect(rows.map((r) => [r.action, r.target_id, r.label])).toEqual([
      ["entry.create", out.items[0]!.id, "A"],
      ["entry.update", b.id, "B2"],
      ["entry.publish", c.id, "C"],
      ["entry.unpublish", d.id, "D"],
    ]);
    expect(rows.every((r) => r.collection === "news" && r.user_name === "ed" && r.key_id === "k_ed" && r.connection === "claude.ai" && r.detail === null))
      .toBe(true);
  });

  it("a refused batch logs nothing", async () => {
    const b = await createEntry(admin(), "news", { data: { title: "B" } });
    await env.DB.exec("DELETE FROM activity");
    await expect(batch(ed(), "news", [
      { id: b.id, data: { title: "B2" } },
      { slug: "bad", create: true, data: { title: 42 } },
    ])).rejects.toMatchObject({ code: "validation_failed" });
    expect(await activity()).toEqual([]);
  });

  it("a batch of the Paid maximum is one log statement", async () => {
    const m = rowsDb(env.DB);
    const ctx = createCtx({ ...paidEnv(), DB: m.db }, ORIGIN, "editor", { id: "u_ed", name: "ed" }, KEY);
    const items = Array.from({ length: 1000 }, (_, i) => ({ slug: `s-${i}`, create: true, data: { title: `T${i}` } }));
    const out = await batch(ctx, "news", items);
    expect(out.items).toHaveLength(1000);
    const rows = await activity();
    expect(rows).toHaveLength(1000);
    expect(rows[999]).toMatchObject({ action: "entry.create", label: "T999", target_id: out.items[999]!.id });
    const write = m.trips.at(-1)!;
    expect(write.filter((s) => s.sql.startsWith("INSERT INTO activity"))).toHaveLength(1);
  });
});

describe("entries of a private collection are logged by id", () => {
  // A private collection holds what visitors send (a form's name, email): the log keeps 365 days, so it names the entry
  // by id, never by text from it (a slug can be a name too).
  beforeEach(async () => {
    await createCollection(admin(), { name: "inquiries", kind: "list", public: false, fields: [
      { name: "name", type: "text" }, { name: "message", type: "markdown" },
    ] });
    await env.DB.exec("DELETE FROM activity");
  });

  it("a save logs the id, even when the entry has a slug", async () => {
    const a = await createEntry(ed(), "inquiries", { data: { name: "Hanako Yamada", message: "Hi" } });
    const t = await createEntry(ed(), "inquiries", { data: { name: "Taro Sato" }, slug: "taro-sato" });
    await updateEntry(ed(), "inquiries", a.id, { data: { name: "Hanako Y." } });
    expect(await actions()).toEqual([`entry.create ${a.id}`, `entry.create ${t.id}`, `entry.update ${a.id}`]);
  });

  it("a batch logs the id", async () => {
    const out = await batch(ed(), "inquiries", [{ slug: "hanako-yamada", create: true, data: { name: "Hanako Yamada" } }]);
    expect(await actions()).toEqual([`entry.create ${out.items[0]!.id}`]);
  });

  it("trash and empty trash log the id", async () => {
    const a = await createEntry(ed(), "inquiries", { data: { name: "Hanako Yamada" }, slug: "hanako-yamada" });
    await trashEntry(ed(), "inquiries", a.id);
    await emptyTrash(admin());
    const labels = (await activity()).map((r) => r.label);
    expect(labels).not.toContain("Hanako Yamada");
    expect(labels).not.toContain("hanako-yamada");
    expect(labels.slice(1)).toEqual([a.id, a.id]);
  });
});

describe("entries are named by title, then slug, then id", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "products", kind: "list", fields: [{ name: "sku", type: "text" }, { name: "title", type: "text" }] });
    await createCollection(admin(), { name: "notes", kind: "list", fields: [{ name: "head", type: "text" }] });
    await env.DB.exec("DELETE FROM activity");
  });

  it("a save, a trash, a restore and an empty trash use the title, not the first text field", async () => {
    const a = await createEntry(ed(), "products", { data: { sku: "A-1", title: "Blue shirt" }, slug: "blue" });
    await trashEntry(ed(), "products", a.id);
    await restoreFromTrash(ed(), a.id);
    await trashEntry(ed(), "products", a.id);
    await emptyTrash(admin());
    expect((await activity()).map((r) => `${r.action} ${r.label}`)).toEqual([
      "entry.create Blue shirt", "entry.trash Blue shirt", "entry.restore Blue shirt", "entry.trash Blue shirt", "trash.empty Blue shirt",
    ]);
  });

  it("without a title the slug, then the id (never another text field)", async () => {
    const s = await createEntry(ed(), "notes", { data: { head: "Heading" }, slug: "s1" });
    const i = await createEntry(ed(), "notes", { data: { head: "Other" } });
    await trashEntry(ed(), "notes", s.id);
    await trashEntry(ed(), "notes", i.id);
    expect((await activity()).map((r) => `${r.action} ${r.label}`)).toEqual([
      "entry.create s1", `entry.create ${i.id}`, "entry.trash s1", `entry.trash ${i.id}`,
    ]);
  });
});
