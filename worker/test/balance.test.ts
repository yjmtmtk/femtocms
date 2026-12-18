import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  balanceAssertion, BALANCE_MARKER, groupSumsStatement, isBalanceFailure, type Ledger, ledgerOf, ledgerPageSql, lineOf,
  touchedGroups, wholeLedgerAssertion,
} from "../src/core/balance";

const NOW = "2026-12-19T00:00:00.000Z";
const CID = "c_stock0000001";
const OTHER = "c_other0000001";
const L: Ledger = { field: "qty", by: "item", min: 0, max: 30 };

describe("lines", () => {
  it("ledgerOf and lineOf", () => {
    expect(ledgerOf([
      { name: "item", type: "reference", collection: "items" },
      { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } },
    ])).toEqual({ field: "qty", by: "item", min: 0, max: null });
    expect(ledgerOf([{ name: "qty", type: "number", integer: true, balance: { max: 5 } }])).toEqual({ field: "qty", by: null, min: null, max: 5 });
    expect(ledgerOf([{ name: "qty", type: "number" }])).toBeNull();
    expect(lineOf(L, { item: "e_a", qty: -2 })).toEqual({ group: "e_a", amount: -2 });
    expect(lineOf(L, { item: "e_a" })).toBeNull();
    expect(lineOf(L, null)).toBeNull();
    expect(lineOf({ ...L, by: null }, { qty: 3 })).toEqual({ group: null, amount: 3 });
  });

  it("touchedGroups: a move to another item touches both, an unchanged line none", () => {
    expect(touchedGroups([{ before: { group: "e_a", amount: -1 }, after: { group: "e_b", amount: -1 } }])).toEqual(["e_a", "e_b"]);
    expect(touchedGroups([{ before: { group: "e_a", amount: -1 }, after: { group: "e_a", amount: -1 } }])).toEqual([]);
    expect(touchedGroups([
      { before: null, after: { group: "e_b", amount: 1 } }, { before: { group: "e_a", amount: 2 }, after: null },
    ])).toEqual(["e_b", "e_a"]);
    expect(touchedGroups([
      { index: 0, before: null, after: { group: "e_a", amount: 1 } }, { index: 1, before: { group: "e_a", amount: 1 }, after: { group: "e_a", amount: 4 } },
      { index: 2, before: null, after: null },
    ])).toEqual(["e_a"]);
  });
});

