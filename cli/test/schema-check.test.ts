import { describe, expect, it } from "vitest";
import {
  assertSchemaCurrent, newerError, readSchemaState, schemaState, syncIndexesRemote,
} from "../src/deploy/schema-check";
import { INDEX_STATE_SQL } from "../../worker/src/core/indexes";
import type { RunResult, Runner } from "../src/deploy/tools";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

/** What `cf d1 raw` prints (cf 1.0.0): a JSON array with one result per statement. */
const answer = (rows: string[][], columns = ["name"]) =>
  JSON.stringify([{ success: true, results: { columns, rows }, meta: { served_by: "miniflare.db", changes: 0 } }], null, 2);

/** A fake cf: `tables` answers the sqlite_master query, `version` the settings query. `wrap` puts text around cf's JSON. */
function fakeCf(o: { tables?: string[]; version?: string | null; wrap?: (json: string) => string; code?: number; raw?: string }) {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    if (o.raw !== undefined) return { code: o.code ?? 0, stdout: o.raw, stderr: "" };
    const sql = args[args.indexOf("--sql") + 1]!;
    const wrap = o.wrap ?? ((s: string) => s);
    if (sql.includes("sqlite_master")) return ok(wrap(answer((o.tables ?? []).map((t) => [t]))));
    if (sql.includes("schema_version")) return ok(wrap(answer(o.version == null ? [] : [[o.version]], ["value"])));
    throw new Error(`unexpected sql: ${sql}`);
  };
  return { run, calls };
}

const NEW_TABLES = ["collections", "entries", "settings", "users", "keys", "d1_migrations"];

describe("schemaState", () => {
  it("no entries -> new; '20' -> current; '3' to '19' -> upgradable; a higher integer -> newer; '1', '2', no schema_version or another value -> mismatch", () => {
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["d1_migrations"], version: null })).toBe("new");
    expect(schemaState({ tables: NEW_TABLES, version: "20" })).toBe("current");
    expect(schemaState({ tables: NEW_TABLES, version: "19" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "18" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "17" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "16" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "15" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "14" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "13" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "12" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "11" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "10" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "9" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "8" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "7" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "6" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "5" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "4" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "3" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "1" })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "2" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys"], version: null })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "21" })).toBe("newer");
    expect(schemaState({ tables: NEW_TABLES, version: "x" })).toBe("mismatch");
  });
});

