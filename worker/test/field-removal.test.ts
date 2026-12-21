import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { createCollection, updateCollection } from "../src/core/collections";
import { createEntry, getEntryRecord, restoreRevision } from "../src/core/entries";
import { trashEntry } from "../src/core/trash";
import { holdWrite } from "./fixtures/held-db";

const admin = () => createCtx(env, "https://cms.test", "admin");
const as = (id: string) => createCtx(env, "https://cms.test", "admin", { id, name: id });

const stored = async (id: string) =>
  JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as unknown;
const storedFields = async (name: string) =>
  JSON.parse((await env.DB.prepare("SELECT fields FROM collections WHERE name = ?").bind(name).first<{ fields: string }>())!.fields) as unknown;
const entryRow = (id: string) =>
  env.DB.prepare("SELECT updated_at, updated_by FROM entries WHERE id = ?").bind(id).first<{ updated_at: string; updated_by: string | null }>();
interface Rev { id: string; data: string; authored_by: string | null; replaced_by: string | null; replaced_at: string }
const revisions = async (id: string) =>
  (await env.DB.prepare("SELECT id, data, authored_by, replaced_by, replaced_at FROM entry_revisions WHERE entry_id = ? ORDER BY rowid")
    .bind(id).all<Rev>()).results;
const setRaw = (id: string, path: string, jsonValue: string) =>
  env.DB.prepare("UPDATE entries SET data = json_set(data, ?, json(?)) WHERE id = ?").bind(path, jsonValue, id).run();

const title = { name: "title", type: "text" };
const body = { name: "body", type: "text" };

/** posts: A (live, body "x"), B (trashed, body "y"), C (no body). */
async function posts(ctx: Ctx = admin()) {
  await createCollection(admin(), { name: "posts", fields: [title, body] });
  const a = await createEntry(ctx, "posts", { data: { title: "A", body: "x" } });
  const b = await createEntry(ctx, "posts", { data: { title: "B", body: "y" } });
  await trashEntry(admin(), "posts", b.id);
  const c = await createEntry(ctx, "posts", { data: { title: "C" } });
  return { a, b, c };
}

