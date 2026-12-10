import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bootstrapSql, hashKey } from "../src/core/key-format";

const NOW = "2026-11-26T00:00:00.000Z";
const KEY = "fcms_admin_" + "a".repeat(32);
const KEY2 = "fcms_admin_" + "b".repeat(32);

async function dropEverything() {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  await env.DB.exec("PRAGMA foreign_keys = OFF");
  for (const { name } of results) await env.DB.exec(`DROP TABLE IF EXISTS "${name}"`);
  await env.DB.exec("PRAGMA foreign_keys = ON");
}

describe("migration 0002", () => {
  it("0002 keeps 0.2.0 data and keys working", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, [env.TEST_MIGRATIONS[0]!]);

    await env.DB.exec(await bootstrapSql(KEY, "init", NOW));
    await env.DB.prepare(
      "INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c1', 'posts', 'list', 1, '[]', ?, ?)",
    ).bind(NOW, NOW).run();
    await env.DB.prepare(
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, deleted_at, trashed_with) VALUES ('e1', 'c1', 'hello', 'draft', '{}', ?, ?, NULL, NULL, NULL)",
    ).bind(NOW, NOW).run();
    const before = await env.DB.prepare("SELECT id, hash, role FROM api_keys").first<{ id: string; hash: string; role: string }>();

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    const key = await env.DB.prepare("SELECT * FROM api_keys").first<Record<string, unknown>>();
    expect(key).toMatchObject({ id: before!.id, hash: await hashKey(KEY), role: "admin", permissions: "[]", name: "init", created_at: NOW });
    const entry = await env.DB.prepare("SELECT created_by, review_requested_at FROM entries WHERE id = 'e1'").first();
    expect(entry).toEqual({ created_by: null, review_requested_at: null });

    const insert = (id: string, role: string, hash: string) =>
      env.DB.prepare("INSERT INTO api_keys (id, name, role, hash, prefix, created_at) VALUES (?, 'n', ?, ?, 'p', ?)").bind(id, role, hash, NOW).run();
    await insert("k_member", "member", "h1");
    await expect(insert("k_owner", "owner", "h2")).rejects.toThrow();
    // hash stays UNIQUE
    await expect(insert("k_dup", "read", "h1")).rejects.toThrow();

    await env.DB.exec(await bootstrapSql(KEY2, "second", NOW));
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE name = 'second'").first<{ n: number }>();
    expect(n!.n).toBe(1);
  });
});

describe("migration 0003", () => {
  it("0003 leaves 0.2.0 entries without updated_by and no revisions", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, [env.TEST_MIGRATIONS[0]!]);
    await env.DB.prepare(
      "INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c1', 'posts', 'list', 1, '[]', ?, ?)",
    ).bind(NOW, NOW).run();
    await env.DB.prepare(
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) VALUES ('e1', 'c1', 'hello', 'draft', '{}', ?, ?)",
    ).bind(NOW, NOW).run();

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await env.DB.prepare("SELECT updated_by FROM entries WHERE id = 'e1'").first()).toEqual({ updated_by: null });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions").first()).toEqual({ n: 0 });
  });
});
