import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { batchUniqueSql } from "../src/core/batch";
import { createCollection, getCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { readCollectionEntries } from "../src/core/present";
import { buildListQuery, listWhere, type ListParams } from "../src/core/query";
import { statsSql } from "../src/core/stats";
import { indexFailureWarnings, syncIndexes } from "../src/core/sync-indexes";
import { emptyTrash, trashCollection } from "../src/core/trash";
import type { Collection, FieldDef } from "../src/core/types";
import { uniqueGuard, uniqueLookupSql } from "../src/core/unique";
import { balanceIndexName, fieldIndexName, indexDdl, INDEX_STATE_SQL, syncIndexesVia, uniqueIndexName } from "../src/core/indexes";

const admin = () => createCtx(env, "https://cms.test", "admin");
/** The unique and field indexes that exist, read the way the sync reads them. */
const indexes = async () => (await env.DB.prepare(INDEX_STATE_SQL).all<{ k: string; v: string }>()).results
  .filter((r) => r.k === "i").map((r) => r.v).sort();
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

describe("INDEX_STATE_SQL", () => {
  it("lists unique and field indexes", () => {
    expect(INDEX_STATE_SQL).toContain("entries_unique_");
    expect(INDEX_STATE_SQL).toContain("entries_index_");
    expect(INDEX_STATE_SQL).toContain("entries_balance_");
  });
});

describe("balance indexes", () => {
  const ledger = (balance: object) => JSON.stringify([
    { name: "item", type: "reference", collection: "items" }, { name: "qty", type: "number", integer: true, balance },
  ]);
  it("balanceIndexName names the field and its group field, unambiguously", () => {
    expect(balanceIndexName("qty", "item")).toBe("entries_balance_qty_0item");
    expect(balanceIndexName("qty", null)).toBe("entries_balance_qty");
    expect(balanceIndexName("Qty", "item")).not.toBe(balanceIndexName("qty", "item"));
    const names = [balanceIndexName("a", "b"), balanceIndexName("a_0b", null), balanceIndexName("a", "B"), balanceIndexName("a_b", null)];
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(4);
  });
  it("indexDdl builds the covering index of a balance, and drops it when the balance goes", () => {
    expect(indexDdl([{ k: "f", v: ledger({ by: "item", min: 0 }) }])).toEqual([
      "CREATE INDEX IF NOT EXISTS entries_balance_qty_0item ON entries(collection_id, json_extract(data, '$.item'), deleted_at, json_extract(data, '$.qty')) WHERE json_extract(data, '$.qty') IS NOT NULL",
    ]);
    expect(indexDdl([{ k: "f", v: ledger({ max: 5 }) }])).toEqual([
      "CREATE INDEX IF NOT EXISTS entries_balance_qty ON entries(collection_id, deleted_at, json_extract(data, '$.qty')) WHERE json_extract(data, '$.qty') IS NOT NULL",
    ]);
    expect(indexDdl([{ k: "f", v: "[]" }, { k: "i", v: "entries_balance_qty_0item" }])).toEqual(["DROP INDEX IF EXISTS entries_balance_qty_0item"]);
  });
  it("the same balance in two collections is one index; one that exists is kept", () => {
    expect(indexDdl([{ k: "f", v: ledger({ by: "item", min: 0 }) }, { k: "f", v: ledger({ by: "item", max: 9 }) }])).toHaveLength(1);
    expect(indexDdl([{ k: "f", v: ledger({ by: "item", min: 0 }) }, { k: "i", v: "entries_balance_qty_0item" }])).toEqual([]);
  });
  it("a balance whose group field is not a field name never reaches DDL", () => {
    expect(indexDdl([{ k: "f", v: ledger({ by: "x') --", min: 0 }) }])).toEqual([]);
  });
});

describe("indexDdl, field indexes", () => {
  const fields = (...f: object[]) => JSON.stringify(f);
  const category = { name: "category", type: "select", options: ["a", "b"] };
  const REC = { name: "recommended", type: "boolean" };
  const NAME = "entries_index_category_1published_at_1created_at";
  const where = "WHERE json_extract(data, '$.category') IS NOT NULL";
  it("an index a multiple field carried before 0.24.0 is dropped: no list filters such a field with =", () => {
    const tags = { name: "tags", type: "reference", collection: "tag", multiple: true, index: true };
    const old = "entries_index_tags_1published_at_1created_at";
    expect(indexDdl([{ k: "f", v: fields(tags) }, { k: "i", v: old }])).toEqual([`DROP INDEX IF EXISTS ${old}`]);
  });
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
  it("skips a stored field whose name is not a field name: it never reaches DDL", () => {
    const bad = "x')) OR 1 --";
    expect(indexDdl([{ k: "f", v: fields({ name: bad, type: "text", unique: true }, { name: bad, type: "text", index: true }) }])).toEqual([]);
    // Nor through a sort key that names it.
    expect(indexDdl([{ k: "f", v: fields({ name: bad, type: "text" }, { ...category, index: { sort: bad } }) }])).toEqual([]);
    expect(indexDdl([{ k: "f", v: fields({ type: "text", unique: true }) }])).toEqual([]);
  });
  it("skips only a FemtoError from the order: any other error propagates", () => {
    expect(() => indexDdl([{ k: "f", v: fields({ ...category, index: { sort: 5 } }) }])).toThrow(TypeError);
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
  it("a balance gets its index on create and loses it when the balance goes", async () => {
    await createCollection(admin(), { name: "items", fields: [{ name: "title", type: "text" }] });
    const item = { name: "item", type: "reference", collection: "items" } as const;
    await createCollection(admin(), { name: "stock", fields: [item, { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } }] });
    expect(await indexes()).toEqual(["entries_balance_qty_0item"]);
    await updateCollection(admin(), "stock", { fields: [item, { name: "qty", type: "number", integer: true }] });
    expect(await indexes()).toEqual([]);
  });
  it("updateCollection adds the index of a field that became unique", async () => {
    await createCollection(admin(), { name: "a", fields: [{ name: "sku", type: "text" }] });
    expect(await indexes()).toEqual([]);
    await updateCollection(admin(), "a", { fields: [sku] });
    expect(await indexes()).toEqual(["entries_unique_sku"]);
  });
  it("an index D1 refuses to build does not fail the sync: it is reported, and the other DDL still runs", async () => {
    await createCollection(admin(), { name: "a", fields: [sku, { name: "group", type: "text" }] });
    await env.DB.exec("CREATE INDEX entries_unique_stale ON entries(collection_id)");
    await env.DB.exec("DROP INDEX entries_unique_sku");
    // A D1 that refuses every CREATE INDEX, as on the daily write limit.
    const refusing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop).bind(target);
        return (sql: string) => sql.startsWith("CREATE")
          ? { run: () => Promise.reject(new Error("D1_ERROR: Exceeded maximum DB size or daily write limit")) }
          : target.prepare(sql);
      },
    }) as D1Database;
    const result = await syncIndexes(refusing);
    expect(result.failed).toEqual([{ index: "entries_unique_sku", message: "D1_ERROR: Exceeded maximum DB size or daily write limit" }]);
    expect(await indexes()).toEqual([]); // the stale one was dropped all the same
    expect(indexFailureWarnings(result.failed)[0]).toMatch(/^Could not build the index entries_unique_sku \(D1_ERROR: .*\)\. The definition is saved and lists still work, without this index\./);
    expect(indexFailureWarnings([])).toEqual([]);
  });
  it("a balance index that could not be built warns of the cost, not of slower lists", () => {
    const [w] = indexFailureWarnings([{ index: "entries_balance_qty_0item", message: "D1_ERROR: daily write limit" }]);
    expect(w).toMatch(/^Could not build the index entries_balance_qty_0item \(D1_ERROR: daily write limit\)\. The definition is saved\. /);
    expect(w).toContain("every balance check of a write, and every balance read, reads every row of the collection");
    expect(w).not.toContain("lists still work");
  });
  it("syncIndexes is idempotent and returns the DDL it ran", async () => {
    await createCollection(admin(), { name: "a", fields: [sku] });
    expect(await syncIndexes(env.DB)).toEqual({ ddl: [], rowsWritten: 0, failed: [] });
    await env.DB.exec("DROP INDEX entries_unique_sku");
    expect((await syncIndexes(env.DB)).ddl).toHaveLength(1);
    expect(await indexes()).toEqual(["entries_unique_sku"]);
  });
});

