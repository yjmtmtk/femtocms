import { describe, expect, it } from "vitest";
import { assertSchemaCurrent, readSchemaState, rebuildProcedure, schemaState } from "../src/deploy/schema-check";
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
  it("no entries -> new; '2' -> current; '1' -> migratable; entries without schema_version, or another number -> mismatch", () => {
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["d1_migrations"], version: null })).toBe("new");
    expect(schemaState({ tables: NEW_TABLES, version: "2" })).toBe("current");
    expect(schemaState({ tables: NEW_TABLES, version: "1" })).toBe("migratable");
    expect(schemaState({ tables: ["entries", "api_keys"], version: null })).toBe("mismatch");
    expect(schemaState({ tables: NEW_TABLES, version: "3" })).toBe("newer");
    expect(schemaState({ tables: NEW_TABLES, version: "x" })).toBe("mismatch");
  });
});

describe("readSchemaState", () => {
  it("reads the table names, then schema_version, with read-only queries (local: --local --persist-to)", async () => {
    const cf = fakeCf({ tables: NEW_TABLES, version: "2" });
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
    await expect(readSchemaState(fakeCf({ tables: NEW_TABLES, version: "3" }).run, "d", "remote")).rejects.toThrow(
      "This database was made by a newer femtocms (schema version 3; this one knows 2). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    );
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "x" }).run, "d", "remote")).toBe("mismatch");
    expect(await readSchemaState(fakeCf({ tables: NEW_TABLES, version: "1" }).run, "d", "remote")).toBe("migratable");
  });

  it("finds the JSON when cf prints warnings before and after it", async () => {
    const wrap = (json: string) => `[warn] a newer cf is available\n⚠ Using the local simulation\n${json}\n[info] done in 0.4s\nwarning: {not json}\n`;
    const cf = fakeCf({ tables: NEW_TABLES, version: "2", wrap });
    expect(await readSchemaState(cf.run, "db-1", LOCAL)).toBe("current");
    expect(await readSchemaState(fakeCf({ tables: ["entries"], wrap }).run, "db-1", "remote")).toBe("mismatch");
  });

  it("reads compact one-line JSON and rows given as objects", async () => {
    const compact = JSON.stringify([{ success: true, results: { columns: ["name"], rows: [["entries"], ["settings"]] } }]);
    const objects = JSON.stringify([{ success: true, results: [{ value: "2" }] }]);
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

describe("rebuildProcedure", () => {
  it("production: export, destroy, dev --reset, --local import, deploy, with the names filled in", () => {
    const text = rebuildProcedure("production", { profile: "cafe", folder: "/work/cafe-site" });
    const order = [
      "femtocms --profile cafe export --out",
      "femtocms --profile cafe destroy",
      "femtocms dev --reset",
      "femtocms --local import",
      "femtocms deploy --name cafe",
    ].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0), text).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).toContain("/work/cafe-site");
    expect(text).not.toMatch(/<profile>|<folder>/);
  });

  it("production step 1 does not ask for the old CLI, and step 4 runs with dev running, never says to stop it", () => {
    const text = rebuildProcedure("production", { profile: "cafe", folder: "/work/cafe-site" });
    const steps = text.split(/\n(?=  \d\. )/);
    expect(steps[1]).not.toMatch(/OLD/);
    expect(steps[1]).toContain("old site is still running");
    expect(steps[4]).toMatch(/dev from step 3 running/);
    expect(steps[4]).not.toMatch(/stop/i);
    expect(steps[3]).not.toMatch(/production link/);
  });

  it("the export folder is printed as <folder>/.femtocms/<profile>-export (git-ignored, kept by dev --reset) when the folder is known", () => {
    const text = rebuildProcedure("production", { profile: "cafe", folder: "/work/cafe-site" });
    expect(text).toContain("export --out /work/cafe-site/.femtocms/cafe-export");
    expect(text).toContain("import /work/cafe-site/.femtocms/cafe-export");
    expect(text).not.toMatch(/\/work\/cafe-site\/(cafe|local)-export/);
    expect(rebuildProcedure("production", { profile: "cafe" })).toContain("export --out ./cafe-export");
  });

  it("says content is kept but users and keys are not carried from a 0.3 site, and how the owner and teammates get new keys", () => {
    for (const text of [
      rebuildProcedure("production", { profile: "cafe", folder: "/w" }),
      rebuildProcedure("production", { profile: "cafe" }),
      rebuildProcedure("local", { profile: "cafe", folder: "/w" }),
    ]) {
      expect(text).toMatch(/Content \(collections, entries and media\) is kept/);
      expect(text).toMatch(/Users and keys are not carried over from a 0\.3 site/);
      expect(text).toContain("users add");
      expect(text).toContain("keys create --invite");
      expect(text).not.toMatch(/users and the keys are kept|load the exported content, users and keys/);
      expect(text).not.toMatch(/keeps the local key|local key and port are kept/);
    }
  });

  it("production with a local folder: says step 3 loses local-only content and gives the export for it before step 1", () => {
    const text = rebuildProcedure("production", { profile: "cafe", folder: "/w" });
    const steps = text.split(/\n(?=  \d\. )/);
    expect(steps[0]).toMatch(/Step 3 deletes the local database/);
    expect(steps[0]).toMatch(/OLD femtocms installed and its femtocms dev running/);
    expect(steps[0]).toContain("femtocms --local export --out /w/.femtocms/local-export");
    // Without a local folder there is no local content to lose.
    expect(rebuildProcedure("production", { profile: "cafe" })).not.toContain("--local export");
  });

  it("local, with a linked production: says to follow only the production procedure if production is outdated too", () => {
    const text = rebuildProcedure("local", { profile: "cafe", folder: "/w" });
    const steps = text.split(/\n(?=  \d\. )/);
    expect(steps[0]).toMatch(/If production "cafe" was also made by the older femtocms, skip these steps and follow only the production procedure/);
    expect(steps[0]).toContain("femtocms --profile cafe upgrade");
    expect(rebuildProcedure("local", { profile: "", folder: "/w" })).not.toMatch(/production/);
  });

  it("local: says when dev must be running (old for the export, none for the reset, new for the import)", () => {
    const text = rebuildProcedure("local", { profile: "cafe", folder: "/work/cafe-site" });
    const steps = text.split(/\n(?=  \d\. )/);
    expect(steps[1]).toMatch(/OLD femtocms.*dev running/);
    expect(steps[2]).toMatch(/Stop femtocms dev/);
    expect(steps[3]).toMatch(/dev from step 2 running/);
    expect(text).toContain("export --out /work/cafe-site/.femtocms/local-export");
    expect(text).toContain("import /work/cafe-site/.femtocms/local-export");
  });

  it("production without a local folder says to run steps 1-5 in a new empty folder, with plain dev (not --reset)", () => {
    const text = rebuildProcedure("production", { profile: "cafe" });
    const steps = text.split(/\n(?=  \d\. )/);
    expect(text).toMatch(/steps 1-5 in a new empty folder outside any femtocms project/);
    expect(text).toContain("export --out ./cafe-export");
    expect(text).toContain("import ./cafe-export");
    expect(steps[3]).toContain("femtocms dev");
    expect(text).not.toContain("--reset");
    expect(steps[4]).toMatch(/dev from step 3 running/);
  });

  it("local: dev --reset and --local import only, with the old-version export first", () => {
    const text = rebuildProcedure("local", { profile: "cafe", folder: "/work/cafe-site" });
    expect(text).toContain("femtocms --local export --out");
    expect(text).toContain("femtocms dev --reset");
    expect(text).toContain("femtocms --local import");
    expect(text).not.toContain("destroy");
    expect(text).not.toContain("femtocms deploy");
  });
});

