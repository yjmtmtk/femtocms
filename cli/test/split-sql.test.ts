import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledPaths } from "../src/deploy/site-config";
import { splitSql } from "../src/deploy/split-sql";

describe("splitSql", () => {
  it("splits the real 0001_init.sql into one statement per CREATE/INSERT, with no comment left", () => {
    const sql = readFileSync(join(bundledPaths().migrationsDir, "0001_init.sql"), "utf8");
    const expected = sql.split("\n").filter((l) => /^(CREATE|INSERT|ALTER|UPDATE)\b/.test(l)).length;
    const parts = splitSql(sql);
    expect(parts).toHaveLength(expected);
    for (const p of parts) expect(p).not.toMatch(/^--|;$/);
  });

  it("keeps ; inside quotes and drops comments", () => {
    expect(splitSql("INSERT INTO t VALUES ('a;b', \"c;d\", 'it''s'); -- x; y\n/* ; */ SELECT 1;")).toEqual([
      "INSERT INTO t VALUES ('a;b', \"c;d\", 'it''s')",
      "SELECT 1",
    ]);
  });

  it("no migration file has a trigger (the splitter does not handle BEGIN...END)", () => {
    for (const f of readdirSync(bundledPaths().migrationsDir)) {
      expect(readFileSync(join(bundledPaths().migrationsDir, f), "utf8")).not.toMatch(/CREATE\s+TRIGGER/i);
    }
  });
});
