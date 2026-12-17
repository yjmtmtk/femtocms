import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection, getCollection, updateCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { emptyTrash, trashCollection } from "../src/core/trash";
import { syncUniqueIndexes, uniqueGuard, uniqueLookupSql } from "../src/core/unique";
import { fieldIndexName, indexDdl, INDEX_STATE_SQL, OPTIMIZE_SQL, syncIndexesVia, uniqueIndexName } from "../src/core/indexes";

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

describe("indexDdl", () => {
  const fields = (...f: object[]) => JSON.stringify(f);
  it("creates what is missing and drops what no collection needs", () => {
    expect(indexDdl([
      { k: "f", v: fields({ name: "sku", type: "text", unique: true }, { name: "title", type: "text" }) },
      { k: "i", v: "entries_unique_old" },
    ])).toEqual([
      "CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))",
      "DROP INDEX IF EXISTS entries_unique_old",
    ]);
  });
  it("does nothing for an index that is needed and exists", () => {
    expect(indexDdl([
      { k: "f", v: fields({ name: "sku", type: "text", unique: true }) },
      { k: "f", v: fields({ name: "sku", type: "number", unique: true }) },
      { k: "i", v: "entries_unique_sku" },
    ])).toEqual([]);
  });
  it("sorts creates by name, then drops by name; unique: false needs nothing", () => {
    expect(indexDdl([
      { k: "f", v: fields({ name: "b", type: "text", unique: true }, { name: "a", type: "text", unique: true }, { name: "c", type: "text", unique: false }) },
      { k: "i", v: "entries_unique_z" }, { k: "i", v: "entries_unique_y" },
    ]).map((s) => `${s.split(" ")[0]} ${s.match(/entries_unique_\w+/)![0]}`)).toEqual([
      "CREATE entries_unique_a", "CREATE entries_unique_b", "DROP entries_unique_y", "DROP entries_unique_z",
    ]);
  });
  it("syncIndexesVia calls apply only when there is DDL", async () => {
    const applied: string[][] = [];
    const apply = async (d: string[]) => { applied.push(d); };
    expect(await syncIndexesVia(async () => [{ k: "f", v: "[]" }], apply)).toEqual([]);
    expect(applied).toEqual([]);
    expect(await syncIndexesVia(async () => [{ k: "i", v: "entries_unique_x" }], apply)).toEqual(["DROP INDEX IF EXISTS entries_unique_x"]);
    expect(applied).toEqual([["DROP INDEX IF EXISTS entries_unique_x"]]);
  });
});

describe("fieldIndexName", () => {
  it("names the field and every order key, with the direction", () => {
    expect(fieldIndexName("category", [{ name: "publishedAt", desc: true }, { name: "createdAt", desc: true }]))
      .toBe("entries_index_category_1published_at_1created_at");
    expect(fieldIndexName("a_b", [{ name: "code", desc: false }])).toBe("entries_index_a__b_0code");
  });
  it("different fields and keys never collide, even lowercased", () => {
    const names = [
      fieldIndexName("a", [{ name: "x", desc: true }]), fieldIndexName("a", [{ name: "x", desc: false }]),
      fieldIndexName("a_x", []), fieldIndexName("aX", []), fieldIndexName("a_1x", []),
    ];
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(5);
  });
});

describe("INDEX_STATE_SQL and OPTIMIZE_SQL", () => {
  it("lists unique and field indexes", () => {
    expect(INDEX_STATE_SQL).toContain("entries_unique_");
    expect(INDEX_STATE_SQL).toContain("entries_index_");
    expect(OPTIMIZE_SQL).toBe("PRAGMA optimize");
  });
});

