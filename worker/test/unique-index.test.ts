import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection, getCollection, updateCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { emptyTrash, trashCollection } from "../src/core/trash";
import { syncUniqueIndexes, uniqueGuard, uniqueLookupSql } from "../src/core/unique";
import { syncUniqueIndexesVia, uniqueIndexDdl, uniqueIndexName } from "../src/core/unique-index";

const admin = () => createCtx(env, "https://cms.test", "admin");
const indexes = async () => (await env.DB
  .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries\\_unique\\_%' ESCAPE '\\' ORDER BY name")
  .all<{ name: string }>()).results.map((r) => r.name);
const plan = async (sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail).join("\n");
const sku = { name: "sku", type: "text", unique: true } as const;

describe("uniqueIndexName", () => {
  it("index names are lowercase and unambiguous", () => {
    expect(uniqueIndexName("sku")).toBe("entries_unique_sku");
    expect(uniqueIndexName("a_b")).toBe("entries_unique_a__b");
    expect(uniqueIndexName("aB")).toBe("entries_unique_a_b");
    expect(uniqueIndexName("SKU")).toBe("entries_unique__s_k_u");
    const names = ["sku", "SKU", "a_b", "aB", "a__b"].map(uniqueIndexName);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(5);
  });
});

describe("uniqueIndexDdl", () => {
  const fields = (...f: object[]) => JSON.stringify(f);
  it("creates what is missing and drops what no collection needs", () => {
    expect(uniqueIndexDdl([
      { k: "f", v: fields({ name: "sku", type: "text", unique: true }, { name: "title", type: "text" }) },
      { k: "i", v: "entries_unique_old" },
    ])).toEqual([
      "CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))",
      "DROP INDEX IF EXISTS entries_unique_old",
    ]);
  });
  it("does nothing for an index that is needed and exists", () => {
    expect(uniqueIndexDdl([
      { k: "f", v: fields({ name: "sku", type: "text", unique: true }) },
      { k: "f", v: fields({ name: "sku", type: "number", unique: true }) },
      { k: "i", v: "entries_unique_sku" },
    ])).toEqual([]);
  });
  it("sorts creates by name, then drops by name; unique: false needs nothing", () => {
    expect(uniqueIndexDdl([
      { k: "f", v: fields({ name: "b", type: "text", unique: true }, { name: "a", type: "text", unique: true }, { name: "c", type: "text", unique: false }) },
      { k: "i", v: "entries_unique_z" }, { k: "i", v: "entries_unique_y" },
    ]).map((s) => `${s.split(" ")[0]} ${s.match(/entries_unique_\w+/)![0]}`)).toEqual([
      "CREATE entries_unique_a", "CREATE entries_unique_b", "DROP entries_unique_y", "DROP entries_unique_z",
    ]);
  });
  it("syncUniqueIndexesVia calls apply only when there is DDL", async () => {
    const applied: string[][] = [];
    const apply = async (d: string[]) => { applied.push(d); };
    expect(await syncUniqueIndexesVia(async () => [{ k: "f", v: "[]" }], apply)).toEqual([]);
    expect(applied).toEqual([]);
    expect(await syncUniqueIndexesVia(async () => [{ k: "i", v: "entries_unique_x" }], apply)).toEqual(["DROP INDEX IF EXISTS entries_unique_x"]);
    expect(applied).toEqual([["DROP INDEX IF EXISTS entries_unique_x"]]);
  });
});

describe("the indexes in D1", () => {
  it("the unique check uses the index", async () => {
    await createCollection(admin(), { name: "products", fields: [sku, { name: "code", type: "text", unique: true }] });
    const c = await getCollection(admin(), "products");
    expect(await plan(uniqueLookupSql("sku"), c.id, "", "A-1")).toMatch(/USING INDEX entries_unique_sku/);
    const g = uniqueGuard(c, { sku: "A-1", code: "X" }, "e_x")!;
    const p = await plan(`SELECT 1 WHERE ${g.sql}`, ...g.binds);
    expect(p).toMatch(/entries_unique_sku \(collection_id=\? AND <expr>=\?\)/);
    expect(p).toMatch(/entries_unique_code \(collection_id=\? AND <expr>=\?\)/);
  });
  it("field names that differ only in case get different indexes", async () => {
    await createCollection(admin(), { name: "a", fields: [{ name: "SKU", type: "text", unique: true }] });
    await createCollection(admin(), { name: "b", fields: [sku] });
    expect(await indexes()).toEqual(["entries_unique__s_k_u", "entries_unique_sku"]);
    const c = await getCollection(admin(), "a");
    expect(await plan(uniqueLookupSql("SKU"), c.id, "", "A-1")).toMatch(/USING INDEX entries_unique__s_k_u/);
  });
  it("an index stays while any collection, live or trashed, needs it", async () => {
    await createCollection(admin(), { name: "a", fields: [sku] });
    await createCollection(admin(), { name: "b", fields: [sku] });
    expect(await indexes()).toEqual(["entries_unique_sku"]);
    await updateCollection(admin(), "a", { fields: [{ name: "sku", type: "text" }] });
    expect(await indexes()).toEqual(["entries_unique_sku"]);
    await trashCollection(admin(), "b");
    expect(await indexes()).toEqual(["entries_unique_sku"]);
    await emptyTrash(admin(), "dev-site");
    expect(await indexes()).toEqual([]);
  });
  it("updateCollection adds the index of a field that became unique", async () => {
    await createCollection(admin(), { name: "a", fields: [{ name: "sku", type: "text" }] });
    expect(await indexes()).toEqual([]);
    await updateCollection(admin(), "a", { fields: [sku] });
    expect(await indexes()).toEqual(["entries_unique_sku"]);
  });
  it("syncUniqueIndexes is idempotent and returns the DDL it ran", async () => {
    await createCollection(admin(), { name: "a", fields: [sku] });
    expect(await syncUniqueIndexes(env.DB)).toEqual([]);
    await env.DB.exec("DROP INDEX entries_unique_sku");
    expect(await syncUniqueIndexes(env.DB)).toHaveLength(1);
    expect(await indexes()).toEqual(["entries_unique_sku"]);
  });
});
