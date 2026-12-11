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

describe("0001_init.sql", () => {
  it("0001 creates users, keys and schema_version 1, and no api_keys", async () => {
    expect(env.TEST_MIGRATIONS.map((m) => m.name)).toEqual(["0001_init.sql", "0002_oauth.sql"]);
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 1)); // 0001 alone: a version-1 database
    const tables = await tableNames();
    expect(tables).toEqual(expect.arrayContaining(["users", "keys", "entries", "entry_revisions", "collections", "media", "settings"]));
    expect(tables).not.toContain("api_keys");
    const version = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: string }>();
    expect(version).toEqual({ value: "1" });
    expect(schemaState({ tables, version: version!.value })).toBe("migratable");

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

  it("schemaState: no entries table is new, 2 is current, 1 is migratable, a higher integer is newer, anything else is a mismatch", () => {
    expect(SCHEMA_VERSION).toBe(2);
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["settings"], version: "1" })).toBe("new");
    expect(schemaState({ tables: ["entries", "settings"], version: "1" })).toBe("migratable");
    expect(schemaState({ tables: ["entries", "settings"], version: "2" })).toBe("current");
    expect(schemaState({ tables: ["entries", "settings"], version: "3" })).toBe("newer");
    expect(schemaState({ tables: ["entries", "settings"], version: "10" })).toBe("newer");
    expect(schemaState({ tables: ["entries", "settings"], version: "x" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "settings"], version: "0" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "settings"], version: "1.5" })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys", "settings"], version: null })).toBe("mismatch"); // a 0.3.x site
  });
});

describe("0002_oauth.sql", () => {
  it("0002 adds oauth_codes and the key columns, and sets schema_version 2", async () => {
    await freshDatabase();
    const columns = async (table: string) =>
      (await env.DB.prepare(`SELECT name, type, "notnull", pk FROM pragma_table_info('${table}')`).all<{ name: string; type: string; notnull: number; pk: number }>()).results;
    expect(await columns("oauth_codes")).toEqual([
      { name: "hash", type: "TEXT", notnull: 0, pk: 1 },
      ...["user_id", "parent_key_id", "client_id", "client_name", "redirect_uri", "code_challenge", "expires_at"].map((name) => ({ name, type: "TEXT", notnull: 1, pk: 0 })),
    ]);
    const keyColumns = await columns("keys");
    expect(keyColumns).toEqual(expect.arrayContaining([
      { name: "parent_key_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "client_id", type: "TEXT", notnull: 0, pk: 0 },
    ]));
    const index = await env.DB.prepare("SELECT name FROM pragma_index_info('keys_parent')").all<{ name: string }>();
    expect(index.results).toEqual([{ name: "parent_key_id" }]);
    const version = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: string }>();
    expect(version).toEqual({ value: "2" });
    expect(schemaState({ tables: await tableNames(), version: version!.value })).toBe("current");
  });

  it("migrates a version-1 database in place and keeps its keys", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 1));
    await env.DB.exec(await bootstrapSql(KEY, NOW));
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); // applies only 0002
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "2" });
    expect(await env.DB.prepare("SELECT user_id, parent_key_id, client_id FROM keys").all().then((r) => r.results)).toEqual([
      { user_id: "u_owner", parent_key_id: null, client_id: null },
    ]);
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