describe("assertSchemaCurrent", () => {
  it("passes on new, migratable (the migrations are applied next) and current", () => {
    expect(() => assertSchemaCurrent("new", "local", { profile: "x" })).not.toThrow();
    expect(() => assertSchemaCurrent("migratable", "local", { profile: "x" })).not.toThrow();
    expect(() => assertSchemaCurrent("migratable", "production", { profile: "x" })).not.toThrow();
    expect(() => assertSchemaCurrent("current", "production", { profile: "x" })).not.toThrow();
  });

  it("a database from a newer femtocms says to update, with no rebuild procedure", () => {
    for (const where of ["local", "production"] as const) {
      let message = "";
      try {
        assertSchemaCurrent("newer", where, { profile: "cafe", folder: "/w" });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("made by a newer femtocms");
      expect(message).toContain("Update femtocms (for example npx femtocms@latest). Nothing was changed.");
      expect(message).not.toMatch(/destroy|rebuild|--reset|import/i);
    }
  });

  it("throws on a mismatch with the procedure for where it happened", () => {
    expect(() => assertSchemaCurrent("mismatch", "production", { profile: "cafe", folder: "/w" })).toThrow(/femtocms --profile cafe destroy/);
    expect(() => assertSchemaCurrent("mismatch", "local", { profile: "cafe", folder: "/w" })).toThrow(/local database/i);
  });
});