describe("readSchemaState", () => {
  it("reads the table names, then schema_version, with read-only cf d1 raw queries", async () => {
    const cf = fakeCf({ tables: NEW_TABLES, version: "20" });
    expect(await readSchemaState(cf.run, "db-1")).toBe("current");
    expect(cf.calls).toHaveLength(2);
    expect(cf.calls[0]!.slice(0, 3)).toEqual(["d1", "raw", "db-1"]);
    expect(cf.calls[0]![3]).toBe("--sql");
    for (const c of cf.calls) expect(c[4]).toMatch(/^SELECT /);
    expect(cf.calls[1]![4]).toContain("schema_version");
  });

  it("a database with no tables is new, and settings is not queried", async () => {
    const cf = fakeCf({ tables: [] });
    expect(await readSchemaState(cf.run, "db-1")).toBe("new");
    expect(cf.calls).toHaveLength(1);
  });

  it("a 0.3.x database (entries, a settings table with no schema_version row) is a mismatch", async () => {
    const cf = fakeCf({ tables: ["entries", "collections", "api_keys", "media", "settings"], version: null });
    expect(await readSchemaState(cf.run, "db-1")).toBe("mismatch");
    expect(cf.calls).toHaveLength(2);
  });

  it("entries without a settings table is a mismatch without querying settings", async () => {
    const cf = fakeCf({ tables: ["entries", "collections"] });
    expect(await readSchemaState(cf.run, "db-1")).toBe("mismatch");
    expect(cf.calls).toHaveLength(1);
  });

  it("entries and settings but no schema_version row, or a garbage value, is a mismatch; a newer integer throws the update message", async () => {
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: null }).run, "d")).toBe("mismatch");
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "3" }).run, "d")).toBe("upgradable");
    await expect(readSchemaState(fakeCf({ tables: NEW_TABLES, version: "21" }).run, "d")).rejects.toThrow(
      "This database was made by a newer femtocms (database version 21; this one knows 20). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    );
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "x" }).run, "d")).toBe("mismatch");
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "2" }).run, "d")).toBe("mismatch");
  });

  it("finds the JSON when cf prints warnings before and after it", async () => {
    const wrap = (json: string) => `[warn] a newer cf is available\n⚠ Using the local simulation\n${json}\n[info] done in 0.4s\nwarning: {not json}\n`;
    const cf = fakeCf({ tables: NEW_TABLES, version: "20", wrap });
    expect(await readSchemaState(cf.run, "db-1")).toBe("current");
    expect(await readSchemaState(fakeCf({ tables: ["entries"], wrap }).run, "db-1")).toBe("mismatch");
  });

  it("reads compact one-line JSON and rows given as objects", async () => {
    const compact = JSON.stringify([{ success: true, results: { columns: ["name"], rows: [["entries"], ["settings"]] } }]);
    const objects = JSON.stringify([{ success: true, results: [{ value: "20" }] }]);
    const cf: Runner = async (args) => ok(args.join(" ").includes("sqlite_master") ? compact : objects);
    expect(await readSchemaState(cf, "db-1")).toBe("current");
  });

  it("throws with cf's output when it cannot parse, and never reports new", async () => {
    const failed = [
      JSON.stringify([{ success: false, results: { columns: ["name"], rows: [] } }]),
      JSON.stringify([{ success: false, results: [] }]),
      JSON.stringify({ success: false, result: [{ success: true, results: [] }] }),
    ];
    for (const raw of ["", "Something went wrong\nbut exit code was 0", "[warn] only a banner", '[{"success":true}]', "{}", ...failed]) {
      const cf = fakeCf({ raw });
      const err = await readSchemaState(cf.run, "db-1").then(() => undefined, (e: Error) => e);
      expect(err, JSON.stringify(raw)).toBeInstanceOf(Error);
      expect(err!.message).toContain("schema");
      if (raw) expect(err!.message).toContain(raw.split("\n")[0]!);
    }
  });

  it("a pretty-printed failed envelope is never read through its inner successful statement", async () => {
    const raw = JSON.stringify({ success: false, result: [{ success: true, results: [] }] }, null, 2);
    expect(raw.split("\n").some((l) => l.trimStart().startsWith("{"))).toBe(true);
    const err = await readSchemaState(fakeCf({ raw }).run, "db-1").then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("schema");
  });

  it("throws with cf's output when cf fails", async () => {
    const cf = fakeCf({ raw: "boom: no network", code: 1 });
    await expect(readSchemaState(cf.run, "db-1")).rejects.toThrow(/boom: no network/);
  });

  it("throws when the settings answer cannot be parsed, even though the tables were read", async () => {
    const run: Runner = async (args) =>
      ok(args.join(" ").includes("sqlite_master") ? answer([["entries"], ["settings"]]) : "garbled");
    await expect(readSchemaState(run, "db-1")).rejects.toThrow(/garbled/);
  });
});

