import { describe, expect, it } from "vitest";
import { api, K, ledgerSite, line, sumOf } from "./fixtures/ledger";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const batch = (items: unknown[], key = K) => api("POST", "/api/stock/batch", { key, body: { items } });
const take = (item: string, qty: number, slug: string) => ({ slug, create: true, data: { item, qty } });

describe("the guard on batches", () => {
  it("two lines for one group in one batch are judged together", async () => {
    const { a } = await ledgerSite();
    await line(a, 1);
    const res = await batch([take(a, -1, "t1"), take(a, -1, "t2")]);
    expect(res.status).toBe(409);
    const { error } = await json(res);
    expect(error.code).toBe("conflict");
    expect(error.message).toBe(`This would take the balance of qty for item "${a}" below 0 (it is 1)`);
    expect(error.hint).toBe(`Only 1 left for ${a}.`);
    expect(error.items).toEqual([expect.objectContaining({ index: 0, code: "conflict", message: error.message, hint: error.hint })]);
    expect(await sumOf(a)).toBe(1);
  });

  it("a batch is judged by its end state", async () => {
    const { a } = await ledgerSite();
    expect((await batch([take(a, -1, "t1"), take(a, 10, "in1")])).status).toBe(200);
    expect(await sumOf(a)).toBe(9);
  });

  it("the refused group's first touching item is named, other groups untouched", async () => {
    const { a, b } = await ledgerSite();
    await line(a, 1);
    const res = await batch([take(b, 5, "in-b"), take(a, -2, "out-a"), take(a, -1, "out-a2")]);
    expect(res.status).toBe(409);
    const { error } = await json(res);
    expect(error.message).toBe(`This would take the balance of qty for item "${a}" below 0 (it is 1)`);
    expect(error.items).toEqual([expect.objectContaining({ index: 1, code: "conflict" })]);
    expect(await sumOf(a)).toBe(1);
    expect(await sumOf(b)).toBe(0);
  });

  it("moving a line to another group in a batch checks both groups", async () => {
    const { a, b } = await ledgerSite();
    expect((await batch([take(a, 3, "in-a"), take(b, -2, "out-b")])).status).toBe(409);
    expect((await batch([take(a, 3, "in-a")])).status).toBe(200);
    // Moving the opening line of a to b leaves a at 0 and b at 3: fine; then a line of -1 on a is refused.
    const moved = await batch([{ slug: "in-a", data: { item: b, qty: 3 } }, take(b, -2, "out-b")]);
    expect(moved.status).toBe(200);
    expect(await sumOf(a)).toBe(0);
    expect(await sumOf(b)).toBe(1);
    const back = await batch([{ slug: "in-a", data: { item: a, qty: 3 } }]);
    expect(back.status).toBe(409);
    expect((await json(back)).error.message).toBe(`This would take the balance of qty for item "${b}" below 0 (it is 1)`);
    expect(await sumOf(b)).toBe(1);
  });

  it("an item that leaves its line as it was checks nothing", async () => {
    const { a } = await ledgerSite();
    expect((await batch([take(a, 2, "in-a")])).status).toBe(200);
    const res = await batch([{ slug: "in-a", data: { item: a, qty: 2, note: "same line" } }]);
    expect(res.status).toBe(200);
    expect((await json(res)).items[0].result).toBe("updated");
    expect(await sumOf(a)).toBe(2);
  });
});

describe("concurrency", () => {
  it("20 concurrent lines against a balance of 10 leave it at 0", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const codes = (await Promise.all(Array.from({ length: 20 }, () => line(a, -1)))).map((r) => r.status);
    expect(codes.filter((s) => s === 201)).toHaveLength(10);
    expect(codes.filter((s) => s === 409)).toHaveLength(10);
    expect(await sumOf(a)).toBe(0);
  });

  it("concurrent batches never take a group below 0", async () => {
    const { a } = await ledgerSite();
    await line(a, 10);
    const codes = (await Promise.all([0, 1, 2, 3, 4].map((n) => batch([0, 1, 2].map((i) => take(a, -1, `b${n}-${i}`))))))
      .map((r) => r.status);
    expect(codes.filter((s) => s === 200)).toHaveLength(3);
    expect(codes.filter((s) => s === 409)).toHaveLength(2);
    expect(await sumOf(a)).toBe(1);
  });
});
