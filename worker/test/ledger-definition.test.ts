import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ledgerOf } from "../src/core/balance";
import { updateCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { holdWrite } from "./fixtures/held-db";
import { api, K, ledgerSite, line, sumOf } from "./fixtures/ledger";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const id = async (res: Response): Promise<string> => (await json(res)).id;

const item = { name: "item", type: "reference", collection: "items" };
const qty = (balance?: object) => ({ name: "qty", type: "number", integer: true, ...(balance ? { balance } : {}) });
const note = { name: "note", type: "text" };
const patch = (collection: string, body: unknown) => api("PATCH", `/api/collections/${collection}`, { key: K, body });
const fieldsOf = async (collection: string) => (await json(await api("GET", `/api/collections/${collection}`, { key: K }))).fields;
const indexes = async (): Promise<string[]> =>
  (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries_balance_%' ORDER BY name").all<{ name: string }>())
    .results.map((r) => r.name);

/** The collection `stock2`: the fields of `stock`, its qty without a balance. */
async function plainStock(): Promise<void> {
  expect((await api("POST", "/api/collections", { key: K, body: { name: "stock2", fields: [item, qty(), note] } })).status).toBe(201);
}
const line2 = async (item: string | null, n: number): Promise<string> => {
  const res = await api("POST", "/api/stock2", { key: K, body: { data: { ...(item === null ? {} : { item }), qty: n } } });
  expect(res.status).toBe(201);
  return id(res);
};
const newItem = async (title: string): Promise<string> =>
  id(await api("POST", "/api/items", { key: K, body: { data: { title }, status: "published" } }));

const breaksHint = "Add lines that bring them back into the range, or change min / max.";

describe("changing a ledger's definition", () => {
  it("adding or tightening a balance that the lines break is refused, naming up to 5 groups", async () => {
    const { a, b } = await ledgerSite();
    await plainStock();
    await line2(a, 2);
    await line2(a, -5);
    const others = [b];
    for (let i = 0; i < 5; i++) others.push(await newItem(`o${i}`));
    for (const o of others) await line2(o, -1);
    const sums = new Map<string, number>([[a, -3], ...others.map((o): [string, number] => [o, -1])]);
    const named = [...sums.keys()].sort().slice(0, 5);

    const res = await patch("stock2", { fields: [item, qty({ by: "item", min: 0 }), note] });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict",
      message: `The lines already break this balance: ${named.map((g) => `item "${g}" is at ${sums.get(g)} (below 0)`).join(", ")}`,
      hint: breaksHint,
    });
    expect(await fieldsOf("stock2")).toEqual([item, qty(), note]);
    expect(await indexes()).toEqual(["entries_balance_qty_0item"]); // stock's, none for stock2

    // A valid ledger (a at 7): tightening it below or above 7 is refused; a range that holds 7 is saved.
    await line(a, 10);
    await line(a, -3);
    for (const [balance, message] of [
      [{ by: "item", min: 8 }, `item "${a}" is at 7 (below 8)`],
      [{ by: "item", min: 0, max: 6 }, `item "${a}" is at 7 (above 6)`],
    ] as const) {
      const r = await patch("stock", { fields: [item, qty(balance), note] });
      expect(r.status).toBe(409);
      expect((await json(r)).error).toEqual({ code: "conflict", message: `The lines already break this balance: ${message}`, hint: breaksHint });
      expect((await fieldsOf("stock"))[1].balance).toEqual({ by: "item", min: 0 });
    }
    expect((await patch("stock", { fields: [item, qty({ by: "item", min: 0 }), note] })).status).toBe(200);
    expect((await patch("stock", { fields: [item, qty({ by: "item", min: 0, max: 7 }), note] })).status).toBe(200);
    expect((await fieldsOf("stock"))[1].balance).toEqual({ by: "item", min: 0, max: 7 });
  });

  it("a ledger without by is judged over the whole collection", async () => {
    await ledgerSite({ by: false });
    await line(null, 10);
    await line(null, -3);
    const res = await patch("stock", { fields: [item, qty({ min: 8 }), note] });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({ code: "conflict", message: "The lines already break this balance: qty is at 7 (below 8)", hint: breaksHint });
    expect((await fieldsOf("stock"))[1].balance).toEqual({ min: 0 });
  });

  it("lines with a qty but no item block adding the balance", async () => {
    const { a } = await ledgerSite();
    await plainStock();
    await line2(a, 5);
    const orphan = await line2(null, 3);
    expect((await api("POST", "/api/stock2", { key: K, body: { data: { note: "no qty, no item" } } })).status).toBe(201);

    const res = await patch("stock2", { fields: [item, qty({ by: "item", min: 0 }), note] });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `Lines have qty but no item: ${orphan}`, hint: "Set their item (or clear their qty), then send this change again.",
    });
    expect(await fieldsOf("stock2")).toEqual([item, qty(), note]);

    // With the orphan's item set, the balance is added.
    expect((await api("PATCH", `/api/stock2/${orphan}`, { key: K, body: { data: { item: a } } })).status).toBe(200);
    expect((await patch("stock2", { fields: [item, qty({ by: "item", min: 0 }), note] })).status).toBe(200);
  });

  it("amounts that are not integers block adding the balance", async () => {
    const { a } = await ledgerSite();
    expect((await api("POST", "/api/collections", { key: K, body: { name: "stock2", fields: [item, { name: "qty", type: "number" }, note] } })).status).toBe(201);
    await line2(a, 5);
    const half = await line2(a, 1.5);
    const gone = await line2(a, 0.25);
    expect((await api("DELETE", `/api/stock2/${gone}`, { key: K })).status).toBe(204); // a trashed line is no line

    const res = await patch("stock2", { fields: [item, qty({ by: "item", min: 0 }), note] });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `Lines have a qty that is not an integer: ${half}`,
      hint: "Set their qty to a whole number (or clear it), then send this change again.",
    });
    expect((await fieldsOf("stock2"))[1]).toEqual({ name: "qty", type: "number" });

    expect((await api("PATCH", `/api/stock2/${half}`, { key: K, body: { data: { qty: 2 } } })).status).toBe(200);
    expect((await patch("stock2", { fields: [item, qty({ by: "item", min: 0 }), note] })).status).toBe(200);
  });

  it("the orphan hint fits a balance that already exists (a changed by)", async () => {
    const { a } = await ledgerSite();
    const kinds = { name: "kind", type: "select", options: ["x", "y"] };
    expect((await patch("stock", { fields: [item, qty({ by: "item", min: 0 }), note, kinds] })).status).toBe(200);
    const l = await id(await line(a, 4));
    const res = await patch("stock", { fields: [item, qty({ by: "kind", min: 0 }), note, kinds] });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `Lines have qty but no kind: ${l}`, hint: "Set their kind (or clear their qty), then send this change again.",
    });
  });

  it("renaming the by field moves the groups with it", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    await line(a, -3);
    // Renaming and tightening in one update: the lines are read under the names stored now.
    const tight = await patch("stock", {
      fields: [{ ...item, name: "product", renamedFrom: "item" }, qty({ by: "product", min: 8 }), note],
    });
    expect(tight.status).toBe(409);
    expect((await json(tight)).error).toEqual({ code: "conflict", message: `The lines already break this balance: product "${a}" is at 7 (below 8)`, hint: breaksHint });
    expect(await fieldsOf("stock")).toEqual([item, qty({ by: "item", min: 0 }), note]);

    const res = await patch("stock", {
      fields: [{ ...item, name: "product", renamedFrom: "item" }, qty({ by: "product", min: 0 }), note],
    });
    expect(res.status).toBe(200);
    expect((await json(await api("GET", "/api/stock?balance=1", { key: K }))).items).toEqual([{ product: a, qty: 7 }]);
    expect(await indexes()).toEqual(["entries_balance_qty_0product"]);
    // The renamed ledger still holds: a line that would take a below 0 is refused.
    expect((await api("POST", "/api/stock", { key: K, body: { data: { product: a, qty: -8 } } })).status).toBe(409);
  });

  it("removing the by field without changing the balance is refused", async () => {
    const { a } = await ledgerSite();
    await line(a, 4);
    const res = await patch("stock", { fields: [qty({ by: "item", min: 0 }), note], allowRemove: ["item"] });
    expect(res.status).toBe(422);
    expect((await json(res)).error).toMatchObject({
      code: "validation_failed", issues: [{ path: "fields[0].balance.by", message: 'There is no field "item" in this collection' }],
    });
    expect(await fieldsOf("stock")).toEqual([item, qty({ by: "item", min: 0 }), note]);
  });

  it("removing the balance is always allowed, and its index goes", async () => {
    const { a } = await ledgerSite();
    await line(a, 4);
    expect((await patch("stock", { fields: [item, qty(), note] })).status).toBe(200);
    expect(await indexes()).toEqual([]);
    expect((await line(a, -10)).status).toBe(201);
  });

  it("removing the balance field with allowRemove deletes the amounts and ends the ledger", async () => {
    const { a } = await ledgerSite();
    await line(a, 4);
    await line(a, 2);
    expect((await patch("stock", { fields: [item, note] })).status).toBe(409);
    const res = await patch("stock", { fields: [item, note], allowRemove: ["qty"] });
    expect(res.status).toBe(200);
    expect((await json(res)).removed).toEqual([{ field: "qty", entries: 2 }]);
    const lines = (await env.DB.prepare("SELECT data FROM entries WHERE collection_id = (SELECT id FROM collections WHERE name = 'stock')")
      .all<{ data: string }>()).results.map((r) => JSON.parse(r.data) as unknown);
    expect(lines).toEqual([{ item: a }, { item: a }]);
    expect(ledgerOf(await fieldsOf("stock"))).toBeNull();
    expect(await indexes()).toEqual([]);
  });

  it("a ledger cannot become a single collection", async () => {
    const { a } = await ledgerSite();
    await line(a, 4);
    const res = await patch("stock", { kind: "single" });
    expect(res.status).toBe(422);
    expect((await json(res)).error).toMatchObject({
      code: "validation_failed", issues: [{ path: "kind", message: "A single collection cannot hold a ledger (fields[1] has a balance)" }],
    });
    expect((await json(await api("GET", "/api/collections/stock", { key: K }))).kind).toBe("list");
    // Nor in one update that sends both.
    const both = await patch("stock", { kind: "single", fields: [item, qty({ by: "item", min: 0 }), note] });
    expect(both.status).toBe(422);
    expect((await json(both)).error.issues).toEqual([{ path: "kind", message: "A single collection cannot hold a ledger (fields[1] has a balance)" }]);
  });

  it("a line written between the check and the save cannot slip through", async () => {
    const { a } = await ledgerSite();
    await plainStock();
    await line2(a, 5);
    // updateCollection has found nothing broken; its save is held until a -9 line takes a to -4.
    const h = holdWrite(createCtx(env, "https://cms.test", "admin"), /UPDATE collections SET/);
    const saving = updateCollection(h.ctx, "stock2", { fields: [item, qty({ by: "item", min: 0 }), note] }).then(() => null, (e: unknown) => e);
    await h.reached;
    await line2(a, -9);
    h.release();
    expect(await saving).toMatchObject({
      code: "conflict", message: `The lines already break this balance: item "${a}" is at -4 (below 0)`, hint: breaksHint,
    });
    expect(await fieldsOf("stock2")).toEqual([item, qty(), note]);
    expect(await sumOf(a)).toBe(0); // stock's own lines: none
  });

  it("a line without an item written between the check and the save cannot slip through", async () => {
    const { a } = await ledgerSite();
    await plainStock();
    await line2(a, 5);
    const h = holdWrite(createCtx(env, "https://cms.test", "admin"), /UPDATE collections SET/);
    const saving = updateCollection(h.ctx, "stock2", { fields: [item, qty({ by: "item", min: 0 }), note] }).then(() => null, (e: unknown) => e);
    await h.reached;
    const orphan = await line2(null, 2);
    h.release();
    expect(await saving).toMatchObject({ code: "conflict", message: `Lines have qty but no item: ${orphan}` });
    expect(await fieldsOf("stock2")).toEqual([item, qty(), note]);
  });

  it("an amount that is not an integer written between the check and the save cannot slip through", async () => {
    const { a } = await ledgerSite();
    expect((await api("POST", "/api/collections", { key: K, body: { name: "stock2", fields: [item, { name: "qty", type: "number" }, note] } })).status).toBe(201);
    await line2(a, 5);
    const h = holdWrite(createCtx(env, "https://cms.test", "admin"), /UPDATE collections SET/);
    const saving = updateCollection(h.ctx, "stock2", { fields: [item, qty({ by: "item", min: 0 }), note] }).then(() => null, (e: unknown) => e);
    await h.reached;
    const half = await line2(a, 2.5);
    h.release();
    expect(await saving).toMatchObject({ code: "conflict", message: `Lines have a qty that is not an integer: ${half}` });
    expect((await fieldsOf("stock2"))[1]).toEqual({ name: "qty", type: "number" });
  });
});