describe("syncIndexesRemote", () => {
  const SKU = '[{"name":"sku","type":"text","unique":true}]';
  const CREATE_SKU = "CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))";

  /** A fake cf: the state query is answered with `rows` (as cf prints them), any other statement is recorded. */
  function fakeState(rows: string[][], writeCode = 0) {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      const sql = args[args.indexOf("--sql") + 1]!;
      return sql === INDEX_STATE_SQL ? ok(answer(rows, ["k", "v"])) : { code: writeCode, stdout: "", stderr: writeCode ? "D1 said no" : "" };
    };
    return { run, calls };
  }

  it("reads the state, then applies the missing CREATEs in one statement joined by semicolons and a newline", async () => {
    const cf = fakeState([["f", SKU], ["f", '[{"name":"slug2","type":"text","unique":true}]'], ["i", "entries_unique_old"]]);
    const ddl = await syncIndexesRemote(cf.run, "db-1");
    expect(ddl).toEqual([
      CREATE_SKU,
      "CREATE INDEX IF NOT EXISTS entries_unique_slug2 ON entries(collection_id, json_extract(data, '$.slug2'))",
      "DROP INDEX IF EXISTS entries_unique_old",
    ]);
    expect(cf.calls).toEqual([
      ["d1", "raw", "db-1", "--sql", INDEX_STATE_SQL],
      ["d1", "raw", "db-1", "--sql", ddl.join(";\n")],
    ]);
  });

  it("applies the field index of an `index` field in the same write, and sends no statistics statement", async () => {
    const category = '[{"name":"category","type":"text","index":true}]';
    const cf = fakeState([["f", category], ["f", SKU]]);
    const ddl = await syncIndexesRemote(cf.run, "db-1");
    expect(ddl).toHaveLength(2);
    expect(ddl[0]).toMatch(/^CREATE INDEX IF NOT EXISTS entries_index_category_1published_at_1created_at ON entries\(collection_id, json_extract\(data, '\$\.category'\), .*\) WHERE json_extract\(data, '\$\.category'\) IS NOT NULL$/);
    expect(ddl[1]).toBe(CREATE_SKU);
    expect(cf.calls).toEqual([
      ["d1", "raw", "db-1", "--sql", INDEX_STATE_SQL],
      ["d1", "raw", "db-1", "--sql", ddl.join(";\n")],
    ]);
    expect(cf.calls.flat().some((a) => /PRAGMA|ANALYZE/i.test(a))).toBe(false);
  });

  it("makes no write when the indexes already match", async () => {
    const cf = fakeState([["f", SKU], ["i", "entries_unique_sku"]]);
    expect(await syncIndexesRemote(cf.run, "db-1")).toEqual([]);
    expect(cf.calls).toHaveLength(1);
  });

  it("reads rows given as objects too", async () => {
    const run: Runner = async (args) =>
      args[4] === INDEX_STATE_SQL ? ok(JSON.stringify([{ success: true, results: [{ k: "f", v: SKU }] }])) : ok();
    expect(await syncIndexesRemote(run, "db-1")).toEqual([CREATE_SKU]);
  });

  it("throws with cf's output when the write fails, and never reads an unreadable answer as 'nothing to do'", async () => {
    await expect(syncIndexesRemote(fakeState([["f", SKU]], 1).run, "db-1")).rejects.toThrow(/index the fields.*D1 said no/s);
    const garbled: Runner = async () => ok("garbled");
    await expect(syncIndexesRemote(garbled, "db-1")).rejects.toThrow(/Could not read the indexes.*garbled/s);
  });
});

const LOCAL_MESSAGE =
  "The local database was made by an older femtocms (its database is not version 20), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See \"Database version\" in docs/reference.md.";
const PRODUCTION_MESSAGE =
  "The production database of \"cafe\" was made by an older femtocms (its database is not version 20), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms --profile cafe destroy --confirm cafe, then femtocms deploy --name cafe), then import the export with this version. See \"Database version\" in docs/reference.md.";

describe("assertSchemaCurrent", () => {
  it("a mismatch throws the short message: export, rebuild, import, nothing changed", () => {
    expect(() => assertSchemaCurrent("mismatch", "local")).toThrow(new Error(LOCAL_MESSAGE));
    expect(() => assertSchemaCurrent("mismatch", "production", "cafe")).toThrow(new Error(PRODUCTION_MESSAGE));
    expect(() => assertSchemaCurrent("current", "local")).not.toThrow();
    expect(() => assertSchemaCurrent("upgradable", "local")).not.toThrow(); // 0.6/0.7: the next migration brings it up to date
    expect(() => assertSchemaCurrent("upgradable", "production", "cafe")).not.toThrow();
    expect(() => assertSchemaCurrent("new", "production", "x")).not.toThrow();
  });

  it("a database from a newer femtocms says to update, with no rebuild steps", () => {
    for (const where of ["local", "production"] as const) {
      let message = "";
      try {
        assertSchemaCurrent("newer", where, "cafe");
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("made by a newer femtocms");
      expect(message).toContain("Update femtocms (for example npx femtocms@latest). Nothing was changed.");
      expect(message).not.toMatch(/destroy|rebuild|--reset|import/i);
    }
    expect(newerError("21").message).toContain("database version 21; this one knows 20");
  });
});