describe("field indexes in D1", () => {
  const NOW = "2026-12-16T00:00:00.000Z";
  const GROUP_INDEX = "entries_index_group_1published_at_1created_at";
  const CATEGORY_INDEX = "entries_index_category_1recommended_1published_at";
  const PRODUCTS: FieldDef[] = [
    { name: "title", type: "text" },
    { name: "code", type: "text" },
    { name: "sku", type: "text", unique: true },
    { name: "group", type: "text", index: true },
    { name: "category", type: "select", options: ["c1", "c2", "c3", "c4", "c5"], index: { sort: "-recommended,-publishedAt" } },
    { name: "recommended", type: "boolean" },
  ];
  const BY_GROUP: ListParams = { filter: { group: "g7" } };
  const BY_CATEGORY: ListParams = { filter: { category: "c1", group: { ne: "g7" } }, sort: "-recommended,-publishedAt", limit: 8 };

  /** Published entries by raw INSERT (fast), a minute apart, newest first. `tag`: one letter that keeps ids apart. */
  async function insertEntries(collectionId: string, tag: string, data: object[]): Promise<void> {
    const start = Date.parse("2026-06-01T00:00:00.000Z");
    const rows = data.map((d, i) => {
      const id = `e_${tag}${String(i).padStart(11, "0")}`;
      const at = new Date(start - i * 60_000).toISOString();
      return env.DB.prepare(
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at) VALUES (?, ?, ?, 'published', ?, ?, ?, ?)",
      ).bind(id, collectionId, id, JSON.stringify(d), at, at, at);
    });
    for (let i = 0; i < rows.length; i += 100) await env.DB.batch(rows.slice(i, i + 100));
  }

  /** Groups of 3 to 5 entries; categories 52/27/15/4/2 %; recommended 12 % true, 58 % false, 30 % missing. */
  function productData(i: number, groups: string[]): object {
    const r = (i * 37) % 100;
    const category = r < 52 ? "c1" : r < 79 ? "c2" : r < 94 ? "c3" : r < 98 ? "c4" : "c5";
    const s = (i * 53) % 100;
    const recommended = s < 12 ? true : s < 70 ? false : undefined;
    return { title: `Product ${i}`, code: `K-${i}`, sku: `S-${i}`, group: groups[i], category, ...(recommended !== undefined && { recommended }) };
  }

  /** 300 products and 20 news. The indexes exist from createCollection on, so the inserts fill them. */
  async function fixture(): Promise<Collection> {
    await createCollection(admin(), { name: "products", fields: PRODUCTS });
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    const groups: string[] = [];
    for (let g = 0; groups.length < 300; g++) for (let k = 0; k < 3 + (g % 3); k++) groups.push(`g${g}`);
    const products = await getCollection(admin(), "products");
    await insertEntries(products.id, "p", Array.from({ length: 300 }, (_, i) => productData(i, groups)));
    await insertEntries((await getCollection(admin(), "news")).id, "n", Array.from({ length: 20 }, (_, i) => ({ title: `News ${i}` })));
    return products;
  }

  /** The plan of the public list (or `role`'s), and the rows that running it reads. */
  const listPlan = async (c: Collection, params: ListParams, role: "public" | "admin" = "public") => {
    const q = buildListQuery(c, params, { role, userId: null }, NOW, 100);
    const { meta } = await env.DB.prepare(q.sql).bind(...q.binds).all();
    return { plan: await plan(q.sql, ...q.binds), read: meta.rows_read };
  };

  // D1 keeps no statistics and femtocms never makes any: the plans here are the plans of every site.
  beforeAll(async () => {
    expect((await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").all()).results).toEqual([]);
  });

  it("a stats read filtered on an indexed field walks its field index", async () => {
    const c = await fixture();
    const w = listWhere(c, { filter: { group: "g7" } }, { role: "public", userId: null }, NOW);
    const sql = statsSql(["price"], w.whereSql);
    expect(await plan(sql, ...w.binds)).toContain(`USING INDEX ${GROUP_INDEX}`);
    expect((await env.DB.prepare(sql).bind(...w.binds).all()).meta.rows_read).toBeLessThan(50); // the list's bound; 320 rows unpinned
  });

  it("an equality filter in the default order walks its field index", async () => {
    const c = await fixture();
    expect(await indexes()).toEqual([CATEGORY_INDEX, GROUP_INDEX, "entries_unique_sku"]);
    for (const params of [BY_GROUP, { filter: { group: { eq: "g7" } } }, { filter: { group: "g7", title: "x" } }]) {
      const { plan: p, read } = await listPlan(c, params);
      expect(p, JSON.stringify(params)).toContain(`USING INDEX ${GROUP_INDEX}`);
      expect(p).not.toContain("TEMP B-TREE");
      expect(read).toBeLessThan(50);
    }
  });

  it("an index with sort serves that order", async () => {
    const c = await fixture();
    const { plan: p, read } = await listPlan(c, BY_CATEGORY);
    expect(p).toContain(`USING INDEX ${CATEGORY_INDEX}`);
    expect(p).not.toContain("TEMP B-TREE");
    expect(read).toBeLessThan(50);
  });

  it("a value most entries hold, in an order its index does not serve, keeps reading about a page", async () => {
    const c = await fixture();
    for (const params of [{ filter: { category: "c1" } }, { filter: { category: "c1" }, sort: "-publishedAt" }]) {
      const { plan: p, read } = await listPlan(c, params);
      expect(p, JSON.stringify(params)).not.toContain(CATEGORY_INDEX);
      expect(read, JSON.stringify(params)).toBeLessThan(50);
    }
  });

  it("a unique field without an index of its own uses its unique index, for the public and for staff", async () => {
    const c = await fixture();
    for (const [params, role] of [[{ filter: { sku: "S-12" } }, "public"], [{ filter: { sku: "S-12" }, status: "all" }, "admin"]] as const) {
      const { plan: p, read } = await listPlan(c, params, role);
      expect(p, role).toContain("USING INDEX entries_unique_sku");
      expect(read, role).toBeLessThan(50);
    }
  });

  it("the unique check uses the field index that replaced the unique index", async () => {
    const c0 = await fixture();
    const fields = PRODUCTS.map((f) => (f.name === "sku" ? { ...f, index: true } : f.name === "code" ? { ...f, unique: true } : f));
    await updateCollection(admin(), "products", { fields });
    const SKU_INDEX = "entries_index_sku_1published_at_1created_at";
    expect(await indexes()).toEqual([CATEGORY_INDEX, GROUP_INDEX, SKU_INDEX, "entries_unique_code"]);
    const c = await getCollection(admin(), "products");
    expect(c.id).toBe(c0.id);
    expect(await plan(uniqueLookupSql("sku"), c.id, "", "S-12")).toContain(`INDEX ${SKU_INDEX} (collection_id=? AND <expr>=?)`);
    const b = await plan(batchUniqueSql("sku"), c.id, JSON.stringify(["S-1", "S-2"]));
    expect(b).toContain(`INDEX ${SKU_INDEX} (collection_id=? AND <expr>=?)`);
    expect(b).not.toMatch(/SCAN e\b/);
    const g = uniqueGuard(c, { sku: "S-1", code: "K-1" }, "e_x")!;
    const p = await plan(`SELECT 1 WHERE ${g.sql}`, ...g.binds);
    expect(p).toContain(`INDEX ${SKU_INDEX} (collection_id=? AND <expr>=?)`);
    expect(p).toContain("INDEX entries_unique_code (collection_id=? AND <expr>=?)");
  });

  it("a list gives the same pages with its index and without it", async () => {
    await fixture();
    // Ties on the time columns (an hour apart instead of a minute), so `id` decides between them.
    await env.DB.exec("UPDATE entries SET published_at = substr(published_at, 1, 13) || ':00:00.000Z', created_at = substr(created_at, 1, 13) || ':00:00.000Z'");
    const pub = (): Ctx => ({ ...createCtx(env, "https://cms.test", "public"), now: () => new Date(NOW) });
    const pages = async (params: ListParams) => {
      const out = [];
      for (const offset of [0, params.limit ?? 10]) {
        const r = await readCollectionEntries(pub(), "products", { ...params, offset }) as { items: { id: string }[]; hasMore: boolean };
        out.push({ ids: r.items.map((e) => e.id), hasMore: r.hasMore });
      }
      return out;
    };
    const lists = [BY_GROUP, { ...BY_GROUP, limit: 2 }, BY_CATEGORY];
    const c = await getCollection(admin(), "products");
    const withIndex = [];
    for (const params of lists) withIndex.push(await pages(params));
    expect((await listPlan(c, BY_GROUP)).plan).toContain(GROUP_INDEX);
    expect((await listPlan(c, BY_CATEGORY)).plan).toContain(CATEGORY_INDEX);

    await env.DB.exec(`DROP INDEX ${GROUP_INDEX}`);
    await env.DB.exec(`DROP INDEX ${CATEGORY_INDEX}`);
    const without = [];
    for (const params of lists) without.push(await pages(params));
    expect((await listPlan(c, BY_GROUP)).plan).not.toContain("entries_index_");
    expect((await listPlan(c, BY_CATEGORY)).plan).not.toContain("entries_index_");

    expect(without).toEqual(withIndex);
    expect(withIndex[0]![0]!.ids).toHaveLength(4);
    expect(withIndex[1]!.map((p) => p.ids.length)).toEqual([2, 2]);
    expect(withIndex[2]!.map((p) => p.ids.length)).toEqual([8, 8]);
    expect(withIndex[2]!.map((p) => p.hasMore)).toEqual([true, true]);
  });

  it("an index comes and goes with the definitions that want it", async () => {
    const def = (index?: boolean) => ({ fields: [{ name: "title", type: "text" }, { name: "group", type: "text", ...(index !== undefined && { index }) }] });
    await createCollection(admin(), { name: "a", ...def(true) });
    expect(await indexes()).toEqual([GROUP_INDEX]);
    await updateCollection(admin(), "a", def());
    expect(await indexes()).toEqual([]);
    await updateCollection(admin(), "a", def(true));
    expect(await indexes()).toEqual([GROUP_INDEX]);
    await createCollection(admin(), { name: "b", ...def(true) });
    await updateCollection(admin(), "a", def(false));
    expect(await indexes()).toEqual([GROUP_INDEX]);
    await trashCollection(admin(), "b");
    expect(await indexes()).toEqual([GROUP_INDEX]);
    await emptyTrash(admin());
    expect(await indexes()).toEqual([]);
    await updateCollection(admin(), "a", def(true));
    await trashCollection(admin(), "a");
    await emptyTrash(admin());
    expect(await indexes()).toEqual([]);
  });

  it("says how many rows indexing wrote when it wrote 1,000 or more", async () => {
    const run = async (name: string, entries: number) => {
      await createCollection(admin(), { name, fields: [{ name: "title", type: "text" }, { name: "code", type: "text" }] });
      const c = await getCollection(admin(), name);
      await insertEntries(c.id, name[0]!, Array.from({ length: entries }, (_, i) => ({ code: `K-${i}` })));
      return (await updateCollection(admin(), name, { fields: [{ name: "title", type: "text" }, { name: "code", type: "text", index: true }] })).warnings ?? [];
    };
    const big = await run("big", 1000);
    expect(big.filter((w) => w.startsWith("Indexing wrote 1,0"))).toHaveLength(1);
    expect(big.find((w) => w.startsWith("Indexing"))).toMatch(
      /^Indexing wrote 1,\d{3} rows to D1 \(Workers Free allows 100,000 row writes a day\)\. Each later write of an entry that has an indexed field writes one more row per index\.$/,
    );
    expect((await run("small", 10)).filter((w) => w.startsWith("Indexing"))).toEqual([]);
  });
});
