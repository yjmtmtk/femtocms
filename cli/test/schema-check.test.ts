import { describe, expect, it } from "vitest";
import { assertSchemaCurrent, newerError, readSchemaState, schemaState } from "../src/deploy/schema-check";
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

const LOCAL = { local: ["--local", "--persist-to", "/p/state"] };
const NEW_TABLES = ["collections", "entries", "settings", "users", "keys", "d1_migrations"];

describe("schemaState", () => {
  it("no entries -> new; '3' -> current; a higher integer -> newer; '1', '2', no schema_version or another value -> mismatch", () => {
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["d1_migrations"], version: null })).toBe("new");
    expect(schemaState({ tables: NEW_TABLES, version: "3" })).toBe("current");
    expect(schemaState({ tables: NEW_TABLES, version: "1" })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "2" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys"], version: null })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "4" })).toBe("newer");
    expect(schemaState({ tables: NEW_TABLES, version: "x" })).toBe("mismatch");
  });
});

describe("readSchemaState", () => {
  it("reads the table names, then schema_version, with read-only queries (local: --local --persist-to)", async () => {
    const cf = fakeCf({ tables: NEW_TABLES, version: "3" });
    expect(await readSchemaState(cf.run, "db-1", LOCAL)).toBe("current");
    expect(cf.calls).toHaveLength(2);
    expect(cf.calls[0]!.slice(0, 6)).toEqual(["d1", "raw", "db-1", "--local", "--persist-to", "/p/state"]);
    expect(cf.calls[0]![6]).toBe("--sql");
    for (const c of cf.calls) expect(c[7]).toMatch(/^SELECT /);
    expect(cf.calls[1]![7]).toContain("schema_version");
  });

  it("remote: the same queries without --local", async () => {
    const cf = fakeCf({ tables: NEW_TABLES, version: "1" });
    await readSchemaState(cf.run, "db-1", "remote");
    expect(cf.calls[0]!.slice(0, 3)).toEqual(["d1", "raw", "db-1"]);
    expect(cf.calls[0]![3]).toBe("--sql");
  });

  it("a database with no tables is new, and settings is not queried", async () => {
    const cf = fakeCf({ tables: [] });
    expect(await readSchemaState(cf.run, "db-1", "remote")).toBe("new");
    expect(cf.calls).toHaveLength(1);
  });

  it("a 0.3.x database (entries, a settings table with no schema_version row) is a mismatch", async () => {
    const cf = fakeCf({ tables: ["entries", "collections", "api_keys", "media", "settings"], version: null });
    expect(await readSchemaState(cf.run, "db-1", "remote")).toBe("mismatch");
    expect(cf.calls).toHaveLength(2);
  });

  it("entries without a settings table is a mismatch without querying settings", async () => {
    const cf = fakeCf({ tables: ["entries", "collections"] });
    expect(await readSchemaState(cf.run, "db-1", "remote")).toBe("mismatch");
    expect(cf.calls).toHaveLength(1);
  });

  it("entries and settings but no schema_version row, or a garbage value, is a mismatch; a newer integer throws the update message", async () => {
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: null }).run, "d", "remote")).toBe("mismatch");
    await expect(readSchemaState(fakeCf({ tables: NEW_TABLES, version: "4" }).run, "d", "remote")).rejects.toThrow(
      "This database was made by a newer femtocms (schema version 4; this one knows 3). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    );
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "x" }).run, "d", "remote")).toBe("mismatch");
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "2" }).run, "d", "remote")).toBe("mismatch");
  });

  it("finds the JSON when cf prints warnings before and after it", async () => {
    const wrap = (json: string) => `[warn] a newer cf is available\n⚠ Using the local simulation\n${json}\n[info] done in 0.4s\nwarning: {not json}\n`;
    const cf = fakeCf({ tables: NEW_TABLES, version: "3", wrap });
    expect(await readSchemaState(cf.run, "db-1", LOCAL)).toBe("current");
    expect(await readSchemaState(fakeCf({ tables: ["entries"], wrap }).run, "db-1", "remote")).toBe("mismatch");
  });

  it("reads compact one-line JSON and rows given as objects", async () => {
    const compact = JSON.stringify([{ success: true, results: { columns: ["name"], rows: [["entries"], ["settings"]] } }]);
    const objects = JSON.stringify([{ success: true, results: [{ value: "3" }] }]);
    const cf: Runner = async (args) => ok(args.join(" ").includes("sqlite_master") ? compact : objects);
    expect(await readSchemaState(cf, "db-1", "remote")).toBe("current");
  });

  it("throws with cf's output when it cannot parse, and never reports new", async () => {
    const failed = [
      JSON.stringify([{ success: false, results: { columns: ["name"], rows: [] } }]),
      JSON.stringify([{ success: false, results: [] }]),
      JSON.stringify({ success: false, result: [{ success: true, results: [] }] }),
    ];
    for (const raw of ["", "Something went wrong\nbut exit code was 0", "[warn] only a banner", '[{"success":true}]', "{}", ...failed]) {
      const cf = fakeCf({ raw });
      const err = await readSchemaState(cf.run, "db-1", "remote").then(() => undefined, (e: Error) => e);
      expect(err, JSON.stringify(raw)).toBeInstanceOf(Error);
      expect(err!.message).toContain("schema");
      if (raw) expect(err!.message).toContain(raw.split("\n")[0]!);
    }
  });

  it("a pretty-printed failed envelope is never read through its inner successful statement", async () => {
    const raw = JSON.stringify({ success: false, result: [{ success: true, results: [] }] }, null, 2);
    expect(raw.split("\n").some((l) => l.trimStart().startsWith("{"))).toBe(true);
    const err = await readSchemaState(fakeCf({ raw }).run, "db-1", "remote").then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("schema");
  });

  it("throws with cf's output when cf fails", async () => {
    const cf = fakeCf({ raw: "boom: no network", code: 1 });
    await expect(readSchemaState(cf.run, "db-1", "remote")).rejects.toThrow(/boom: no network/);
  });

  it("throws when the settings answer cannot be parsed, even though the tables were read", async () => {
    const run: Runner = async (args) =>
      ok(args.join(" ").includes("sqlite_master") ? answer([["entries"], ["settings"]]) : "garbled");
    await expect(readSchemaState(run, "db-1", "remote")).rejects.toThrow(/garbled/);
  });

  it("passes the run options on (cwd of the local folder)", async () => {
    const seen: unknown[] = [];
    const run: Runner = async (_a, o) => (seen.push(o), ok(answer([])));
    await readSchemaState(run, "db-1", LOCAL, { cwd: "/p" });
    expect(seen).toEqual([{ cwd: "/p" }]);
  });
});

const LOCAL_MESSAGE =
  "The local database was made by an older femtocms (its schema is not version 3), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See \"Schema version\" in docs/reference.md.";
const PRODUCTION_MESSAGE =
  "The production database of \"cafe\" was made by an older femtocms (its schema is not version 3), so this version cannot use it. Nothing was changed.\n" +
  "To keep its content: export it with the femtocms version that made it, rebuild (femtocms --profile cafe destroy, then femtocms deploy --name cafe), then import the export with this version. See \"Schema version\" in docs/reference.md.";

describe("assertSchemaCurrent", () => {
  it("a mismatch throws the short message: export, rebuild, import, nothing changed", () => {
    expect(() => assertSchemaCurrent("mismatch", "local")).toThrow(new Error(LOCAL_MESSAGE));
    expect(() => assertSchemaCurrent("mismatch", "production", "cafe")).toThrow(new Error(PRODUCTION_MESSAGE));
    expect(() => assertSchemaCurrent("current", "local")).not.toThrow();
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
    expect(newerError("5").message).toContain("schema version 5; this one knows 3");
  });
});
