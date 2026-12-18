import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCtx } from "../src/core/context";
import { createEntry, updateEntry } from "../src/core/entries";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import { holdEntryUpdate, holdWrite } from "./fixtures/held-db";
import { api, K, ledgerSite, line, sumOf } from "./fixtures/ledger";

// Every entry write is saved under the definition it read: a collection update that lands between the read and the
// write's batch fails the write (409), so a tightened balance, a balance added or a changed by is never missed.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const id = async (res: Response): Promise<string> => {
  expect(res.status).toBe(201);
  return (await json(res)).id;
};
const admin = () => createCtx(env, "https://cms.test", "admin");
const item = { name: "item", type: "reference", collection: "items" };
const qty = (balance?: object) => ({ name: "qty", type: "number", integer: true, ...(balance ? { balance } : {}) });
const note = { name: "note", type: "text" };
const define = (collection: string, fields: unknown[]) => api("PATCH", `/api/collections/${collection}`, { key: K, body: { fields } });
const settled = <T>(p: Promise<T>) => p.then(() => null, (e: unknown) => e);
const holdInsert = (ctx = admin()) => holdWrite(ctx, /^\s*INSERT INTO entries\b/i);

const CHANGED = {
  code: "conflict", message: "The collection changed while this was being saved",
  hint: 'Read collection "stock" again (its fields changed meanwhile) and retry.',
};

describe("a collection update between a write's read and its save", () => {
  it("a line held while the balance is tightened is refused, nothing saved", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const h = holdInsert();
    const saving = settled(createEntry(h.ctx, "stock", { data: { item: a, qty: -3 } }));
    await h.reached;
    expect((await define("stock", [item, qty({ by: "item", min: 8 }), note])).status).toBe(200);
    h.release();
    expect(await saving).toMatchObject({ ...CHANGED, status: 409 });
    expect(await sumOf(a)).toBe(10);
  });

  it("a line without an item held while the balance is added is refused, no orphan saved", async () => {
    await ledgerSite();
    expect((await api("POST", "/api/collections", { key: K, body: { name: "plain", fields: [item, qty(), note] } })).status).toBe(201);
    const h = holdInsert();
    const saving = settled(createEntry(h.ctx, "plain", { data: { qty: 3 } }));
    await h.reached;
    expect((await define("plain", [item, qty({ by: "item", min: 0 }), note])).status).toBe(200);
    h.release();
    expect(await saving).toMatchObject({ code: "conflict", message: CHANGED.message, hint: 'Read collection "plain" again (its fields changed meanwhile) and retry.' });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE collection_id = (SELECT id FROM collections WHERE name = 'plain')").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("a batch held while the balance is tightened is refused, nothing saved", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const ctx = admin();
    const items = [{ slug: "s1", create: true, data: { item: a, qty: -1 } }, { slug: "s2", create: true, data: { item: a, qty: -2 } }];
    const reads = await ctx.db.batch(batchReads(ctx.db, "stock", items));
    const h = holdInsert(ctx);
    const saving = settled(saveEntries(h.ctx, "stock", items, reads));
    await Promise.race([h.reached, saving]);
    expect((await define("stock", [item, qty({ by: "item", min: 8 }), note])).status).toBe(200);
    h.release();
    expect(await saving).toMatchObject(CHANGED);
    expect(await sumOf(a)).toBe(10);
  });

  it("a trash held while a max is set is refused, the line kept", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const taking = await id(await line(a, -3));
    const h = holdEntryUpdate(admin());
    const trashing = settled(trashEntry(h.ctx, "stock", taking));
    await h.reached;
    expect((await define("stock", [item, qty({ by: "item", min: 0, max: 8 }), note])).status).toBe(200);
    h.release();
    expect(await trashing).toMatchObject(CHANGED);
    expect(await sumOf(a)).toBe(7);
  });

  it("a restore held while the balance is tightened is refused, the line left in the trash", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const taking = await id(await line(a, -3));
    expect((await api("DELETE", `/api/stock/${taking}`, { key: K })).status).toBe(204);
    const h = holdEntryUpdate(admin());
    const restoring = settled(restoreFromTrash(h.ctx, taking));
    await h.reached;
    expect((await define("stock", [item, qty({ by: "item", min: 8 }), note])).status).toBe(200);
    h.release();
    expect(await restoring).toMatchObject(CHANGED);
    expect(await sumOf(a)).toBe(10);
  });

  it("entry writes do not trip each other's guard", async () => {
    const { a } = await ledgerSite();
    const first = await id(await line(a, 10));
    const h = holdEntryUpdate(admin());
    const editing = settled(updateEntry(h.ctx, "stock", first, { data: { note: "opening" } }));
    await h.reached;
    // Other writes to the same collection land meanwhile: a create, an update, a trash.
    const other = await id(await line(a, -2));
    expect((await api("PATCH", `/api/stock/${other}`, { key: K, body: { data: { note: "sold" } } })).status).toBe(200);
    const third = await id(await line(a, -1));
    expect((await api("DELETE", `/api/stock/${third}`, { key: K })).status).toBe(204);
    h.release();
    expect(await editing).toBeNull();
    expect((await json(await api("GET", `/api/stock/${first}`, { key: K }))).data.note).toBe("opening");
    expect(await sumOf(a)).toBe(8);
  });
});