describe("indexDdl, field indexes", () => {
  const fields = (...f: object[]) => JSON.stringify(f);
  const category = { name: "category", type: "select", options: ["a", "b"] };
  const REC = { name: "recommended", type: "boolean" };
  const NAME = "entries_index_category_1published_at_1created_at";
  const where = "WHERE json_extract(data, '$.category') IS NOT NULL";
  it("index: true is the public default order", () => {
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: true }) }])).toEqual([
      `CREATE INDEX IF NOT EXISTS ${NAME} ON entries(collection_id, json_extract(data, '$.category'), published_at DESC, created_at DESC, id ASC) ${where}`,
    ]);
  });
  it("index: { sort } follows the sort keys", () => {
    expect(indexDdl([{ k: "f", v: fields(REC, { ...category, index: { sort: "-recommended,-publishedAt" } }) }])).toEqual([
      "CREATE INDEX IF NOT EXISTS entries_index_category_1recommended_1published_at ON entries(collection_id, json_extract(data, '$.category'), " +
        "json_extract(data, '$.recommended') IS NULL, json_extract(data, '$.recommended') DESC, published_at DESC, id ASC) " + where,
    ]);
  });
  it("a field index replaces the unique index of the same field, and drops an existing one", () => {
    const sku = { name: "sku", type: "text", unique: true, index: true };
    const ddl = indexDdl([{ k: "f", v: fields(sku) }, { k: "i", v: "entries_unique_sku" }]);
    expect(ddl).toHaveLength(2);
    expect(ddl[0]).toMatch(/^CREATE INDEX IF NOT EXISTS entries_index_sku_1published_at_1created_at ON entries\(/);
    expect(ddl[1]).toBe("DROP INDEX IF EXISTS entries_unique_sku");
    expect(indexDdl([{ k: "f", v: fields(sku) }]).join("\n")).not.toContain("entries_unique_sku");
  });
  it("a field index in one collection replaces the unique index of the same name in another", () => {
    const ddl = indexDdl([
      { k: "f", v: fields({ name: "sku", type: "text", unique: true }) },
      { k: "f", v: fields({ name: "sku", type: "text", index: true }) },
    ]);
    expect(ddl).toHaveLength(1);
    expect(ddl[0]).toContain("entries_index_sku_1published_at_1created_at");
  });
  it("different shapes of the same field name in two collections are both wanted; the same shape is deduped", () => {
    const ddl = indexDdl([
      { k: "f", v: fields({ ...category, index: true }) },
      { k: "f", v: fields({ ...category, index: true }) },
      { k: "f", v: fields({ name: "code", type: "text" }, { ...category, index: { sort: "code" } }) },
    ]);
    expect(ddl.map((s) => s.match(/entries_index_\w+/)![0])).toEqual(["entries_index_category_0code", NAME]);
  });
  it("index: false and no index want nothing; an index with no definition is dropped", () => {
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: false }, { name: "t", type: "text" }) }])).toEqual([]);
    expect(indexDdl([{ k: "f", v: "[]" }, { k: "i", v: "entries_index_old" }])).toEqual(["DROP INDEX IF EXISTS entries_index_old"]);
  });
  it("does nothing for an index that is wanted and exists", () => {
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: true }) }, { k: "i", v: NAME }])).toEqual([]);
  });
  it("skips, never throws on, a stored index that cannot be shaped", () => {
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: { sort: "gone" } }) }])).toEqual([]);
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: { sort: "" } }) }])).toEqual([]);
    expect(indexDdl([{ k: "f", v: fields({ ...category, index: { sort: "gone" } }) }, { k: "i", v: "entries_index_x" }]))
      .toEqual(["DROP INDEX IF EXISTS entries_index_x"]);
  });
  it("sorts creates by name, then drops by name", () => {
    const ddl = indexDdl([
      { k: "f", v: fields({ name: "b", type: "text", index: true }, { name: "a", type: "text", unique: true }) },
      { k: "i", v: "entries_index_z" }, { k: "i", v: "entries_unique_y" },
    ]);
    expect(ddl.map((s) => `${s.split(" ")[0]} ${s.match(/entries_\w+/)![0]}`)).toEqual([
      "CREATE entries_index_b_1published_at_1created_at", "CREATE entries_unique_a", "DROP entries_index_z", "DROP entries_unique_y",
    ]);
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
    await emptyTrash(admin());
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
