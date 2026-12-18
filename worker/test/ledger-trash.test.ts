import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { trashEntry } from "../src/core/trash";
import { holdEntryUpdate } from "./fixtures/held-db";
import { api, K, ledgerSite, line, sumOf } from "./fixtures/ledger";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const id = async (res: Response): Promise<string> => (await json(res)).id;
const trash = (entry: string) => api("DELETE", `/api/stock/${entry}`, { key: K });
const restore = (entry: string) => api("POST", `/api/trash/${entry}/restore`, { key: K });

describe("trash and restore keep every balance in range", () => {
  it("trashing the opening line while lines use it is refused", async () => {
    const { a } = await ledgerSite();
    const open = await id(await line(a, 10, { status: "published" }));
    await line(a, -3);
    const res = await trash(open);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 7)`, hint: "Lines still use it.",
    });
    expect(await sumOf(a)).toBe(7);
    expect((await json(await api("GET", `/api/stock/${open}`, { key: K }))).id).toBe(open);
  });

  it("trashing a taking line gives the room back (a cancel)", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const take = await id(await line(a, -3));
    expect(await sumOf(a)).toBe(7);
    expect((await trash(take)).status).toBe(204);
    expect(await sumOf(a)).toBe(10);
  });

  it("trashing a line nobody leans on is fine, and so is one without an amount", async () => {
    const { a } = await ledgerSite();
    const open = await id(await line(a, 4));
    expect((await trash(open)).status).toBe(204);
    expect(await sumOf(a)).toBe(0);
    const note = await id(await api("POST", "/api/stock", { key: K, body: { data: { note: "no amount" } } }));
    expect((await trash(note)).status).toBe(204);
  });

  it("restoring a taking line from the trash is checked", async () => {
    const { a } = await ledgerSite();
    await line(a, 5);
    const taking = await id(await line(a, -5));
    expect((await trash(taking)).status).toBe(204);
    const other = await id(await line(a, -3));
    expect(await sumOf(a)).toBe(2);

    const res = await restore(taking);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 2)`, hint: `Only 2 left for ${a}.`,
    });
    expect(await sumOf(a)).toBe(2);
    expect((await json(await api("GET", "/api/trash", { key: K }))).items.map((i: { id: string }) => i.id)).toContain(taking);

    expect((await trash(other)).status).toBe(204);
    expect((await restore(taking)).status).toBe(200);
    expect(await sumOf(a)).toBe(0);
  });

  it("restoring a line above the maximum is refused", async () => {
    const { a } = await ledgerSite({ max: 10 });
    const big = await id(await line(a, 8));
    expect((await trash(big)).status).toBe(204);
    await line(a, 6);
    const res = await restore(big);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: `This would take the balance of qty for item "${a}" above 10 (it is 6)`, hint: `There is no room above 10 for ${a}.`,
    });
    expect(await sumOf(a)).toBe(6);
  });

  it("a ledger without by is checked over the whole collection", async () => {
    await ledgerSite({ by: false });
    const open = await id(await line(null, 5));
    await line(null, -2);
    const res = await trash(open);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toEqual({
      code: "conflict", message: "This would take the balance of qty below 0 (it is 3)", hint: "Lines still use it.",
    });
    expect(await sumOf(null)).toBe(3);
  });

  it("restoring a revision onto a trashed line stays not_found", async () => {
    const { a } = await ledgerSite();
    const l = await id(await line(a, 5));
    expect((await api("PATCH", `/api/stock/${l}`, { key: K, body: { data: { qty: 6 } } })).status).toBe(200);
    const { items } = await json(await api("GET", `/api/stock/${l}/revisions`, { key: K }));
    expect(items.length).toBeGreaterThan(0);
    expect((await trash(l)).status).toBe(204);
    const res = await api("POST", `/api/stock/${l}/revisions/${items[0].id}/restore`, { key: K });
    expect(res.status).toBe(404);
    expect((await json(res)).error.code).toBe("not_found");
    expect(await sumOf(a)).toBe(0);
  });

  it("trashing and restoring the whole collection checks nothing", async () => {
    const { a, b } = await ledgerSite();
    await line(a, 10);
    await line(a, -3);
    await line(b, 2);
    const before = await json(await api("GET", "/api/stock?balance=1", { key: K }));
    expect(before.items).toEqual([{ item: a, qty: 7 }, { item: b, qty: 2 }]);
    const c = (await json(await api("GET", "/api/collections/stock", { key: K }))).id;
    expect((await api("DELETE", "/api/collections/stock", { key: K })).status).toBe(204);
    expect((await api("POST", `/api/trash/${c}/restore`, { key: K })).status).toBe(200);
    expect(await json(await api("GET", "/api/stock?balance=1", { key: K }))).toEqual(before);
  });
});

describe("a write between the read and the trash", () => {
  it("a line moved to another group meanwhile is not trashed unchecked", async () => {
    const { a, b } = await ledgerSite();
    const l = await id(await line(a, 5));
    // trashEntry has read the line (item a); its batch is held until the line moves to b and b leans on it.
    const h = holdEntryUpdate(createCtx(env, "https://cms.test", "admin"));
    const trashing = trashEntry(h.ctx, "stock", l).then(() => null, (e: unknown) => e);
    await h.reached;
    expect((await api("PATCH", `/api/stock/${l}`, { key: K, body: { data: { item: b } } })).status).toBe(200);
    expect((await line(b, -5)).status).toBe(201);
    h.release();
    expect(await trashing).toMatchObject({ code: "conflict", hint: "The entry changed while saving; read it again and retry." });
    expect(await sumOf(b)).toBe(0);
    expect((await json(await api("GET", `/api/stock/${l}`, { key: K }))).id).toBe(l);
  });
});