describe("removing a field deletes its values", () => {
  it("allowRemove deletes the values in live and trashed entries", async () => {
    const { a, b, c } = await posts();
    const before = await entryRow(a.id);
    const u = await updateCollection(admin(), "posts", { fields: [title], allowRemove: ["body"] });
    expect(u.removed).toStrictEqual([{ field: "body", entries: 2 }]);
    expect(await stored(a.id)).toStrictEqual({ title: "A" });
    expect(await stored(b.id)).toStrictEqual({ title: "B" });
    expect(await stored(c.id)).toStrictEqual({ title: "C" });
    expect(await entryRow(a.id)).toStrictEqual(before);
    expect(await storedFields("posts")).toStrictEqual([title]);
  });

  it("each entry holding a value gets one revision with the old content", async () => {
    const { a, b, c } = await posts(as("u_writer"));
    const d = await createEntry(admin(), "posts", { data: { title: "D" } });
    await setRaw(d.id, "$.body", "null");
    const had = { [a.id]: await revisions(a.id), [b.id]: await revisions(b.id) };
    await updateCollection(as("u_remover"), "posts", { fields: [title], allowRemove: ["body"] });
    for (const [e, data] of [[a, { title: "A", body: "x" }], [b, { title: "B", body: "y" }]] as const) {
      const fresh = (await revisions(e.id)).slice(had[e.id]!.length);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]!.id).toMatch(/^r_[0-9a-z]{12}$/);
      expect(JSON.parse(fresh[0]!.data)).toStrictEqual(data);
      expect(fresh[0]!.replaced_by).toBe("u_remover");
      expect(fresh[0]!.authored_by).toBe("u_writer");
    }
    expect(await revisions(c.id)).toStrictEqual([]);
    expect(await revisions(d.id)).toStrictEqual([]);
    expect(await stored(d.id)).toStrictEqual({ title: "D" });
    // The admin context has no user: replaced_by is null.
    await createCollection(admin(), { name: "notes", fields: [title, body] });
    const n = await createEntry(admin(), "notes", { data: { title: "N", body: "z" } });
    await updateCollection(admin(), "notes", { fields: [title], allowRemove: ["body"] });
    expect((await revisions(n.id)).map((r) => [r.replaced_by, r.authored_by])).toStrictEqual([[null, null]]);
  });

  it("a value written after the count still gets its revision", async () => {
    await createCollection(admin(), { name: "posts", fields: [title, body] });
    const e = await createEntry(admin(), "posts", { data: { title: "A" } });
    const plain = await createEntry(admin(), "posts", { data: { title: "B" } });
    // The count saw no value (no allowRemove needed); the batch is held until a value lands under body.
    const h = holdWrite(admin(), /UPDATE collections SET/);
    const saving = updateCollection(h.ctx, "posts", { fields: [title] });
    await h.reached;
    await setRaw(e.id, "$.body", '"late"');
    h.release();
    const u = await saving;
    expect(u.removed).toBeUndefined();
    expect(await stored(e.id)).toStrictEqual({ title: "A" });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(1);
    expect(JSON.parse(revs[0]!.data)).toStrictEqual({ title: "A", body: "late" });
    expect(await revisions(plain.id)).toStrictEqual([]);
  });

  it("undo: add the field back and restore the snapshot revision", async () => {
    const { a } = await posts();
    await updateCollection(admin(), "posts", { fields: [title], allowRemove: ["body"] });
    expect((await getEntryRecord(admin(), "posts", a.id)).data).toStrictEqual({ title: "A" });
    await updateCollection(admin(), "posts", { fields: [title, body] });
    const [rev] = await revisions(a.id);
    await restoreRevision(admin(), "posts", a.id, rev!.id);
    expect((await getEntryRecord(admin(), "posts", a.id)).data).toStrictEqual({ title: "A", body: "x" });
  });

  const list = (name: string, ...subs: { name: string; type: string }[]) => ({ name, type: "list", fields: subs });
  const sku = { name: "sku", type: "text" };
  const qty = { name: "qty", type: "number" };
  const ok = { name: "ok", type: "boolean" };
  const meta = { name: "meta", type: "json" };

  it("a list sub-field: removed from every item, other keys and item order kept, non-object items kept", async () => {
    await createCollection(admin(), { name: "shop", fields: [title, list("items", sku, qty, ok, meta)] });
    const e = await createEntry(admin(), "shop", { data: { title: "A" } });
    await setRaw(e.id, "$.items", JSON.stringify([{ sku: "a", qty: 1, ok: true }, "raw", { qty: 2, meta: { x: 1 } }, { sku: "b" }]));
    const other = await createEntry(admin(), "shop", { data: { title: "B", items: [{ qty: 3 }] } });
    const u = await updateCollection(admin(), "shop", { fields: [title, list("items", qty, ok, meta)], allowRemove: ["items.sku"] });
    expect(u.removed).toStrictEqual([{ field: "items.sku", entries: 1 }]);
    expect(await stored(e.id)).toStrictEqual({ title: "A", items: [{ qty: 1, ok: true }, "raw", { qty: 2, meta: { x: 1 } }, {}] });
    expect(await stored(other.id)).toStrictEqual({ title: "B", items: [{ qty: 3 }] });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(1);
    expect(JSON.parse(revs[0]!.data)).toStrictEqual({
      title: "A", items: [{ sku: "a", qty: 1, ok: true }, "raw", { qty: 2, meta: { x: 1 } }, { sku: "b" }],
    });
    expect(await revisions(other.id)).toStrictEqual([]);
  });

  it("a list sub-field holding only null: no confirmation, no revision, the key is gone", async () => {
    await createCollection(admin(), { name: "shop", fields: [title, list("items", sku, qty)] });
    const e = await createEntry(admin(), "shop", { data: { title: "A", items: [{ qty: 1 }] } });
    await setRaw(e.id, "$.items[0].sku", "null");
    const u = await updateCollection(admin(), "shop", { fields: [title, list("items", qty)] });
    expect(u.removed).toBeUndefined();
    expect(await stored(e.id)).toStrictEqual({ title: "A", items: [{ qty: 1 }] });
    expect(await revisions(e.id)).toStrictEqual([]);
  });

  it("regression: removing a sub-field of a list that holds a string item works", async () => {
    await createCollection(admin(), { name: "shop", fields: [title, list("items", sku, qty)] });
    const e = await createEntry(admin(), "shop", { data: { title: "A" } });
    await setRaw(e.id, "$.items", '["raw"]');
    const u = await updateCollection(admin(), "shop", { fields: [title, list("items", qty)] });
    expect(u.removed).toBeUndefined();
    expect(await stored(e.id)).toStrictEqual({ title: "A", items: ["raw"] });
  });

  it("several removals and a rename in one update: one snapshot per entry, renamed in the snapshot too", async () => {
    await createCollection(admin(), { name: "shop", fields: [title, body, list("items", sku, qty)] });
    const a = await createEntry(admin(), "shop", { data: { title: "A", body: "x", items: [{ sku: "s", qty: 1 }] } });
    const b = await createEntry(admin(), "shop", { data: { title: "B", body: "y" } });
    const c = await createEntry(admin(), "shop", { data: { title: "C", items: [{ sku: "t" }, { qty: 2 }] } });
    const d = await createEntry(admin(), "shop", { data: { title: "D", items: [{ qty: 3 }] } });
    const u = await updateCollection(admin(), "shop", {
      fields: [{ ...title, name: "headline", renamedFrom: "title" }, list("items", qty)], allowRemove: ["body", "items.sku"],
    });
    expect(u.removed).toStrictEqual([{ field: "body", entries: 2 }, { field: "items.sku", entries: 2 }]);
    expect(u.renamed).toStrictEqual([{ from: "title", to: "headline", entries: 4 }]);
    const snapshot = async (id: string) => {
      const revs = await revisions(id);
      expect(revs).toHaveLength(1);
      return JSON.parse(revs[0]!.data) as unknown;
    };
    expect(await snapshot(a.id)).toStrictEqual({ headline: "A", body: "x", items: [{ sku: "s", qty: 1 }] });
    expect(await snapshot(b.id)).toStrictEqual({ headline: "B", body: "y" });
    expect(await snapshot(c.id)).toStrictEqual({ headline: "C", items: [{ sku: "t" }, { qty: 2 }] });
    expect(await revisions(d.id)).toStrictEqual([]);
    expect(await stored(a.id)).toStrictEqual({ headline: "A", items: [{ qty: 1 }] });
    expect(await stored(b.id)).toStrictEqual({ headline: "B" });
    expect(await stored(c.id)).toStrictEqual({ headline: "C", items: [{}, { qty: 2 }] });
    expect(await stored(d.id)).toStrictEqual({ headline: "D", items: [{ qty: 3 }] });
  });

  it("list renamed and sub-field removed in one update", async () => {
    await createCollection(admin(), { name: "shop", fields: [title, list("items", sku, qty)] });
    const e = await createEntry(admin(), "shop", { data: { title: "A", items: [{ sku: "s", qty: 1 }, { qty: 2 }] } });
    const u = await updateCollection(admin(), "shop", {
      fields: [title, { ...list("lines", qty), renamedFrom: "items" }], allowRemove: ["items.sku"],
    });
    expect(u.removed).toStrictEqual([{ field: "items.sku", entries: 1 }]);
    expect(await stored(e.id)).toStrictEqual({ title: "A", lines: [{ qty: 1 }, { qty: 2 }] });
    const revs = await revisions(e.id);
    expect(revs).toHaveLength(1);
    expect(JSON.parse(revs[0]!.data)).toStrictEqual({ title: "A", lines: [{ sku: "s", qty: 1 }, { qty: 2 }] });
  });

  it("more than 31 fields removed in one update", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, type: "text" }));
    await createCollection(admin(), { name: "wide", fields: [title, ...many] });
    const e = await createEntry(admin(), "wide", { data: { title: "A", ...Object.fromEntries(many.map((f) => [f.name, f.name])) } });
    const u = await updateCollection(admin(), "wide", { fields: [title], allowRemove: many.map((f) => f.name) });
    expect(u.removed).toHaveLength(40);
    expect(await stored(e.id)).toStrictEqual({ title: "A" });
    expect(await revisions(e.id)).toHaveLength(1);
  });

  it("removing a unique field drops its index; another collection's same-name index stays", async () => {
    const uniqueSku = { name: "sku", type: "text", unique: true };
    const indexed = async () =>
      (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'entries_unique_sku'").first()) !== null;
    for (const name of ["p1", "p2"]) {
      await createCollection(admin(), { name, fields: [title, uniqueSku] });
      await createEntry(admin(), name, { data: { title: "A", sku: "S1" } });
    }
    await updateCollection(admin(), "p1", { fields: [title], allowRemove: ["sku"] });
    expect(await indexed()).toBe(true);
    await expect(createEntry(admin(), "p2", { data: { title: "B", sku: "S1" } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.sku" })],
    });
    await updateCollection(admin(), "p2", { fields: [title], allowRemove: ["sku"] });
    expect(await indexed()).toBe(false);
  });

  it("a batch D1 refuses changes nothing", async () => {
    const { a, b } = await posts();
    const ctx = admin();
    const db = ctx.db;
    ctx.db = new Proxy(db, {
      get(t, p) {
        if (p === "batch") return () => Promise.reject(new Error("D1_ERROR: exceeded the time limit"));
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(updateCollection(ctx, "posts", { fields: [title], allowRemove: ["body"] })).rejects.toMatchObject({
      code: "payload_too_large",
      message: "The update did not finish in one database batch, so nothing was changed",
      hint: "The collection has too many entries and revisions to change in one go. Remove step by step instead: clear the field a " +
        'few entries at a time (entries batch, or save_entries over MCP, with {"<field>": null}; for a field inside a list, write the list ' +
        "without it), then remove it: a field without values needs no allowRemove.",
    });
    expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: "D1_ERROR: exceeded the time limit" }));
    logged.mockRestore();
    expect(await storedFields("posts")).toStrictEqual([title, body]);
    expect(await stored(a.id)).toStrictEqual({ title: "A", body: "x" });
    expect(await stored(b.id)).toStrictEqual({ title: "B", body: "y" });
    expect(await revisions(a.id)).toStrictEqual([]);
  });

  it("a batch D1 refuses with both a rename and a removal names both ways step by step", async () => {
    await posts();
    const ctx = admin();
    const db = ctx.db;
    ctx.db = new Proxy(db, {
      get(t, p) {
        if (p === "batch") return () => Promise.reject(new Error("D1_ERROR: exceeded the time limit"));
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(updateCollection(ctx, "posts", { fields: [{ ...title, name: "headline", renamedFrom: "title" }], allowRemove: ["body"] }))
      .rejects.toMatchObject({
        code: "payload_too_large",
        hint: expect.stringMatching(/^The collection has too many entries and revisions to change in one go\. Rename step by step instead: [\s\S]* Remove step by step instead: /),
      });
    await expect(updateCollection(ctx, "posts", { fields: [{ ...title, name: "headline", renamedFrom: "title" }], allowRemove: ["body"] }))
      .rejects.toMatchObject({
        hint: expect.stringContaining(
          "add the new field next to the old one (collections update, or update_collection over MCP), copy each entry's value into it with " +
          "entries update (update_entry over MCP), then remove the old field with collections update and allowRemove.",
        ),
      });
    logged.mockRestore();
  });

  it("the activity row carries detail.removed", async () => {
    await posts();
    await updateCollection(admin(), "posts", { fields: [title], allowRemove: ["body"] });
    const row = await env.DB.prepare("SELECT detail FROM activity WHERE action = 'collection.update'").first<{ detail: string }>();
    expect(JSON.parse(row!.detail)).toStrictEqual({ changed: ["fields"], removed: [{ field: "body", entries: 2 }] });
  });

  it("rename onto a removed name: no conflict, and revisions lose that name", async () => {
    const note = { name: "note", type: "text" };
    await createCollection(admin(), { name: "posts", fields: [title, body, note] });
    const e = await createEntry(admin(), "posts", { data: { title: "A", body: "x" } });
    await updateCollection(admin(), "posts", { fields: [title, note], allowRemove: ["body"] });
    expect(JSON.parse((await revisions(e.id))[0]!.data)).toStrictEqual({ title: "A", body: "x" });
    const u = await updateCollection(admin(), "posts", { fields: [title, { ...note, name: "body", renamedFrom: "note" }] });
    expect(u.renamed).toStrictEqual([{ from: "note", to: "body", entries: 0 }]);
    expect(JSON.parse((await revisions(e.id))[0]!.data)).toStrictEqual({ title: "A" });
  });

  it("conflict hint says the values are deleted", async () => {
    await posts();
    await expect(updateCollection(admin(), "posts", { fields: [title] })).rejects.toMatchObject({
      code: "conflict", status: 409,
      message: "Removing fields that hold values: body (2 entries)",
      hint: "If a field was renamed, give the new field renamedFrom with the old name and its values move. Otherwise removing it deletes " +
        "its values from every entry (trash included); each entry keeps its content before the removal as a revision. To remove it, " +
        'send allowRemove: ["body"] (CLI: --allow-remove body).',
    });
  });
});
