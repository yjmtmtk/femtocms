import { describe, expect, it } from "vitest";
import {
  INDEX_WRITES_SQL, INDEX_WRITE_WARNING, assertSchemaCurrent, newerError, readSchemaState, schema8IndexWrites, schemaState, syncUniqueIndexesRemote, warnIndexWrites,
} from "../src/deploy/schema-check";
import { UNIQUE_INDEX_STATE_SQL } from "../../worker/src/core/unique-index";
import type { RunResult, Runner } from "../src/deploy/tools";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

/** What `cf d1 raw` prints (cf 1.0.0): a JSON array with one result per statement. */
const answer = (rows: string[][], columns = ["name"]) =>
  JSON.stringify([{ success: true, results: { columns, rows }, meta: { served_by: "miniflare.db", changes: 0 } }], null, 2);

/** A fake cf: `tables` answers the sqlite_master query, `version` the settings query, `writes` INDEX_WRITES_SQL. `wrap` puts text around cf's JSON. */
function fakeCf(o: { tables?: string[]; version?: string | null; writes?: number; wrap?: (json: string) => string; code?: number; raw?: string }) {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    if (o.raw !== undefined) return { code: o.code ?? 0, stdout: o.raw, stderr: "" };
    const sql = args[args.indexOf("--sql") + 1]!;
    const wrap = o.wrap ?? ((s: string) => s);
    if (sql.includes("sqlite_master")) return ok(wrap(answer((o.tables ?? []).map((t) => [t]))));
    if (sql.includes("schema_version")) return ok(wrap(answer(o.version == null ? [] : [[o.version]], ["value"])));
    // entries.unpublish_at exists from schema 4 (0002_v4.sql) on: D1 refuses a query that names it on a schema 3 database
    if (o.version === "3" && sql.includes("unpublish_at")) return { code: 1, stdout: "", stderr: "no such column: unpublish_at: SQLITE_ERROR" };
    if (sql.startsWith("SELECT (SELECT COUNT(*) * 3") && o.writes !== undefined) return ok(wrap(JSON.stringify([{ success: true, results: { columns: ["n"], rows: [[o.writes]] } }])));
    throw new Error(`unexpected sql: ${sql}`);
  };
  return { run, calls };
}

const NEW_TABLES = ["collections", "entries", "settings", "users", "keys", "d1_migrations"];

describe("schemaState", () => {
  it("no entries -> new; '9' -> current; '3' to '8' -> upgradable; a higher integer -> newer; '1', '2', no schema_version or another value -> mismatch", () => {
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["d1_migrations"], version: null })).toBe("new");
    expect(schemaState({ tables: NEW_TABLES, version: "9" })).toBe("current");
    expect(schemaState({ tables: NEW_TABLES, version: "8" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "7" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "6" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "5" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "4" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "3" })).toBe("upgradable");
    expect(schemaState({ tables: NEW_TABLES, version: "1" })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "2" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys"], version: null })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "10" })).toBe("newer");
    expect(schemaState({ tables: NEW_TABLES, version: "x" })).toBe("mismatch");
  });
});

describe("readSchemaState", () => {
  it("reads the table names, then schema_version, with read-only cf d1 raw queries", async () => {
    const cf = fakeCf({ tables: NEW_TABLES, version: "9" });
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
    await expect(readSchemaState(fakeCf({ tables: NEW_TABLES, version: "10" }).run, "d")).rejects.toThrow(
      "This database was made by a newer femtocms (schema version 10; this one knows 9). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    );
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "x" }).run, "d")).toBe("mismatch");
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "2" }).run, "d")).toBe("mismatch");
  });

  it("finds the JSON when cf prints warnings before and after it", async () => {
    const wrap = (json: string) => `[warn] a newer cf is available\n⚠ Using the local simulation\n${json}\n[info] done in 0.4s\nwarning: {not json}\n`;
    const cf = fakeCf({ tables: NEW_TABLES, version: "9", wrap });
    expect(await readSchemaState(cf.run, "db-1")).toBe("current");
    expect(await readSchemaState(fakeCf({ tables: ["entries"], wrap }).run, "db-1")).toBe("mismatch");
  });

  it("reads compact one-line JSON and rows given as objects", async () => {
    const compact = JSON.stringify([{ success: true, results: { columns: ["name"], rows: [["entries"], ["settings"]] } }]);
    const objects = JSON.stringify([{ success: true, results: [{ value: "9" }] }]);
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

describe("syncUniqueIndexesRemote", () => {
  const SKU = '[{"name":"sku","type":"text","unique":true}]';
  const CREATE_SKU = "CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))";

  /** A fake cf: the state query is answered with `rows` (as cf prints them), any other statement is recorded. */
  function fakeState(rows: string[][], writeCode = 0) {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      const sql = args[args.indexOf("--sql") + 1]!;
      return sql === UNIQUE_INDEX_STATE_SQL ? ok(answer(rows, ["k", "v"])) : { code: writeCode, stdout: "", stderr: writeCode ? "D1 said no" : "" };
    };
    return { run, calls };
  }

  it("reads the state, then applies the missing CREATEs in one statement joined by semicolons and a newline", async () => {
    const cf = fakeState([["f", SKU], ["f", '[{"name":"slug2","type":"text","unique":true}]'], ["i", "entries_unique_old"]]);
    const ddl = await syncUniqueIndexesRemote(cf.run, "db-1");
    expect(ddl).toEqual([
      CREATE_SKU,
      "CREATE INDEX IF NOT EXISTS entries_unique_slug2 ON entries(collection_id, json_extract(data, '$.slug2'))",
      "DROP INDEX IF EXISTS entries_unique_old",
    ]);
    expect(cf.calls).toEqual([
      ["d1", "raw", "db-1", "--sql", UNIQUE_INDEX_STATE_SQL],
      ["d1", "raw", "db-1", "--sql", ddl.join(";\n")],
    ]);
  });

  it("makes no write when the indexes already match", async () => {
    const cf = fakeState([["f", SKU], ["i", "entries_unique_sku"]]);
    expect(await syncUniqueIndexesRemote(cf.run, "db-1")).toEqual([]);
    expect(cf.calls).toHaveLength(1);
  });

  it("reads rows given as objects too", async () => {
    const run: Runner = async (args) =>
      args[4] === UNIQUE_INDEX_STATE_SQL ? ok(JSON.stringify([{ success: true, results: [{ k: "f", v: SKU }] }])) : ok();
    expect(await syncUniqueIndexesRemote(run, "db-1")).toEqual([CREATE_SKU]);
  });

  it("throws with cf's output when the write fails, and never reads an unreadable answer as 'nothing to do'", async () => {
    await expect(syncUniqueIndexesRemote(fakeState([["f", SKU]], 1).run, "db-1")).rejects.toThrow(/index the unique fields.*D1 said no/s);
    const garbled: Runner = async () => ok("garbled");
    await expect(syncUniqueIndexesRemote(garbled, "db-1")).rejects.toThrow(/unique indexes.*garbled/s);
  });
});

const LOCAL_MESSAGE =
  "The local database was made by an older femtocms (its schema is not version 9), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See \"Schema version\" in docs/reference.md.";
const PRODUCTION_MESSAGE =
  "The production database of \"cafe\" was made by an older femtocms (its schema is not version 9), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms --profile cafe destroy, then femtocms deploy --name cafe), then import the export with this version. See \"Schema version\" in docs/reference.md.";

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
    expect(newerError("10").message).toContain("schema version 10; this one knows 9");
  });
});

