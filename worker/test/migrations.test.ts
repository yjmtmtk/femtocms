import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bootstrapSql, generateKey, hashKey } from "../src/core/key-format";
import { legacyTable, rolesJson, type UserRole } from "../src/core/roles";
import { resolveCaller } from "./fixtures/caller";
import { SCHEMA_VERSION, schemaState } from "../src/core/schema";
import { syncIndexes } from "../src/core/sync-indexes";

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
  it("0001 creates every table, 0002 adds the schema 4 columns and 0003 the former slugs table, 0004 the media versions and upload sessions, 0005 the media md5, 0006 the order indexes, 0007 the manager role, 0008 the activity log, 0009 the media uploader, 0010 the submitter role, key expiry and limits, 0011 the private files by collection, 0012 the clearing of values left by earlier removals, oauth_codes has no user_id, keys has parent_key_id and client_id, 0013 the why on the log and revisions, 0014 where a key may be used from: 0015 the invitation tickets, 0016 the version rows media items lacked, 0017 the role tables, 0018 the restricted collections and key tables: schema_version is 20", async () => {
    expect(env.TEST_MIGRATIONS.map((m) => m.name)).toEqual(["0001_init.sql", "0002_v4.sql", "0003_v5.sql", "0004_v6.sql", "0005_v7.sql", "0006_v8.sql", "0007_v9.sql", "0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"]);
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
    expect(keyColumns.filter((c) => ["parent_key_id", "client_id", "expires_at", "limits"].includes(c.name))).toEqual(
      ["parent_key_id", "client_id", "expires_at", "limits"].map((name) => ({ name, type: "TEXT", notnull: 0, pk: 0 })),
    );
    expect(await columns("key_counts")).toEqual([
      { name: "key_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "per", type: "TEXT", notnull: 1, pk: 2 },
      { name: "window_start", type: "TEXT", notnull: 1, pk: 3 },
      { name: "count", type: "INTEGER", notnull: 1, pk: 0 },
    ]);
    const index = await env.DB.prepare("SELECT name FROM pragma_index_info('keys_parent')").all<{ name: string }>();
    expect(index.results).toEqual([{ name: "parent_key_id" }]);
    const version = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: string }>();
    expect(version).toEqual({ value: "20" });
    expect(schemaState({ tables, version: version!.value })).toBe("current");
    expect(await columns("activity")).toEqual([
      { name: "id", type: "INTEGER", notnull: 0, pk: 1 },
      { name: "at", type: "TEXT", notnull: 1, pk: 0 },
      ...["user_id", "user_name", "key_id", "connection"].map((name) => ({ name, type: "TEXT", notnull: 0, pk: 0 })),
      { name: "action", type: "TEXT", notnull: 1, pk: 0 },
      { name: "target_type", type: "TEXT", notnull: 1, pk: 0 },
      ...["target_id", "collection", "label", "detail", "message"].map((name) => ({ name, type: "TEXT", notnull: 0, pk: 0 })),
    ]);
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('activity_at')").all()).results).toEqual([{ name: "at" }]);
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('activity_target')").all()).results).toEqual([{ name: "target_type" }, { name: "target_id" }]);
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
    expect(await names("media")).toContain("version");
    expect((await columns("media")).find((c) => c.name === "version")).toEqual({ name: "version", type: "INTEGER", notnull: 1, pk: 0 });
    expect((await columns("media")).find((c) => c.name === "collection")).toEqual({ name: "collection", type: "TEXT", notnull: 0, pk: 0 });
    expect((await columns("media")).find((c) => c.name === "form_upload")).toEqual({ name: "form_upload", type: "INTEGER", notnull: 1, pk: 0 });
    expect((await columns("media")).find((c) => c.name === "link_seq")).toEqual({ name: "link_seq", type: "INTEGER", notnull: 1, pk: 0 });
    expect(await columns("media_versions")).toEqual([
      { name: "media_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "version", type: "INTEGER", notnull: 1, pk: 2 },
      ...["r2_key", "filename", "mime_type"].map((name) => ({ name, type: "TEXT", notnull: 1, pk: 0 })),
      { name: "size", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "width", type: "INTEGER", notnull: 0, pk: 0 },
      { name: "height", type: "INTEGER", notnull: 0, pk: 0 },
      { name: "created_at", type: "TEXT", notnull: 1, pk: 0 },
      { name: "created_by", type: "TEXT", notnull: 0, pk: 0 },
      { name: "md5", type: "TEXT", notnull: 0, pk: 0 },
    ]);
    expect(await names("media_uploads")).toEqual([
      "id", "r2_key", "r2_upload_id", "media_id", "purpose", "filename", "mime_type", "size", "part_size", "parts", "alt", "created_by", "created_at", "expires_at", "collection",
    ]);
    const uploadsIndex = await env.DB.prepare("SELECT name FROM pragma_index_info('media_uploads_expires')").all<{ name: string }>();
    expect(uploadsIndex.results).toEqual([{ name: "expires_at" }]);

    const user = (id: string, name: string, roles: string) =>
      env.DB.prepare("INSERT INTO users (id, name, roles, created_at) VALUES (?, ?, ?, ?)").bind(id, name, roles, NOW).run();
    await user("u_1", "Hana", '{"*":"contributor"}');
    await expect(user("u_2", "hana", '{"*":"editor"}')).rejects.toThrow(/UNIQUE/); // names are unique in any case
    await expect(user("u_3", "x", "member")).rejects.toThrow(/CHECK/);
    await user("u_4", "mia", '{"*":"manager"}');
    // keys.user_id must name a user
    await expect(
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_1', 'u_nobody', 'h', 'p', ?)").bind(NOW).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it("schema 5 → 6 adds media_versions rows pointing at existing objects", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0004_v6.sql", "0005_v7.sql", "0006_v8.sql", "0007_v9.sql", "0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    await env.DB.exec("UPDATE settings SET value = '5' WHERE key = 'schema_version'");
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first())).toEqual({ value: "5" });
    const media = (id: string, filename: string, mime: string, size: number, w: number | null, h: number | null, at: string) =>
      env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, NULL)")
        .bind(id, filename, mime, size, w, h, at).run();
    await media("m_aaaaaaaaaaaa", "a.png", "image/png", 10, 4, 3, "2026-12-01T00:00:00.000Z");
    await media("m_bbbbbbbbbbbb", "b.pdf", "application/pdf", 20, null, null, "2026-12-02T00:00:00.000Z");

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "20" });
    expect((await env.DB.prepare("SELECT id, version FROM media ORDER BY id").all()).results).toEqual([
      { id: "m_aaaaaaaaaaaa", version: 1 },
      { id: "m_bbbbbbbbbbbb", version: 1 },
    ]);
    expect((await env.DB.prepare("SELECT * FROM media_versions ORDER BY media_id").all()).results).toEqual([
      { media_id: "m_aaaaaaaaaaaa", version: 1, r2_key: "media/m_aaaaaaaaaaaa", filename: "a.png", mime_type: "image/png", size: 10, width: 4, height: 3, created_at: "2026-12-01T00:00:00.000Z", created_by: null, md5: null },
      { media_id: "m_bbbbbbbbbbbb", version: 1, r2_key: "media/m_bbbbbbbbbbbb", filename: "b.pdf", mime_type: "application/pdf", size: 20, width: null, height: null, created_at: "2026-12-02T00:00:00.000Z", created_by: null, md5: null },
    ]);
  });

  /** A database at schema 6: every migration before 0005. */
  async function version6Database() {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0005_v7.sql", "0006_v8.sql", "0007_v9.sql", "0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "6" });
  }

  it("schema 6 → 7 adds media_versions.md5", async () => {
    await version6Database();
    await env.DB.exec("INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, deleted_at) VALUES ('m_aaaaaaaaaaaa', 'a.png', 'image/png', 10, 4, 3, '', '2026-12-01T00:00:00.000Z', NULL)");
    await env.DB.exec("INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) VALUES ('m_aaaaaaaaaaaa', 1, 'media/m_aaaaaaaaaaaa', 'a.png', 'image/png', 10, 4, 3, '2026-12-01T00:00:00.000Z', NULL)");

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "20" });
    expect(await env.DB.prepare("SELECT media_id, md5 FROM media_versions").first()).toEqual({ media_id: "m_aaaaaaaaaaaa", md5: null });
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('media_versions_md5')").all()).results).toEqual([{ name: "md5" }]);
  });

  it("a version 6 database gets the indexes of its unique fields", async () => {
    await version6Database();
    await env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_1', 'products', 'list', ?, ?, ?)")
      .bind('[{"name":"sku","type":"text","unique":true}]', NOW, NOW).run();
    expect((await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'entries_unique_sku'").all()).results).toEqual([]);

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect((await syncIndexes(env.DB)).ddl).toEqual(["CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))"]);
    expect((await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'entries_unique_sku'").all()).results).toEqual([{ name: "entries_unique_sku" }]);
    expect((await syncIndexes(env.DB)).ddl).toEqual([]);
  });

  /** The indexes schema 8 adds, with their columns (DESC marked) and their WHERE, as sqlite_master holds them. */
  const SCHEMA_8_INDEXES: Record<string, string> = {
    entries_status: "CREATE INDEX entries_status ON entries(collection_id, deleted_at, status, published_at DESC, id)",
    entries_recent: "CREATE INDEX entries_recent ON entries(collection_id, deleted_at, published_at DESC, created_at DESC, id)",
    entries_updated: "CREATE INDEX entries_updated ON entries(collection_id, updated_at)",
    entries_unpublish: "CREATE INDEX entries_unpublish ON entries(unpublish_at) WHERE unpublish_at IS NOT NULL",
    entries_trashed: "CREATE INDEX entries_trashed ON entries(deleted_at) WHERE deleted_at IS NOT NULL",
    media_recent: "CREATE INDEX media_recent ON media(created_at)",
    media_trashed: "CREATE INDEX media_trashed ON media(deleted_at) WHERE deleted_at IS NOT NULL",
  };
  const indexSql = async () =>
    Object.fromEntries(
      (await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all<{ name: string; sql: string }>()).results
        .map((r) => [r.name, r.sql]),
    );

  it("schema 7 → 8 replaces entries_list with the order indexes", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0006_v8.sql", "0007_v9.sql", "0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "7" });
    expect(await indexSql()).toHaveProperty("entries_list");
    await env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_1', 'products', 'list', ?, ?, ?)")
      .bind('[{"name":"sku","type":"text","unique":true}]', NOW, NOW).run();
    await syncIndexes(env.DB);
    const entry = (id: string, sku: string) =>
      env.DB.prepare("INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at) VALUES (?, 'c_1', ?, 'published', ?, ?, ?, ?)")
        .bind(id, id, JSON.stringify({ sku }), NOW, NOW, NOW);
    await env.DB.batch([entry("e_000000000001", "A-1"), entry("e_000000000002", "A-2")]);

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first()).toEqual({ value: "20" });
    const indexes = await indexSql();
    expect(indexes).toMatchObject(SCHEMA_8_INDEXES);
    expect(indexes).not.toHaveProperty("entries_list");
    expect(indexes).toHaveProperty("entries_unique_sku");
    expect((await env.DB.prepare("SELECT id, json_extract(data, '$.sku') AS sku FROM entries ORDER BY id").all()).results).toEqual([
      { id: "e_000000000001", sku: "A-1" },
      { id: "e_000000000002", sku: "A-2" },
    ]);
  });

  it("every statement of 0006_v8.sql runs again over a database that has it (a partly applied migration)", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const v8 = env.TEST_MIGRATIONS.find((m) => m.name === "0006_v8.sql")!;
    for (const q of v8.queries) await env.DB.prepare(q).run();
    expect(await indexSql()).toMatchObject(SCHEMA_8_INDEXES);
  });

  /** A database at schema 8: every migration before 0007. */
  async function version8Database() {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0007_v9.sql", "0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await schemaVersion()).toBe("8");
  }

  const schemaVersion = async () =>
    (await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: string }>())?.value;

  /** The owner with its key and an OAuth child of it, an editor with a key, a reader, a removed contributor, a revoked key; two users share a created_at. */
  async function seedPeople() {
    const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, name, role, created_at, removed_at) VALUES ('u_owner', 'owner', 'admin', ?, NULL)").bind(at(1)),
      env.DB.prepare("INSERT INTO users (id, name, role, created_at, removed_at) VALUES ('u_ed', 'Ed', 'editor', ?, NULL)").bind(at(2)),
      env.DB.prepare("INSERT INTO users (id, name, role, created_at, removed_at) VALUES ('u_web', 'web', 'reader', ?, NULL)").bind(at(2)),
      env.DB.prepare("INSERT INTO users (id, name, role, created_at, removed_at) VALUES ('u_gone', 'gone', 'contributor', ?, ?)").bind(at(3), at(4)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, label, created_at) VALUES ('k_owner', 'u_owner', ?, ?, 'cli', ?)")
        .bind(await hashKey(KEY), KEY.slice(0, 16), at(1)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, label, created_at, parent_key_id, client_id) VALUES ('k_child', 'u_owner', 'h_child', 'p_child', 'claude.ai', ?, 'k_owner', 'client_1')")
        .bind(at(2)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_ed', 'u_ed', 'h_ed', 'p_ed', ?)").bind(at(2)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at, revoked_at) VALUES ('k_gone', 'u_gone', 'h_gone', 'p_gone', ?, ?)").bind(at(3), at(4)),
    ]);
  }

  /** The people as schema 8 to 11 had them: the columns schemas 12, 16, 17 and 20 add are left out (their own tests read them). */
  const without = (rows: Record<string, unknown>[], ...names: string[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !names.includes(k))));
  /** A users row as `{ rowid, id, name, created_at, removed_at, roles }`: a row of before schema 19 (role, collections) maps through legacyTable. */
  const userShape = (r: Record<string, unknown>) => ({
    rowid: r.rowid, id: r.id, name: r.name, created_at: r.created_at, removed_at: r.removed_at,
    roles: "roles" in r ? r.roles : rolesJson(legacyTable(r.role as UserRole, r.collections ? (JSON.parse(r.collections as string) as string[]) : null)),
  });
  const peopleRows = async () => ({
    users: (await env.DB.prepare("SELECT rowid, * FROM users ORDER BY rowid").all()).results.map(userShape),
    keys: without((await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results, "expires_at", "limits", "where_rule", "refused_at", "ticket_hash", "ticket_until", "roles"),
  });
  const foreignKeyViolations = async () => (await env.DB.prepare("SELECT * FROM pragma_foreign_key_check").all()).results;
  const tableSql = async (name: string) =>
    (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first<{ sql: string }>())!.sql;
  /** The owner and its key `KEY` as schemas 12 to 18 store them (bootstrapSql writes the role table of schema 19). */
  const oldOwner = async () => env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES ('u_owner', 'owner', 'admin', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_owner', 'u_owner', ?, ?, ?)").bind(await hashKey(KEY), KEY.slice(0, 16), NOW),
  ]);
  const orphanKey = () =>
    env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_orphan', 'u_nobody', 'h_orphan', 'p_orphan', ?)").bind(NOW).run();

  it("schema 8 → 9 keeps every user and key, and keys still reference users", async () => {
    await version8Database();
    await seedPeople();
    const before = await peopleRows();
    expect(before.users).toHaveLength(4);
    expect(before.keys).toHaveLength(4);

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await schemaVersion()).toBe("20");
    expect(await peopleRows()).toEqual(before);
    expect(await foreignKeyViolations()).toEqual([]);
    expect(await tableSql("keys")).toContain("REFERENCES users(id)");
    await expect(orphanKey()).rejects.toThrow(/FOREIGN KEY/);
    await env.DB.exec(`UPDATE users SET roles = '{"*":"manager"}' WHERE id = 'u_ed'`);
    expect(await env.DB.prepare("SELECT roles FROM users WHERE id = 'u_ed'").first()).toEqual({ roles: '{"*":"manager"}' });
    expect(await resolveCaller(env, "Bearer " + KEY)).toEqual({ role: "admin", user: { id: "u_owner", name: "owner" } });
  });

  it("0007_v9.sql runs again over a schema 9 database and keeps every user and key", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    await seedPeople();
    const before = await peopleRows();
    const v9 = env.TEST_MIGRATIONS.find((m) => m.name === "0007_v9.sql")!;

    await env.DB.batch(v9.queries.map((q) => env.DB.prepare(q)));

    expect(await peopleRows()).toEqual(before);
    expect(await schemaVersion()).toBe("9");
    expect(await foreignKeyViolations()).toEqual([]);
    await expect(orphanKey()).rejects.toThrow(/FOREIGN KEY/);
  });

  it("a failing 0007_v9.sql leaves the old users table", async () => {
    await version8Database();
    await seedPeople();
    const before = await peopleRows();
    const v9 = env.TEST_MIGRATIONS.find((m) => m.name === "0007_v9.sql")!;

    await expect(env.DB.batch([...v9.queries, "INSERT INTO no_such_table VALUES (1)"].map((q) => env.DB.prepare(q)))).rejects.toThrow();

    expect(await tableSql("users")).not.toContain("manager");
    expect(await peopleRows()).toEqual(before);
    expect(await schemaVersion()).toBe("8");
    expect(await foreignKeyViolations()).toEqual([]);
  });

  it("schema 9 → 10 keeps everything and adds an empty activity table", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0008_v10.sql", "0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await schemaVersion()).toBe("9");
    expect(await tableNames()).not.toContain("activity");
    await seedPeople();
    const before = await peopleRows();

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await schemaVersion()).toBe("20");
    expect(await peopleRows()).toEqual(before);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activity").first()).toEqual({ n: 0 });
    expect(await foreignKeyViolations()).toEqual([]);
  });

  it("0008_v10.sql runs again over a schema 10 database and keeps its rows", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    await env.DB.prepare("INSERT INTO activity (at, action, target_type) VALUES (?, 'site.reset', 'site')").bind(NOW).run();
    const v10 = env.TEST_MIGRATIONS.find((m) => m.name === "0008_v10.sql")!;

    await env.DB.batch(v10.queries.map((q) => env.DB.prepare(q)));

    expect(await schemaVersion()).toBe("10");
    expect((await env.DB.prepare("SELECT at, action, target_type FROM activity").all()).results).toEqual([
      { at: NOW, action: "site.reset", target_type: "site" },
    ]);
  });

  it("schema 10 → 11 adds media.created_by: version 1's author where that row is kept, else NULL", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0009_v11.sql", "0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await schemaVersion()).toBe("10");
    const media = (id: string) => env.DB.prepare(
      "INSERT INTO media (id, filename, mime_type, size, alt, created_at, version) VALUES (?, 'a.png', 'image/png', 1, '', ?, 2)",
    ).bind(id, NOW);
    const version = (id: string, n: number, by: string | null) => env.DB.prepare(
      "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, created_at, created_by) VALUES (?, ?, ?, 'a.png', 'image/png', 1, ?, ?)",
    ).bind(id, n, `media/${id}/${n}`, NOW, by);
    await env.DB.batch([
      media("m_kept"), version("m_kept", 1, "u_hanako"), version("m_kept", 2, "u_taro"),
      media("m_dropped"), version("m_dropped", 2, "u_taro"),
      media("m_nobody"), version("m_nobody", 1, null),
    ]);

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await schemaVersion()).toBe("20");
    expect((await env.DB.prepare("SELECT id, created_by FROM media ORDER BY id").all()).results).toEqual([
      { id: "m_dropped", created_by: null }, { id: "m_kept", created_by: "u_hanako" }, { id: "m_nobody", created_by: null },
    ]);
  });

  it("schema 11 → 12 rebuilds users with submitter and collections, keeps rowids, and adds key expiry, limits and key_counts", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => !["0010_v12.sql", "0011_v13.sql", "0012_v14.sql", "0013_v15.sql", "0014_v16.sql", "0015_v17.sql", "0016_v18.sql", "0017_v19.sql", "0018_v20.sql"].includes(m.name)));
    expect(await schemaVersion()).toBe("11");
    expect(await tableNames()).not.toContain("key_counts");
    await seedPeople();
    const rowids = async () => (await env.DB.prepare("SELECT rowid, id FROM users ORDER BY rowid").all()).results;
    const columns = async (table: string) =>
      (await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>()).results.map((r) => r.name);
    const rowidsBefore = await rowids();
    const before = await peopleRows();

    // Up to schema 18: the users table as schema 12 made it (schema 19 rebuilds it again; its own test reads that).
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));

    expect(await schemaVersion()).toBe("18");
    expect(await rowids()).toEqual(rowidsBefore);
    expect(await columns("users")).toEqual(["id", "name", "role", "created_at", "removed_at", "collections"]);
    expect(await peopleRows()).toEqual(before);
    expect((await env.DB.prepare("SELECT collections FROM users").all()).results.every((u) => u.collections === null)).toBe(true);
    expect((await env.DB.prepare("SELECT expires_at, limits FROM keys").all()).results.every((k) => k.expires_at === null && k.limits === null)).toBe(true);
    expect(await foreignKeyViolations()).toEqual([]);
    expect(await tableSql("keys")).toContain("REFERENCES users(id)");
    await expect(orphanKey()).rejects.toThrow(/FOREIGN KEY/);
    await env.DB.prepare("INSERT INTO users (id, name, role, created_at, collections) VALUES ('u_f','form','submitter','2026-12-18T00:00:00.000Z','[\"inquiries\"]')").run();
    expect(await env.DB.prepare("SELECT role, collections FROM users WHERE id = 'u_f'").first()).toEqual({ role: "submitter", collections: '["inquiries"]' });
    await expect(env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES ('u_x','x','guest','t')").run()).rejects.toThrow(/CHECK/);
    expect(await columns("keys")).toEqual(expect.arrayContaining(["expires_at", "limits"]));
    expect(await columns("key_counts")).toEqual(["key_id", "per", "window_start", "count"]);
  });

  it("schema 12 → 13 adds media.collection (every existing file public), form_upload, link_seq, media_uploads.collection and the index", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0011_v13.sql" && m.name !== "0012_v14.sql" && m.name !== "0013_v15.sql" && m.name !== "0014_v16.sql" && m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("12");
    await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, alt, created_at) VALUES ('m_000000000001','a.png','image/png',1,'','t')").run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    expect(await env.DB.prepare("SELECT collection, form_upload, link_seq FROM media").first()).toEqual({ collection: null, form_upload: 0, link_seq: 0 });
    const columns = async (table: string) =>
      (await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>()).results.map((r) => r.name);
    expect(await columns("media")).not.toContain("private");
    expect(await columns("media_uploads")).toEqual(expect.arrayContaining(["collection"]));
    expect(await columns("media_uploads")).not.toContain("private");
    expect(await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'media_collection'").first<{ sql: string }>())
      .toEqual({ sql: "CREATE INDEX media_collection ON media(collection) WHERE collection IS NOT NULL" });
    await expect(env.DB.prepare("UPDATE media SET form_upload = NULL").run()).rejects.toThrow(/NOT NULL/);
    await expect(env.DB.prepare("UPDATE media SET link_seq = NULL").run()).rejects.toThrow(/NOT NULL/);
  });

  it("schema 13 → 14 deletes values of fields no longer defined, keeping a revision per entry", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0012_v14.sql" && m.name !== "0013_v15.sql" && m.name !== "0014_v16.sql" && m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("13");
    const at = "2026-12-01T00:00:00.000Z";
    const fields = JSON.stringify([
      { name: "title", type: "text" }, { name: "flag", type: "boolean" }, { name: "meta", type: "json" },
      { name: "items", type: "list", fields: [
        { name: "sku", type: "text" }, { name: "qty", type: "number" }, { name: "on", type: "boolean" }, { name: "extra", type: "json" },
      ] },
    ]);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c_posts','posts','list',1,?,?,?)").bind(fields, at, at),
      env.DB.prepare("INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at, deleted_at) VALUES ('c_gone','gone','list',1,?,?,?,?)").bind(fields, at, at, at),
    ]);
    const entry = (id: string, collection: string, data: unknown, trashed: boolean) =>
      env.DB.prepare(
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, deleted_at, created_by, updated_by, published_at, unpublish_at) VALUES (?,?,?,?,?,?,?,?,'u_a','u_b',?,?)",
      ).bind(id, collection, id, "published", JSON.stringify(data), at, at, trashed ? at : null, at, "2027-01-01T00:00:00.000Z");
    // Kept sub-values that are objects, arrays and booleans, an object item whose keys are all stale (it becomes {}), and
    // items that are not objects: each must stay JSON of the same type, never a string.
    const stale = {
      title: "a", flag: false, meta: { x: [1, { y: true }] }, old: "x",
      items: [{ sku: "s", qty: 1, gone: 2, on: true, extra: { a: [1, { b: false }] } }, "raw", { gone: 3, old: [1] }, [1, 2], { extra: [{ c: null }], on: false }],
    };
    const clean = { title: "b", flag: true, items: [{ sku: "t" }] };
    await env.DB.batch([
      entry("e_1", "c_posts", stale, false), entry("e_2", "c_posts", stale, true), entry("e_3", "c_gone", { title: "c", old: "x" }, true),
      entry("e_4", "c_posts", clean, false),
    ]);
    const cleanText = (await env.DB.prepare("SELECT data FROM entries WHERE id = 'e_4'").first<{ data: string }>())!.data;
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    const data = async (id: string) => JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as unknown;
    const cleaned = {
      title: "a", flag: false, meta: { x: [1, { y: true }] },
      items: [{ sku: "s", qty: 1, on: true, extra: { a: [1, { b: false }] } }, "raw", {}, [1, 2], { extra: [{ c: null }], on: false }],
    };
    expect(await data("e_1")).toStrictEqual(cleaned);
    expect(await data("e_2")).toStrictEqual(cleaned);
    expect(await data("e_3")).toStrictEqual({ title: "c" });
    expect((await env.DB.prepare("SELECT data FROM entries WHERE id = 'e_4'").first<{ data: string }>())!.data).toBe(cleanText);
    const types = (path: string) =>
      env.DB.prepare(`SELECT json_type(data, '${path}') AS t FROM entries WHERE id IN ('e_1','e_2') ORDER BY id`).all<{ t: string }>()
        .then((r) => r.results.map((x) => x.t));
    expect(await types("$.items")).toEqual(["array", "array"]);
    for (const [path, t] of [["$.items[0]", "object"], ["$.items[0].extra", "object"], ["$.items[0].on", "true"], ["$.items[2]", "object"], ["$.items[3]", "array"], ["$.items[4].extra", "array"], ["$.items[4].on", "false"]]) {
      expect(await types(path!)).toEqual([t, t]);
    }
    const listsAsText = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM entries e, json_each(e.data) j WHERE j.type = 'text' AND substr(j.value, 1, 1) IN ('[', '{')",
    ).first<{ n: number }>();
    expect(listsAsText!.n).toBe(0);
    const revisions = (await env.DB.prepare("SELECT * FROM entry_revisions ORDER BY entry_id").all<Record<string, string | null>>()).results;
    expect(revisions.map((r) => r.entry_id)).toEqual(["e_1", "e_2", "e_3"]);
    expect(revisions.map((r) => JSON.parse(r.data!))).toStrictEqual([stale, stale, { title: "c", old: "x" }]);
    for (const r of revisions) {
      expect(r).toMatchObject({ slug: r.entry_id, status: "published", published_at: at, unpublish_at: "2027-01-01T00:00:00.000Z", authored_by: "u_b", replaced_by: null });
      expect(r.id).toMatch(/^r_[0-9a-f]{12}$/);
      expect(r.replaced_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
    expect(new Set(revisions.map((r) => r.id)).size).toBe(3);
    expect((await env.DB.prepare("SELECT updated_at, updated_by, deleted_at IS NOT NULL AS trashed FROM entries WHERE id IN ('e_1','e_2') ORDER BY id").all()).results)
      .toEqual([{ updated_at: at, updated_by: "u_b", trashed: 0 }, { updated_at: at, updated_by: "u_b", trashed: 1 }]);
  });

  it("schema 14 leaves a list value that is not an array and a clean database alone", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0012_v14.sql" && m.name !== "0013_v15.sql" && m.name !== "0014_v16.sql" && m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    const at = "2026-12-01T00:00:00.000Z";
    await env.DB.prepare("INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c_a','a','list',1,?,?,?)")
      .bind(JSON.stringify([{ name: "items", type: "list", fields: [{ name: "sku", type: "text" }] }, { name: "note", type: "text" }]), at, at).run();
    const data = '{"items":"not a list","note":null}';
    await env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) VALUES ('e_a','c_a','draft',?,?,?)").bind(data, at, at).run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    expect(await env.DB.prepare("SELECT data FROM entries WHERE id = 'e_a'").first()).toEqual({ data });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions").first<{ n: number }>())!.n).toBe(0);
  });

  it("schema 14 → 15 adds message to the log and to revisions, gives media rows their file's collection ('' for a gone file) and indexes the log by collection and its public-file rows", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0013_v15.sql" && m.name !== "0014_v16.sql" && m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("14");
    const at = "2026-12-01T00:00:00.000Z";
    const media = (id: string, collection: string | null, trashed: boolean) =>
      env.DB.prepare(
        "INSERT INTO media (id, filename, mime_type, size, created_at, collection, deleted_at) VALUES (?, 'f.png', 'image/png', 1, ?, ?, ?)",
      ).bind(id, at, collection, trashed ? at : null);
    const log = (id: number, targetType: string, targetId: string, collection: string | null) =>
      env.DB.prepare(
        "INSERT INTO activity (id, at, action, target_type, target_id, collection) VALUES (?, ?, 'x.y', ?, ?, ?)",
      ).bind(id, at, targetType, targetId, collection);
    await env.DB.batch([
      media("m_priv", "secret", false), media("m_trashed", "secret", true), media("m_pub", null, false),
      log(1, "media", "m_priv", null), log(2, "media", "m_trashed", null), log(3, "media", "m_pub", null),
      log(4, "media", "m_gone", null), // its file is gone: unknown
      log(5, "media", "m_priv", "other"), // already has a collection: untouched
      log(6, "entry", "m_priv", null), log(7, "collection", "m_gone", null), log(8, "user", "m_gone", null), // not media rows
    ]);
    await env.DB.prepare("INSERT INTO entry_revisions (id, entry_id, status, data, replaced_at) VALUES ('r_1', 'e_1', 'draft', '{}', ?)").bind(at).run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    for (const table of ["activity", "entry_revisions"]) {
      expect((await env.DB.prepare(`SELECT name, type, "notnull", pk FROM pragma_table_info('${table}') WHERE name = 'message'`).all()).results)
        .toEqual([{ name: "message", type: "TEXT", notnull: 0, pk: 0 }]);
    }
    const rows = (await env.DB.prepare("SELECT id, collection, message FROM activity ORDER BY id").all<{ id: number; collection: string | null; message: string | null }>()).results;
    expect(rows.map((r) => [r.id, r.collection])).toEqual([[1, "secret"], [2, "secret"], [3, null], [4, ""], [5, "other"], [6, null], [7, null], [8, null]]);
    expect(rows.every((r) => r.message === null)).toBe(true);
    expect(await env.DB.prepare("SELECT message FROM entry_revisions WHERE id = 'r_1'").first()).toEqual({ message: null });
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('activity_collection')").all()).results).toEqual([{ name: "collection" }, { name: "at" }]);
    // Partial: only public files' rows (rows 3, 6 to 8 have no collection, but only row 3 is a media row).
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('activity_public_media')").all()).results).toEqual([{ name: "at" }]);
    expect((await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'activity_public_media'").first<{ sql: string }>())!.sql)
      .toBe("CREATE INDEX activity_public_media ON activity(at) WHERE target_type = 'media' AND collection IS NULL");
    expect((await env.DB.prepare("SELECT id FROM activity INDEXED BY activity_public_media WHERE target_type = 'media' AND collection IS NULL").all()).results)
      .toEqual([{ id: 3 }]);
  });

  it("schema 15 → 16 adds where_rule and refused_at to keys, NULL for every existing key (anywhere, never refused)", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0014_v16.sql" && m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("15");
    await oldOwner();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    expect((await env.DB.prepare(`SELECT name, type, "notnull", pk FROM pragma_table_info('keys') WHERE name IN ('where_rule', 'refused_at')`).all()).results)
      .toEqual([{ name: "where_rule", type: "TEXT", notnull: 0, pk: 0 }, { name: "refused_at", type: "TEXT", notnull: 0, pk: 0 }]);
    expect((await env.DB.prepare("SELECT where_rule, refused_at FROM keys").all()).results).toEqual([{ where_rule: null, refused_at: null }]);
    expect(schemaState({ tables: await tableNames(), version: (await schemaVersion()) ?? null })).toBe("current");
    // The owner key still works after the upgrade.
    expect((await resolveCaller(env, `Bearer ${KEY}`)).role).toBe("admin");
  });

  it("schema 16 → 17 adds ticket_hash and ticket_until to keys (NULL for every existing key) and a partial unique index on ticket_hash", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0015_v17.sql" && m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("16");
    await oldOwner();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    expect((await env.DB.prepare(`SELECT name, type, "notnull", pk FROM pragma_table_info('keys') WHERE name IN ('ticket_hash', 'ticket_until')`).all()).results)
      .toEqual([{ name: "ticket_hash", type: "TEXT", notnull: 0, pk: 0 }, { name: "ticket_until", type: "TEXT", notnull: 0, pk: 0 }]);
    expect((await env.DB.prepare("SELECT ticket_hash, ticket_until FROM keys").all()).results).toEqual([{ ticket_hash: null, ticket_until: null }]);
    const index = await env.DB.prepare("SELECT \"unique\", partial FROM pragma_index_list('keys') WHERE name = 'keys_ticket'").first();
    expect(index).toEqual({ unique: 1, partial: 1 });
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('keys_ticket')").all()).results).toEqual([{ name: "ticket_hash" }]);
    // Many keys without a ticket are fine (NULL is outside the index); the same ticket twice is not.
    const insert = (id: string, hash: string, ticket: string | null) =>
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at, ticket_hash) VALUES (?, 'u_owner', ?, 'p', ?, ?)").bind(id, hash, NOW, ticket).run();
    await insert("k_a", "h1", null);
    await insert("k_b", "h2", null);
    await insert("k_c", "h3", "t1");
    await expect(insert("k_d", "h4", "t1")).rejects.toThrow(/UNIQUE/);
    expect(await resolveCaller(env, `Bearer ${KEY}`).then((c) => c.role)).toBe("admin");
  });

  it("schema 17 → 18 gives a media item without a version row its version 1 at media/<id>, as the removed fallback described it", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0016_v18.sql" && m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("17");
    await oldOwner();
    // Written by a Worker older than 0.14.0 during the upgrade window: a media row (here at its version 1, and one that
    // says version 3) and no version row. The third item has its version rows and is left as it is.
    const media = (id: string, version: number, collection: string | null) =>
      env.DB.prepare(
        "INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at, created_by, collection, version) VALUES (?, 'a.png', 'image/png', 3, 1, 2, 'alt', ?, 'u_owner', ?, ?)",
      ).bind(id, NOW, collection, version).run();
    await media("m_000000000001", 1, null);
    await media("m_000000000002", 3, "inbox");
    await media("m_000000000003", 2, null);
    for (const v of [1, 2]) {
      await env.DB.prepare(
        "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by) VALUES ('m_000000000003', ?, ?, 'b.png', 'image/png', 5, 1, 1, 't', 'u_owner')",
      ).bind(v, `media-v/m_000000000003/t${v}`).run();
    }
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await schemaVersion()).toBe("20");
    const rows = (await env.DB.prepare(
      "SELECT media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by, md5 FROM media_versions ORDER BY media_id, version",
    ).all()).results;
    expect(rows).toEqual([
      { media_id: "m_000000000001", version: 1, r2_key: "media/m_000000000001", filename: "a.png", mime_type: "image/png", size: 3, width: 1, height: 2, created_at: NOW, created_by: null, md5: null },
      { media_id: "m_000000000002", version: 3, r2_key: "media/m_000000000002", filename: "a.png", mime_type: "image/png", size: 3, width: 1, height: 2, created_at: NOW, created_by: null, md5: null },
      { media_id: "m_000000000003", version: 1, r2_key: "media-v/m_000000000003/t1", filename: "b.png", mime_type: "image/png", size: 5, width: 1, height: 1, created_at: "t", created_by: "u_owner", md5: null },
      { media_id: "m_000000000003", version: 2, r2_key: "media-v/m_000000000003/t2", filename: "b.png", mime_type: "image/png", size: 5, width: 1, height: 1, created_at: "t", created_by: "u_owner", md5: null },
    ]);
    // Applied again (a second upgrade), it writes nothing.
    // (Its schema_version line is left out: 0017 has set 19 since.)
    for (const q of env.TEST_MIGRATIONS.find((m) => m.name === "0016_v18.sql")!.queries.filter((q) => !q.includes("schema_version"))) await env.DB.prepare(q).run();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions").first<{ n: number }>())!.n).toBe(4);
    expect(schemaState({ tables: await tableNames(), version: (await schemaVersion()) ?? null })).toBe("current");
  });

  it("schema 18 → 19 maps every user to its role table, keeps rowids, keys and the users list order", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("18");
    const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
    const user = (id: string, name: string, role: string, collections: string | null, day: number, removed: string | null = null) =>
      env.DB.prepare("INSERT INTO users (id, name, role, collections, created_at, removed_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, name, role, collections, at(day), removed);
    await env.DB.batch([
      user("u_owner", "owner", "admin", null, 1),
      user("u_mia", "mia", "manager", null, 2),
      user("u_ed", "ed", "editor", '["news","events"]', 2),
      user("u_form", "form", "submitter", '["inquiries"]', 3),
      user("u_web", "web", "reader", null, 4),
      user("u_gone", "gone", "contributor", '["news"]', 5, at(6)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_owner', 'u_owner', ?, ?, ?)").bind(await hashKey(KEY), KEY.slice(0, 16), at(1)),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at, limits) VALUES ('k_form', 'u_form', 'h_form', 'p_form', ?, '[{\"count\":5,\"per\":\"minute\"}]')").bind(at(3)),
    ]);
    const rowids = async () => (await env.DB.prepare("SELECT rowid, id FROM users ORDER BY rowid").all()).results;
    const order = async () => (await env.DB.prepare("SELECT id FROM users ORDER BY created_at DESC, rowid DESC").all()).results;
    const rowidsBefore = await rowids();
    const orderBefore = await order();
    const keysBefore = (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results;

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await schemaVersion()).toBe("20");
    expect((await env.DB.prepare("SELECT name FROM pragma_table_info('users')").all<{ name: string }>()).results.map((r) => r.name))
      .toEqual(["id", "name", "roles", "can_invite", "invited_by", "created_at", "removed_at"]);
    expect((await env.DB.prepare("SELECT id, roles, can_invite, invited_by FROM users ORDER BY rowid").all()).results).toEqual([
      { id: "u_owner", roles: '{"*":"admin"}', can_invite: 0, invited_by: null },
      { id: "u_mia", roles: '{"*":"manager"}', can_invite: 0, invited_by: null },
      { id: "u_ed", roles: '{"events":"editor","news":"editor"}', can_invite: 0, invited_by: null },
      { id: "u_form", roles: '{"inquiries":"submitter"}', can_invite: 0, invited_by: null },
      { id: "u_web", roles: '{"*":"reader"}', can_invite: 0, invited_by: null },
      { id: "u_gone", roles: '{"news":"contributor"}', can_invite: 0, invited_by: null },
    ]);
    expect(await rowids()).toEqual(rowidsBefore);
    expect(await order()).toEqual(orderBefore);
    expect((await env.DB.prepare("SELECT removed_at FROM users WHERE id = 'u_gone'").first())).toEqual({ removed_at: at(6) });
    // (schema 20 adds keys.roles: NULL, left out here; its own test reads it)
    expect(without((await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results, "roles")).toEqual(keysBefore);
    expect(await foreignKeyViolations()).toEqual([]);
    expect(await tableSql("keys")).toContain("REFERENCES users(id)");
    await expect(orphanKey()).rejects.toThrow(/FOREIGN KEY/);
    expect((await env.DB.prepare("SELECT name FROM pragma_index_info('users_invited_by')").all()).results).toEqual([{ name: "invited_by" }]);
    const insert = (roles: string) => env.DB.prepare("INSERT INTO users (id, name, roles, created_at) VALUES ('u_x', 'x', ?, 't')").bind(roles).run();
    await expect(insert("[]")).rejects.toThrow(/CHECK/);
    await expect(insert("x")).rejects.toThrow(/CHECK/);
    expect(await resolveCaller(env, "Bearer " + KEY)).toEqual({ role: "admin", user: { id: "u_owner", name: "owner" } });
  });

  it("a failing 0017_v19.sql leaves the old users table", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0017_v19.sql" && m.name !== "0018_v20.sql"));
    await seedPeople();
    const before = await peopleRows();
    const v19 = env.TEST_MIGRATIONS.find((m) => m.name === "0017_v19.sql")!;

    await expect(env.DB.batch([...v19.queries, "INSERT INTO no_such_table VALUES (1)"].map((q) => env.DB.prepare(q)))).rejects.toThrow();

    expect(await tableSql("users")).toContain("collections");
    expect(await tableSql("users")).not.toContain("roles");
    expect(await peopleRows()).toEqual(before);
    expect(await schemaVersion()).toBe("18");
    expect(await foreignKeyViolations()).toEqual([]);
  });

  it("a v19 database becomes v20 with restricted 0, keys.roles NULL and the partial index", async () => {
    await dropEverything();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0018_v20.sql"));
    expect(await schemaVersion()).toBe("19");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, name, roles, created_at) VALUES ('u_owner', 'owner', '{\"*\":\"admin\"}', ?)").bind(NOW),
      env.DB.prepare("INSERT INTO users (id, name, roles, created_at) VALUES ('u_web', 'web', '{\"*\":\"reader\"}', ?)").bind(NOW),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_owner', 'u_owner', ?, ?, ?)").bind(await hashKey(KEY), KEY.slice(0, 16), NOW),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at, parent_key_id) VALUES ('k_child', 'u_owner', ?, ?, ?, 'k_owner')").bind(await hashKey(KEY2), KEY2.slice(0, 16), NOW),
      env.DB.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at, ticket_hash, ticket_until) VALUES ('k_invite', 'u_web', 'h_ticket', 'fcmsi_', ?, 't', ?)").bind(NOW, "2027-01-01T00:00:00.000Z"),
      env.DB.prepare("INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c_news', 'news', 'list', 1, '[]', ?, ?)").bind(NOW, NOW),
      env.DB.prepare("INSERT INTO collections (id, name, kind, public, fields, created_at, updated_at) VALUES ('c_hr', 'hr-files', 'list', 0, '[]', ?, ?)").bind(NOW, NOW),
    ]);
    // The key statement reads keys.roles and collections.restricted, so authentication is checked after the migration only.
    const rowBefore = (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results;

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    expect(await schemaVersion()).toBe("20");
    expect((await env.DB.prepare("SELECT restricted FROM collections").all()).results).toEqual([{ restricted: 0 }, { restricted: 0 }]);
    expect((await env.DB.prepare("SELECT roles FROM keys").all()).results).toEqual([{ roles: null }, { roles: null }, { roles: null }]);
    const names = async (table: string) => (await env.DB.prepare(`SELECT name, type, "notnull" FROM pragma_table_info('${table}') WHERE name IN ('restricted', 'roles')`).all()).results;
    expect(await names("collections")).toEqual([{ name: "restricted", type: "INTEGER", notnull: 1 }]);
    expect(await names("keys")).toEqual([{ name: "roles", type: "TEXT", notnull: 0 }]);
    const index = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'collections_restricted'").first<{ sql: string }>();
    expect(index?.sql).toContain("WHERE restricted = 1 AND deleted_at IS NULL");
    // Every key row keeps its other columns; every existing key still authenticates as its user.
    const rowAfter = (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results.map(({ roles: _roles, ...r }) => r);
    expect(rowAfter).toEqual(rowBefore);
    const owner = { role: "admin", user: { id: "u_owner", name: "owner" } };
    expect(await resolveCaller(env, `Bearer ${KEY}`)).toEqual(owner);
    expect(await resolveCaller(env, `Bearer ${KEY2}`)).toEqual(owner);
    // The column checks: restricted is 0 or 1; roles is NULL or a JSON object.
    await expect(env.DB.prepare("UPDATE collections SET restricted = 2").run()).rejects.toThrow(/CHECK/);
    await expect(env.DB.prepare("UPDATE keys SET roles = '[]'").run()).rejects.toThrow(/CHECK/);
    await expect(env.DB.prepare("UPDATE keys SET roles = 'x'").run()).rejects.toThrow(/CHECK/);
    await env.DB.prepare("UPDATE keys SET roles = '{\"news\":\"reader\"}' WHERE id = 'k_child'").run();
    expect(schemaState({ tables: await tableNames(), version: (await schemaVersion()) ?? null })).toBe("current");
  });

  it("schemaState: no entries table is new, 20 is current, 3 to 19 are upgradable, a higher integer is newer, 1, 2 and anything else are a mismatch", () => {
    expect(SCHEMA_VERSION).toBe(20);
    expect(schemaState({ tables: ["entries", "settings"], version: "20" })).toBe("current");
    for (let v = 3; v <= 19; v++) expect(schemaState({ tables: ["entries", "settings"], version: String(v) })).toBe("upgradable");
    expect(schemaState({ tables: [], version: null })).toBe("new");
    expect(schemaState({ tables: ["settings"], version: "1" })).toBe("new");
    expect(schemaState({ tables: ["entries", "settings"], version: "21" })).toBe("newer");
    expect(schemaState({ tables: ["entries", "settings"], version: "22" })).toBe("newer");
    for (const v of ["1", "2", "x", "0", "1.5", null]) expect(schemaState({ tables: ["entries", "settings"], version: v })).toBe("mismatch");
    expect(schemaState({ tables: ["entries", "api_keys", "settings"], version: null })).toBe("mismatch"); // a 0.3.x site
  });
});

describe("bootstrapSql", () => {
  it("bootstrap twice keeps one owner and one key", async () => {
    await env.DB.exec(await bootstrapSql(KEY, NOW));
    await env.DB.exec(await bootstrapSql(KEY, NOW));
    expect((await env.DB.prepare("SELECT id, name, roles, can_invite, invited_by, created_at, removed_at FROM users").all()).results).toEqual([
      { id: "u_owner", name: "owner", roles: '{"*":"admin"}', can_invite: 0, invited_by: null, created_at: NOW, removed_at: null },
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
    await env.DB.prepare(`INSERT INTO users (id, name, roles, created_at) VALUES ('u_other', 'Owner', '{"*":"reader"}', ?)`).bind(NOW).run();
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