describe("sums and assertions in D1", () => {
  beforeEach(async () => {
    const coll = (id: string, name: string) =>
      env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES (?, ?, 'list', '[]', ?, ?)").bind(id, name, NOW, NOW);
    const entry = (id: string, cid: string, status: string, data: object, deleted: string | null) =>
      env.DB.prepare(
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, cid, id, status, JSON.stringify(data), NOW, NOW, deleted);
    await env.DB.batch([
      coll(CID, "stock"), coll(OTHER, "other"),
      entry("e_000000000001", CID, "published", { item: "e_a", qty: 10 }, null),
      entry("e_000000000002", CID, "draft", { item: "e_a", qty: -3 }, null),
      entry("e_000000000003", CID, "published", { item: "e_a", qty: -5 }, NOW),
      entry("e_000000000004", CID, "published", { item: "e_a", note: "no qty" }, null),
      entry("e_000000000005", OTHER, "published", { item: "e_a", qty: 100 }, null),
    ]);
  });

  it("groupSumsStatement sums live lines of one collection; a group without lines is 0", async () => {
    const { results } = await groupSumsStatement(env.DB, CID, L, ["e_a", "e_none"]).all();
    expect(results).toEqual([{ g: "e_a", s: 7 }, { g: "e_none", s: 0 }]);
    expect((await groupSumsStatement(env.DB, CID, { ...L, by: null }, [null]).all()).results).toEqual([{ g: null, s: 7 }]);
    expect((await groupSumsStatement(env.DB, "c_empty0000001", { ...L, by: null }, [null]).all()).results).toEqual([{ g: null, s: 0 }]);
  });

  it("ledgerPageSql lists each group with lines, ordered by group, one row more than the limit", async () => {
    await env.DB.prepare(
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) VALUES ('e_000000000006', ?, 'x6', 'draft', ?, ?, ?)",
    ).bind(CID, JSON.stringify({ item: "e_0", qty: 2 }), NOW, NOW).run();
    const page = async (limit: number, offset: number, l = L) => (await env.DB.prepare(ledgerPageSql(l, limit, offset)).bind(CID).all()).results;
    expect(await page(10, 0)).toEqual([{ g: "e_0", s: 2 }, { g: "e_a", s: 7 }]);
    expect(await page(0, 0)).toEqual([{ g: "e_0", s: 2 }]);
    expect(await page(1, 1)).toEqual([{ g: "e_a", s: 7 }]);
    expect(await page(10, 0, { ...L, by: null })).toEqual([{ g: null, s: 9 }]);
    expect(ledgerPageSql(L, 10, 20)).toMatch(/ LIMIT 11 OFFSET 20$/);
  });

  it("balanceAssertion passes in range and fails with the marker out of range", async () => {
    await expect(balanceAssertion(env.DB, CID, L, ["e_a"]).run()).resolves.toBeTruthy();
    await expect(balanceAssertion(env.DB, CID, { ...L, min: 100 }, []).run()).resolves.toBeTruthy();
    await expect(balanceAssertion(env.DB, CID, { ...L, min: 8 }, ["e_a"]).run()).rejects.toSatisfy(isBalanceFailure);
    await expect(balanceAssertion(env.DB, CID, { ...L, max: 6 }, ["e_a"]).run()).rejects.toSatisfy(isBalanceFailure);
    await expect(balanceAssertion(env.DB, CID, { ...L, min: 7, max: 7 }, ["e_a"]).run()).resolves.toBeTruthy();
    await expect(balanceAssertion(env.DB, CID, { ...L, min: null, max: 7 }, ["e_a"]).run()).resolves.toBeTruthy();
    await expect(balanceAssertion(env.DB, CID, { ...L, min: 1 }, ["e_none"]).run()).rejects.toSatisfy(isBalanceFailure);
    await expect(balanceAssertion(env.DB, CID, { ...L, by: null, min: 8 }, [null]).run()).rejects.toSatisfy(isBalanceFailure);
    await expect(wholeLedgerAssertion(env.DB, CID, { ...L, max: 6 }).run()).rejects.toSatisfy(isBalanceFailure);
    await expect(wholeLedgerAssertion(env.DB, CID, L).run()).resolves.toBeTruthy();
    await expect(wholeLedgerAssertion(env.DB, CID, { ...L, by: null, max: 6 }).run()).rejects.toSatisfy(isBalanceFailure);
  });

  it("a failed assertion rolls back its batch, with an error no other guard gives", async () => {
    const write = env.DB.prepare("UPDATE entries SET data = json_set(data, '$.qty', -20) WHERE id = 'e_000000000002'");
    const err = await env.DB.batch([write, balanceAssertion(env.DB, CID, L, ["e_a"])]).catch((e: unknown) => e);
    expect(isBalanceFailure(err)).toBe(true);
    const text = `${(err as Error).message} ${String((err as Error).cause ?? "")}`;
    expect(text).toContain(BALANCE_MARKER);
    expect(text).not.toMatch(/malformed JSON|UNIQUE constraint failed/i);
    expect((await groupSumsStatement(env.DB, CID, L, ["e_a"]).all()).results).toEqual([{ g: "e_a", s: 7 }]);
    expect(isBalanceFailure(new Error("malformed JSON"))).toBe(false);
    expect(isBalanceFailure(new Error("D1_ERROR", { cause: new Error(`bad JSON path: '$${BALANCE_MARKER}'`) }))).toBe(true);
    expect(isBalanceFailure("nope")).toBe(false);
  });
});