describe("schema 8 index writes", () => {
  const warning = (n: string) =>
    `Schema 8 adds indexes: applying it writes about ${n} rows once (Workers Free allows 100,000 row writes a day). If D1 refuses it today, run this command again after 00:00 UTC.`;
  const WARNING = warning("60,000");
  const TOO_BIG =
    "Schema 8 adds indexes: applying it writes about 100,001 rows once, more than the 100,000 row writes a day Workers Free allows, so on Workers Free it may not fit in one day at all. Workers Paid has no daily limit (rows beyond the included amount are billed).";

  it("estimates the rows a schema 7 or older database writes; nothing for a new or a current database", async () => {
    const seven = fakeCf({ tables: NEW_TABLES, version: "7", writes: 60000 });
    expect(await schema8IndexWrites(seven.run, "db-1")).toBe(60000);
    expect(seven.calls.map((c) => c[4])).toContain(INDEX_WRITES_SQL);
    expect(await schema8IndexWrites(fakeCf({ tables: NEW_TABLES, version: "3", writes: 5 }).run, "db-1")).toBe(5);
    for (const db of [{ tables: [] }, { tables: NEW_TABLES, version: "8" }, { tables: NEW_TABLES, version: "9" }]) {
      const cf = fakeCf(db);
      expect(await schema8IndexWrites(cf.run, "db-1")).toBeNull();
      expect(cf.calls.map((c) => c[4])).not.toContain(INDEX_WRITES_SQL);
    }
  });

  it("the estimate counts three rows per entry, one per entry with unpublish_at or deleted_at, and one or two per media", () => {
    expect(INDEX_WRITES_SQL).toBe(
      "SELECT (SELECT COUNT(*) * 3 + COUNT(unpublish_at) + COUNT(deleted_at) FROM entries) + (SELECT COUNT(*) + COUNT(deleted_at) FROM media) AS n",
    );
    expect(INDEX_WRITE_WARNING).toBe(50_000);
  });

  it("warns above 50,000 rows only; above 100,000 it says Workers Free may not fit it in one day", async () => {
    for (const [writes, lines] of [[100001, [TOO_BIG]], [100000, [warning("100,000")]], [60000, [WARNING]], [50000, []], [1000, []]] as const) {
      const log: string[] = [];
      await warnIndexWrites(fakeCf({ tables: NEW_TABLES, version: "7", writes }).run, "db-1", (m) => log.push(m));
      expect(log).toEqual(lines);
    }
    const log: string[] = [];
    await warnIndexWrites(fakeCf({ tables: NEW_TABLES, version: "8" }).run, "db-1", (m) => log.push(m));
    expect(log).toEqual([]);
  });

  it("an unreadable estimate throws, like the schema read", async () => {
    const cf: Runner = async (args) => {
      const sql = args[args.indexOf("--sql") + 1]!;
      if (sql.includes("sqlite_master")) return ok(answer(NEW_TABLES.map((t) => [t])));
      if (sql.includes("schema_version")) return ok(answer([["7"]], ["value"]));
      return ok("garbled");
    };
    await expect(schema8IndexWrites(cf, "db-1")).rejects.toThrow(/garbled/);
  });
});
