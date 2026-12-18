import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, K, ledgerSite, line, scopedKey, sumOf } from "./fixtures/ledger";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const idOf = async (res: Response): Promise<string> => {
  expect(res.status).toBe(201);
  return (await json(res)).id;
};
const patch = (id: string, data: Record<string, unknown>) => api("PATCH", `/api/stock/${id}`, { key: K, body: { data } });

describe("the guard on single writes", () => {
  it("a line that would take the balance below min is refused, the balance unchanged", async () => {
    const { a } = await ledgerSite();
    await line(a, 1);
    const res = await line(a, -2);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 1)`, hint: `Only 1 left for ${a}.`,
    });
    expect(await sumOf(a)).toBe(1);
    expect((await line(a, -1)).status).toBe(201);
    expect((await json(await line(a, -1))).error.hint).toBe(`Nothing is left for ${a}.`);
  });

  it("above max is refused", async () => {
    const { a } = await ledgerSite({ max: 30 });
    expect((await line(a, 30)).status).toBe(201);
    const res = await line(a, 1);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" above 30 (it is 30)`,
      hint: `There is no room above 30 for ${a}.`,
    });
    expect(await sumOf(a)).toBe(30);
  });

  it("a ledger without by is one group", async () => {
    await ledgerSite({ by: false });
    expect((await line(null, 2)).status).toBe(201);
    const res = await line(null, -3);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: "This would take the balance of qty below 0 (it is 2)", hint: "Only 2 left.",
    });
    expect(await sumOf(null)).toBe(2);
  });

  it("draft and published lines both hold room; publishing never fails for room", async () => {
    const { a } = await ledgerSite();
    expect((await line(a, 2, { status: "published" })).status).toBe(201);
    const take = await idOf(await line(a, -2));
    const pub = await api("POST", `/api/stock/${take}/publish`, { key: K });
    expect(pub.status).toBe(200);
    expect(await sumOf(a)).toBe(0);
    expect((await line(a, -1)).status).toBe(409);
  });

  it("editing qty checks the new end; editing another field of a line never checks", async () => {
    const { a } = await ledgerSite();
    await line(a, 5);
    const take = await idOf(await line(a, -5));
    const res = await patch(take, { qty: -6 });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 0)`, hint: `Nothing is left for ${a}.`,
    });
    expect(await sumOf(a)).toBe(0);
    expect((await patch(take, { note: "x" })).status).toBe(200);
    // Giving room back is always fine.
    expect((await patch(take, { qty: -4 })).status).toBe(200);
    expect(await sumOf(a)).toBe(1);
  });

  it("lowering a positive line that lines still use says so", async () => {
    const { a } = await ledgerSite();
    const open = await idOf(await line(a, 10));
    await line(a, -3);
    const res = await patch(open, { qty: 2 });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 7)`, hint: "Lines still use it.",
    });
    expect(await sumOf(a)).toBe(7);
  });

  it("moving a line to another item checks both items", async () => {
    const { a, b } = await ledgerSite();
    await line(a, 5);
    const take = await idOf(await line(a, -5));
    await line(b, 1);
    const res = await patch(take, { item: b }); // a back to 5, b to -4
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toBe(`This would take the balance of qty for item "${b}" below 0 (it is 1)`);
    expect([await sumOf(a), await sumOf(b)]).toEqual([0, 1]);
    // The other way round: the old group is checked too (moving the +5 opening line away leaves a at -5).
    await line(b, 9); // b at 10
    const open = (await env.DB.prepare("SELECT id FROM entries WHERE json_extract(data, '$.qty') = 5").first<{ id: string }>())!.id;
    const away = await patch(open, { item: b });
    expect(away.status).toBe(409);
    expect((await json(away)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 0)`, hint: "Lines still use it.",
    });
    expect([await sumOf(a), await sumOf(b)]).toEqual([0, 10]);
  });

  it("a qty without an item is validation_failed on data.item; clearing the item of such a line too", async () => {
    const { a } = await ledgerSite();
    const res = await line(null, 3);
    expect(res.status).toBe(422);
    expect((await json(res)).error.issues).toEqual([
      expect.objectContaining({ path: "data.item", message: "required on a line of this ledger (it has qty)", expected: "the item this line belongs to" }),
    ]);
    const noQty = await api("POST", "/api/stock", { key: K, body: { data: { item: a, note: "no qty" } } });
    expect(noQty.status).toBe(201);
    const withQty = await idOf(await line(a, 3));
    const cleared = await patch(withQty, { item: null });
    expect(cleared.status).toBe(422);
    expect((await json(cleared)).error.issues).toEqual([expect.objectContaining({ path: "data.item" })]);
    expect(await sumOf(a)).toBe(3);
  });

  it("restoring a revision that takes more than is left is refused", async () => {
    const { a } = await ledgerSite();
    await line(a, 5);
    const take = await idOf(await line(a, -1));
    expect((await patch(take, { qty: -5 })).status).toBe(200);
    expect((await patch(take, { qty: -1 })).status).toBe(200); // its revision keeps -5
    await line(a, -3); // sum 1
    const rev = (await env.DB
      .prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND json_extract(data, '$.qty') = -5").bind(take)
      .first<{ id: string }>())!.id;
    const res = await api("POST", `/api/stock/${take}/revisions/${rev}/restore`, { key: K });
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toBe(`This would take the balance of qty for item "${a}" below 0 (it is 1)`);
    expect(await sumOf(a)).toBe(1);
  });

  it("restoring a revision of a line without an item is validation_failed on data.item", async () => {
    const { a } = await ledgerSite();
    const l = await idOf(await line(a, 2));
    expect((await patch(l, { note: "x" })).status).toBe(200);
    // A revision from before the ledger had its balance: a qty and no item.
    const rev = (await env.DB
      .prepare("UPDATE entry_revisions SET data = json_remove(data, '$.item') WHERE entry_id = ? RETURNING id").bind(l)
      .first<{ id: string }>())!.id;
    const res = await api("POST", `/api/stock/${l}/revisions/${rev}/restore`, { key: K });
    expect(res.status).toBe(422);
    expect((await json(res)).error.issues).toEqual([expect.objectContaining({ path: "data.item" })]);
    expect(await sumOf(a)).toBe(2);
  });

  it("a submitter on a private ledger learns nothing beyond no room", async () => {
    const { a } = await ledgerSite();
    await line(a, 3);
    const form = await scopedKey("submitter", "form", ["stock"]);
    const res = await line(a, -5, { key: form });
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text).error).toEqual({ code: "conflict", message: "No room left for this line", hint: "Nothing was saved." });
    expect(text).not.toContain(a);
    expect(text).not.toMatch(/\b3\b/);
    expect((await env.DB.prepare("SELECT SUM(count) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(1); // counted, as today
    expect(await sumOf(a)).toBe(3);
    expect((await line(a, -3, { key: form })).status).toBe(201);
  });

  it("a submitter on a public ledger reads the balance, so it is told the group", async () => {
    const { a } = await ledgerSite({ public: true });
    await line(a, 3);
    const form = await scopedKey("submitter", "form", ["stock"]);
    const res = await line(a, -5, { key: form });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 3)`, hint: `Only 3 left for ${a}.`,
    });
  });
});
