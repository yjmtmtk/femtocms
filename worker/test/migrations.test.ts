import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bootstrapSql, generateKey, hashKey } from "../src/core/key-format";
import { SCHEMA_VERSION, schemaState } from "../src/core/schema";

const NOW = "2026-12-11T00:00:00.000Z";
const KEY = "fcms_" + "a".repeat(32);
const KEY2 = "fcms_" + "b".repeat(32);

async function tableNames(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

async function dropEverything() {
  await env.DB.exec("PRAGMA foreign_keys = OFF");
  for (const name of await tableNames()) await env.DB.exec(`DROP TABLE IF EXISTS "${name}"`);
  await env.DB.exec("PRAGMA foreign_keys = ON");
}

/** A database exactly as the migrations leave it (setup.ts wipes settings before each test). */
async function freshDatabase() {
  await dropEverything();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

describe("migrations", () => {
  it("0001 creates every table, 0002 adds the schema 4 columns and 0003 the former slugs table: oauth_codes has no user_id, keys has parent_key_id and client_id, schema_version is 5", async () => {
    expect(env.TEST_MIGRATIONS.map((m) => m.name)).toEqual(["0001_init.sql", "0002_v4.sql", "0003_v5.sql"]);
    await freshDatabase();
    const tables = await tableNames();
    expect(tables).toEqual(expect.arrayContaining(["users", "keys", "entries", "entry_revisions", "collections", "media", "settings", "oauth_codes"]));
    expect(tables).not.toContain("api_keys");
    const columns = async (table: string) =>
      (await env.DB.prepare(`SELECT name, type, "notnull", pk FROM pragma_table_info('${table}')`).all<{ name: string; type: string; notnull: number; pk: number }>()).results;
    expect(await columns("oauth_codes")).toEqual([
      { name: "hash", type: "TEXT", notnull: 0, pk: 1 },
      ...["parent_key_id", "client_id", "client_name", "redirect_uri", "code_challenge", "expires_at"].map((name) => ({ name, type: "TEXT", notnull: 1, pk: 0 })),
    ]);
    const keyColumns = await columns("keys");
    expect(keyColumns.slice(-2)).toEqual([
      { name: "parent_key_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "client_id", type: "TEXT", notnull: 0, pk: 0 },
    ]);
    const index = await env.DB.prepare("SELECT name FROM pragma_index_info('keys_parent')").all<{ name: string }>();
    expect(index.results).toEqual([{ name: "parent_key_id" }]);
    const version = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: string }>();
    expect(version).toEqual({ value: "5" });
    expect(schemaState({ tables, version: version!.value })).toBe("current");
    const names = async (table: string) => (await columns(table)).map((c) => c.name);
    expect(await names("entries")).toContain("unpublish_at");
    expect(await names("entry_revisions")).toContain("unpublish_at");
    expect(await names("collections")).toContain("href");
    expect(await columns("entry_former_slugs")).toEqual([
      { name: "collection_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "slug", type: "TEXT", notnull: 1, pk: 2 },
      { name: "entry_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "replaced_at", type: "TEXT", notnull: 1, pk: 0 },
    ]);

    const user = (id: string, name: string, role: string) =>
      env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)").bind(id, name, role, NOW).run();
    await user("u_1", "Hana", "contributor");
    await expect(user("u_2", "hana", "editor")).rejects.toThrow(/UNIQUE/); // names are unique in any case
    await expect(user("u_3", "x", "member")).rejects.toThrow(/CHECK/);
    // keys.user_id must name a user
    await expect(
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_1', 'u_nobody', 'h', 'p', ?)").bind(NOW).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it("schemaState: no entries table is new, 5 is current, 3 and 4 are upgradable, a higher integer is newer, 1, 2 and anything else are a mismatch", () => {
    expect(SCHEMA_VERSION).toBe(5);
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["settings"], version: "1" })).toBe("new");
    expect(schemaState({ tables: ["entries", "settings"], version: "5" })).toBe("current");
    expect(schemaState({ tables: ["entries", "settings"], version: "4" })).toBe("upgradable");
    expect(schemaState({ tables: ["entries", "settings"], version: "3" })).toBe("upgradable");
    expect(schemaState({ tables: ["entries", "settings"], version: "6" })).toBe("newer");
    expect(schemaState({ tables: ["entries", "settings"], version: "10" })).toBe("newer");
    for (const v of ["1", "2", "x", "0", "1.5", null]) expect(schemaState({ tables: ["entries", "settings"], version: v })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys", "settings"], version: null })).toBe("mismatch"); // a 0.3.x site
  });
});

describe("bootstrapSql", () => {
  it("bootstrap twice keeps one owner and one key", async () => {
    await env.DB.exec(await bootstrapSql(KEY, NOW));
    await env.DB.exec(await bootstrapSql(KEY, NOW));
    expect((await env.DB.prepare("SELECT id, name, role, created_at, removed_at FROM users").all()).results).toEqual([
      { id: "u_owner", name: "owner", role: "admin", created_at: NOW, removed_at: null },
    ]);
    expect((await env.DB.prepare("SELECT user_id, hash, prefix, created_at, revoked_at FROM keys").all()).results).toEqual([
      { user_id: "u_owner", hash: await hashKey(KEY), prefix: KEY.slice(0, 16), created_at: NOW, revoked_at: null },
    ]);

    // A second key joins the same owner; a renamed owner keeps its name (found by id, never by name).
    await env.DB.exec("UPDATE users SET name = 'taro' WHERE id = 'u_owner'");
    await env.DB.exec(await bootstrapSql(KEY2, NOW));
    expect((await env.DB.prepare("SELECT id, name FROM users").all()).results).toEqual([{ id: "u_owner", name: "taro" }]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE user_id = 'u_owner'").first())).toEqual({ n: 2 });
  });

  it("bootstrap fails when another user is already named owner", async () => {
    await env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES ('u_other', 'Owner', 'reader', ?)").bind(NOW).run();
    await expect(env.DB.exec(await bootstrapSql(KEY, NOW))).rejects.toThrow(/UNIQUE/);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u_owner'").first())).toEqual({ n: 0 });
  });

  it("bootstrap SQL never contains the plaintext key", async () => {
    const key = generateKey();
    const sql = await bootstrapSql(key, NOW);
    expect(sql).not.toContain(key);
    expect(sql).not.toContain(key.slice(16));
    expect(sql).not.toContain("\n");
    expect(sql).toContain(await hashKey(key));
    expect(sql).toContain(`'${key.slice(0, 16)}'`);
    expect(sql).toMatch(/^INSERT INTO users .* WHERE NOT EXISTS \(SELECT 1 FROM users WHERE id = 'u_owner'\); INSERT OR IGNORE INTO keys /);
  });

  it("bootstrapSql rejects a key in another format (old prefixes included) and a bad timestamp", async () => {
    for (const bad of ["fcms_admin_" + "a".repeat(32), "fcms_" + "a".repeat(31), "x'; --"]) {
      await expect(bootstrapSql(bad, NOW)).rejects.toThrow();
    }
    await expect(bootstrapSql(KEY, "yesterday")).rejects.toThrow();
  });
});
