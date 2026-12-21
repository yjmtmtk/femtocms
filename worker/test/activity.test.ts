import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ACTIONS, ENTRY_TITLE_SQL, entryAction, LABEL_MAX, listActivity, logRows, logSelect, type ActivityAfterPage, type ActivityItem, type ActivityParams,
  type ActivityRow,
} from "../src/core/activity";
import { createCollection } from "../src/core/collections";
import { createCtx, type CallerKey, type Ctx } from "../src/core/context";
import { createEntry, publishEntry } from "../src/core/entries";
import { createKey, issueChildKey } from "../src/core/keys";
import { uploadMedia } from "../src/core/media";
import { entryTitle } from "../src/core/revisions";
import { emptyTrash, trashCollection, trashEntry } from "../src/core/trash";
import type { FieldDef } from "../src/core/types";
import { addUser } from "../src/core/users";
import { OWNER_KEY, api, json, withOwner } from "./fixtures/http";
import { fixtures } from "./fixtures/images";
import { paidEnv } from "./fixtures/plan";
import { childKey, ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

const NOW = "2026-12-17T00:00:00.000Z";
const editor = (): Ctx => ({ ...userCtx("editor", "u_ed", "ed"), key: testKey("k_1", "claude.ai"), now: () => new Date(NOW) });

const rows = async () =>
  (await env.DB.prepare(
    "SELECT at, user_id, user_name, key_id, connection, action, target_type, target_id, collection, label, detail FROM activity ORDER BY id",
  ).all()).results;
const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM activity").first<{ n: number }>())!.n;

describe("activity writers", () => {
  it("logRows writes the caller, the key and the rows", async () => {
    const ctx = editor();
    await ctx.db.batch(logRows(ctx, [
      { action: "entry.update", targetType: "entry", targetId: "e_1", collection: "news", label: "Hello", detail: { a: 1 } },
      { action: "site.reset", targetType: "site", targetId: null },
    ]));
    const caller = { at: NOW, user_id: "u_ed", user_name: "ed", key_id: "k_1", connection: "claude.ai" };
    expect(await rows()).toEqual([
      { ...caller, action: "entry.update", target_type: "entry", target_id: "e_1", collection: "news", label: "Hello", detail: '{"a":1}' },
      { ...caller, action: "site.reset", target_type: "site", target_id: null, collection: null, label: null, detail: null },
    ]);

    // A context without a key (internal contexts) logs NULL for it.
    await env.DB.exec("DELETE FROM activity");
    const keyless: Ctx = { ...userCtx("admin", "u_owner", "owner"), now: () => new Date(NOW) };
    await keyless.db.batch(logRows(keyless, [{ action: "webhook.clear", targetType: "site", targetId: null }]));
    expect(await rows()).toEqual([
      { at: NOW, user_id: "u_owner", user_name: "owner", key_id: null, connection: null, action: "webhook.clear", target_type: "site", target_id: null, collection: null, label: null, detail: null },
    ]);

    expect(logRows(ctx, [])).toEqual([]);
  });

  it("logRows and logSelect store ctx.message on every row, NULL without one", async () => {
    const ctx: Ctx = { ...editor(), message: "why" };
    await seedUser("u_ed", "ed", "editor");
    await ctx.db.batch([
      ...logRows(ctx, [{ action: "site.reset", targetType: "site", targetId: null }, { action: "site.import", targetType: "site", targetId: null }]),
      ...logSelect(ctx, "SELECT 'user.add', 'user', id, NULL, name, NULL FROM users WHERE id = ?", ["u_ed"]),
    ]);
    const plain = editor();
    await plain.db.batch(logRows(plain, [{ action: "webhook.clear", targetType: "site", targetId: null }]));
    expect((await env.DB.prepare("SELECT action, message FROM activity ORDER BY id").all()).results).toEqual([
      { action: "site.reset", message: "why" }, { action: "site.import", message: "why" }, { action: "user.add", message: "why" },
      { action: "webhook.clear", message: null },
    ]);
  });

  it("when changes() = 1 follows the write before it", async () => {
    const ctx = editor();
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('x', 'a')").run();
    const three = (["user.add", "user.update", "user.remove"] as const).map((action) => ({ action, targetType: "user" as const, targetId: "u_1" }));
    const update = (key: string) => ctx.db.prepare("UPDATE settings SET value = 'b' WHERE key = ?").bind(key);

    await ctx.db.batch([update("x"), ...logRows(ctx, three, { when: "changes() = 1" })]);
    expect(await count()).toBe(3);

    await ctx.db.batch([update("nothing"), ...logRows(ctx, three, { when: "changes() = 1" })]);
    expect(await count()).toBe(3);
  });

  it("logSelect takes its rows from SQL", async () => {
    await seedUser("u_ed", "ed", "editor");
    const ctx = editor();
    await ctx.db.batch(logSelect(ctx, "SELECT 'user.add', 'user', id, NULL, name, NULL FROM users WHERE id = ?", ["u_ed"]));
    expect(await rows()).toEqual([
      { at: NOW, user_id: "u_ed", user_name: "ed", key_id: "k_1", connection: "claude.ai", action: "user.add", target_type: "user", target_id: "u_ed", collection: null, label: "ed", detail: null },
    ]);
  });

  it("retention removes rows older than 365 days, 500 at a time", async () => {
    const old = "2025-12-16T23:59:59.999Z";
    const boundary = "2025-12-17T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO activity (at, action, target_type) SELECT ?, 'site.reset', 'site' FROM json_each(?)",
    ).bind(old, JSON.stringify(Array.from({ length: 600 }, () => 0))).run();
    await env.DB.prepare("INSERT INTO activity (at, action, target_type) VALUES (?, 'site.import', 'site')").bind(boundary).run();
    const ctx = editor();
    const log = () => ctx.db.batch(logRows(ctx, [{ action: "webhook.clear", targetType: "site", targetId: null }]));
    const ats = async () =>
      (await env.DB.prepare("SELECT at, COUNT(*) AS n FROM activity GROUP BY at ORDER BY at").all()).results;

    await log();
    expect(await ats()).toEqual([{ at: old, n: 100 }, { at: boundary, n: 1 }, { at: NOW, n: 1 }]);
    await log();
    expect(await ats()).toEqual([{ at: boundary, n: 1 }, { at: NOW, n: 2 }]);
  });

  it("ENTRY_TITLE_SQL agrees with entryTitle", async () => {
    const collections: [string, FieldDef[]][] = [
      ["c_title", [{ name: "title", type: "text" }]],
      ["c_second", [{ name: "n", type: "number" }, { name: "name", type: "text" }]],
      ["c_sku", [{ name: "sku", type: "text" }, { name: "title", type: "text" }]],
      ["c_none", []],
    ];
    for (const [id, fields] of collections) {
      await env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES (?, ?, 'list', ?, ?, ?)")
        .bind(id, id.slice(2), JSON.stringify(fields), NOW, NOW).run();
    }
    const entries: [string, string, Record<string, unknown>, string | null][] = [
      ["e_1", "c_title", { title: "Hi" }, "hi"],
      ["e_2", "c_title", { title: "" }, "empty"],
      ["e_3", "c_title", {}, "s"],
      ["e_4", "c_title", {}, null],
      ["e_5", "c_second", { n: 1, name: "x" }, null],
      ["e_6", "c_title", { title: 5 }, null],
      ["e_7", "c_none", { title: "Hi" }, "none"],
      ["e_8", "c_second", { n: 1, name: "" }, null],
      ["e_9", "c_title", { title: "あ".repeat(100) + "x".repeat(200) }, null],
      ["e_10", "c_sku", { sku: "A-1", title: "Blue shirt" }, "blue"],
      ["e_11", "c_sku", { sku: "A-2" }, "a-2"],
      ["e_12", "c_sku", { sku: "A-3" }, null],
    ];
    for (const [id, collection, data, slug] of entries) {
      await env.DB.prepare("INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?)")
        .bind(id, collection, slug, JSON.stringify(data), NOW, NOW).run();
      const row = await env.DB.prepare(`SELECT ${ENTRY_TITLE_SQL} AS t FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id = ?`)
        .bind(id).first<{ t: string }>();
      expect(row, id).toEqual({ t: entryTitle(data, slug, id).slice(0, LABEL_MAX) });
    }
    // `title` wins over an earlier text field; without it the slug, then the id (never `sku`).
    const labels = (await env.DB.prepare(`SELECT e.id AS id, ${ENTRY_TITLE_SQL} AS t FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id IN ('e_10', 'e_11', 'e_12') ORDER BY e.id`).all()).results;
    expect(labels).toEqual([{ id: "e_10", t: "Blue shirt" }, { id: "e_11", t: "a-2" }, { id: "e_12", t: "e_12" }]);
    // A 300-character title gives its first 200 characters.
    expect(LABEL_MAX).toBe(200);
    const long = await env.DB.prepare(`SELECT ${ENTRY_TITLE_SQL} AS t FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id = 'e_9'`)
      .first<{ t: string }>();
    expect(long!.t).toBe("あ".repeat(100) + "x".repeat(100));
  });

  it("labels are cut to LABEL_MAX characters, never in the middle of a surrogate pair", async () => {
    const ctx = editor();
    const row = (label: string) => ({ action: "entry.update" as const, targetType: "entry" as const, targetId: "e_1", label });
    // 199 characters then an emoji (a surrogate pair) across the cut: the half pair is dropped.
    await ctx.db.batch(logRows(ctx, [row("x".repeat(300)), row("y".repeat(199) + "😀" + "z".repeat(50)), row("short")]));
    const labels = (await rows()).map((r) => r.label as string);
    expect(labels).toEqual(["x".repeat(200), "y".repeat(199), "short"]);
  });

  it("entryAction: no row before is a create, a status change a publish or unpublish, anything else an update", () => {
    const draft = { status: "draft" as const };
    const published = { status: "published" as const };
    expect(entryAction(null, draft)).toBe("entry.create");
    expect(entryAction(null, published)).toBe("entry.create");
    expect(entryAction(draft, published)).toBe("entry.publish");
    expect(entryAction(published, draft)).toBe("entry.unpublish");
    expect(entryAction(draft, draft)).toBe("entry.update");
    expect(entryAction(published, published)).toBe("entry.update");
  });
});

describe("reading the log", () => {
  /** `ctx` acting at `at` with `key`. */
  const as = (ctx: Ctx, at: string, key: CallerKey | null = null): Ctx => ({ ...ctx, key, now: () => new Date(at) });
  const log = (ctx: Ctx, ...rows: ActivityRow[]) => ctx.db.batch(logRows(ctx, rows));
  const owner = () => createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" });
  const mia = () => userCtx("manager", "u_mia", "mia");
  const ed = () => userCtx("editor", "u_ed", "ed");
  const read = (params: ActivityParams = {}, ctx: Ctx = owner()) => listActivity(ctx, params);
  const actions = async (params: ActivityParams, ctx?: Ctx) => (await read(params, ctx)).items.map((i) => i.action);

  it("newest first, paged", async () => {
    await seedUser("u_ed", "ed", "editor");
    const k = testKey("k_1", "claude.ai");
    await log(as(ed(), "2026-12-17T01:00:00.000Z", k), { action: "entry.create", targetType: "entry", targetId: "e_1", collection: "news", label: "Hello" });
    await log(as(ed(), "2026-12-17T02:00:00.000Z", k), { action: "entry.update", targetType: "entry", targetId: "e_1", collection: "news", label: "Hello", detail: { a: 1 } });
    await log(as(ed(), "2026-12-17T02:00:00.000Z", k), { action: "entry.publish", targetType: "entry", targetId: "e_1", collection: "news", label: "Hello" });

    const first = await read({ limit: 2 });
    expect(first).toMatchObject({ limit: 2, offset: 0, hasMore: true, nextOffset: 2 });
    // The same time: the later row first.
    expect(first.items).toEqual([
      {
        id: expect.any(Number), at: "2026-12-17T02:00:00.000Z", action: "entry.publish", targetType: "entry", targetId: "e_1",
        collection: "news", label: "Hello", user: "ed", userId: "u_ed", keyId: "k_1", connection: "claude.ai", message: null, detail: null,
      },
      {
        id: expect.any(Number), at: "2026-12-17T02:00:00.000Z", action: "entry.update", targetType: "entry", targetId: "e_1",
        collection: "news", label: "Hello", user: "ed", userId: "u_ed", keyId: "k_1", connection: "claude.ai", message: null, detail: { a: 1 },
      },
    ]);
    expect(first.items[0]!.id).toBeGreaterThan(first.items[1]!.id);

    const last = await read({ limit: 2, offset: 2 });
    expect(last).toEqual({ limit: 2, offset: 2, hasMore: false, items: [expect.objectContaining({ action: "entry.create", at: "2026-12-17T01:00:00.000Z" })] });
    expect("nextOffset" in last).toBe(false);

    // A row without a user, key or target holds null there.
    await log(as(createCtx(env, ORIGIN, "admin"), "2026-12-18T00:00:00.000Z"), { action: "site.reset", targetType: "site", targetId: null });
    expect((await read({ limit: 1 })).items[0]).toEqual({
      id: expect.any(Number), at: "2026-12-18T00:00:00.000Z", action: "site.reset", targetType: "site", targetId: null,
      collection: null, label: null, user: null, userId: null, keyId: null, connection: null, message: null, detail: null,
    });
  });

  it("filters", async () => {
    await seedUser("u_ed", "ed", "editor");
    await seedUser("u_mia", "mia", "manager");
    await seedUser("u_gone", "gone", "editor");
    await env.DB.prepare("UPDATE users SET removed_at = '2026-12-17T13:00:00.000Z' WHERE id = 'u_gone'").run();
    const gone = userCtx("editor", "u_gone", "gone");
    await log(as(ed(), "2026-12-16T23:59:59.999Z"), { action: "entry.create", targetType: "entry", targetId: "e_1", collection: "news" });
    await log(as(mia(), "2026-12-17T00:00:00.000Z"), { action: "entry.publish", targetType: "entry", targetId: "e_1", collection: "news" });
    await log(as(gone, "2026-12-17T12:00:00.000Z"), { action: "collection.update", targetType: "collection", targetId: "c_1", collection: "pages" });
    await log(as(ed(), "2026-12-18T00:00:00.000Z"), { action: "user.add", targetType: "user", targetId: "u_x" });

    // since is inclusive, until exclusive; both are normalized to UTC.
    expect(await actions({ since: "2026-12-17T09:00:00+09:00" })).toEqual(["user.add", "collection.update", "entry.publish"]);
    expect(await actions({ since: "2026-12-17" })).toEqual(["user.add", "collection.update", "entry.publish"]); // a date alone is midnight UTC
    expect(await actions({ until: "2026-12-18T00:00:00Z" })).toEqual(["collection.update", "entry.publish", "entry.create"]);
    expect(await actions({ since: "2026-12-17T00:00:00.000Z", until: "2026-12-18T09:00:00+09:00" })).toEqual(["collection.update", "entry.publish"]);
    // user: a name in any case, or an id; a removed user too.
    expect(await actions({ user: "ED" })).toEqual(["user.add", "entry.create"]);
    expect(await actions({ user: "u_mia" })).toEqual(["entry.publish"]);
    expect(await actions({ user: "u_gone" })).toEqual(["collection.update"]);
    expect(await actions({ user: "gone" })).toEqual(["collection.update"]);
    // action: exact, or an area prefix.
    expect(await actions({ action: "entry.publish" })).toEqual(["entry.publish"]);
    expect(await actions({ action: "entry." })).toEqual(["entry.publish", "entry.create"]);
    expect(await actions({ action: "user." })).toEqual(["user.add"]);
    expect(await actions({ collection: "news" })).toEqual(["entry.publish", "entry.create"]);
    expect(await actions({ target: "e_1" })).toEqual(["entry.publish", "entry.create"]);
    expect(await actions({ target: "u_x" })).toEqual(["user.add"]);
    expect(await actions({ collection: "news", user: "mia", action: "entry." })).toEqual(["entry.publish"]);
  });

  it("mistaken filters are refused", async () => {
    await expect(read({ since: "yesterday" })).rejects.toMatchObject({ code: "bad_request", message: 'Invalid since (received "yesterday")' });
    await expect(read({ until: "" })).rejects.toMatchObject({ code: "bad_request", message: 'Invalid until (received "")' });
    // Date.parse reads these in its own way ("7" as July 2001); only ISO 8601 is taken.
    for (const value of ["7", "Dec 17", "12-17", "last 7", "2026-02-30", "2026-12-17T25:00"]) {
      await expect(read({ since: value }), value).rejects.toMatchObject({ code: "bad_request", message: `Invalid since (received "${value}")` });
      await expect(read({ until: value }), value).rejects.toMatchObject({ code: "bad_request", message: `Invalid until (received "${value}")` });
    }
    for (const action of ["entry.delete", "entry", "entry.%"]) {
      const err = await read({ action }).then(() => null, (e: unknown) => e as { code: string; message: string; hint: string });
      expect(err, action).toMatchObject({ code: "bad_request", message: `Unknown action "${action}"` });
      for (const known of [...ACTIONS, "entry.", "collection.", "media.", "trash.", "user.", "key.", "webhook.", "site."]) {
        expect(err!.hint, known).toContain(known);
      }
    }
    await expect(read({ user: "nobody" })).rejects.toMatchObject({ code: "not_found", message: 'User "nobody" not found' });
  });

  it("limit follows the plan", async () => {
    expect(await read()).toEqual({ items: [], limit: 50, offset: 0, hasMore: false });
    expect(await read({ limit: 5000 })).toMatchObject({ limit: 100 });
    expect(await read({ limit: 5000 }, { ...owner(), env: paidEnv() })).toMatchObject({ limit: 1000 });
    expect(await read({ limit: 0, offset: -3 })).toMatchObject({ limit: 1, offset: 0 });
  });

  it("visitors get 401; submitters 403; readers (their own rows) and every staff role read it", async () => {
    await expect(read({}, createCtx(env, ORIGIN, "public"))).rejects.toMatchObject({ code: "unauthorized", message: "Authentication required" });
    await expect(read({}, userCtx("reader", "u_x", "x"))).resolves.toMatchObject({ items: [] });
    await expect(read({}, userCtx("submitter", "u_x", "x", ["news"]))).rejects.toMatchObject({
      code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
      hint: "A submitter key can only create drafts in its collections (POST /api/<collection>).",
    });
    for (const role of ["contributor", "editor", "manager"] as const) {
      await expect(read({}, userCtx(role, "u_x", "x"))).resolves.toMatchObject({ items: [] });
    }
  });

  it("an empty collection filter is refused", async () => {
    for (const ctx of [owner(), ed()]) {
      await expect(read({ collection: "" }, ctx)).rejects.toMatchObject({
        code: "bad_request", message: 'Invalid collection (received "")', hint: "collection is a collection name, such as news.",
      });
    }
  });

  describe("contributors and editors see the rows of what they may read", () => {
    /**
     * One row of each kind, by the owner through a key, with a message, oldest first; a pre-0.31 '' media row in the middle.
     * Its collections exist ("*" reaches only those, live or trashed): news and pages live, secret in the trash.
     */
    const seed = async () => {
      await seedUser("u_owner", "owner", "admin");
      await env.DB.prepare(
        "INSERT INTO collections (id, name, kind, fields, created_at, updated_at, deleted_at) VALUES " +
          "('c_news', 'news', 'list', '[]', ?1, ?1, NULL), ('c_pages', 'pages', 'list', '[]', ?1, ?1, NULL), ('c_secret', 'secret', 'list', '[]', ?1, ?1, ?1)",
      ).bind("2026-12-01T00:00:00.000Z").run();
      const by = (at: string) => ({ ...as(owner(), at, testKey("k_own", "cli")), message: "why" });
      const rows: ActivityRow[] = [
        { action: "entry.create", targetType: "entry", targetId: "e_news", collection: "news" },
        { action: "entry.create", targetType: "entry", targetId: "e_secret", collection: "secret" },
        { action: "collection.update", targetType: "collection", targetId: "c_pages", collection: "pages" },
        { action: "media.update", targetType: "media", targetId: "m_pub", collection: null },
        { action: "media.copy", targetType: "media", targetId: "m_news", collection: "news" },
        { action: "media.trash", targetType: "media", targetId: "m_secret", collection: "secret" },
        { action: "media.delete", targetType: "media", targetId: "m_gone", collection: "" },
        { action: "user.add", targetType: "user", targetId: "u_new" },
        { action: "key.create", targetType: "key", targetId: "k_new" },
        { action: "webhook.set", targetType: "site", targetId: null },
        { action: "entry.trash", targetType: "entry", targetId: "e_news", collection: "news" },
        { action: "trash.empty", targetType: "entry", targetId: "e_news", collection: "news" },
      ];
      for (const [i, row] of rows.entries()) await log(by(`2026-12-17T${String(i).padStart(2, "0")}:00:00.000Z`), row);
    };
    const shown = async (ctx: Ctx, params: ActivityParams = {}) =>
      (await read(params, ctx)).items.map((i) => `${i.action} ${i.targetId} ${i.collection}`);

    it("unscoped: entry, collection and media rows, no people, key or site rows, no '' rows, no keyId or connection", async () => {
      await seed();
      expect(await shown(ed())).toEqual([
        "trash.empty e_news news", "entry.trash e_news news", "media.trash m_secret secret", "media.copy m_news news", "media.update m_pub null",
        "collection.update c_pages pages", "entry.create e_secret secret", "entry.create e_news news",
      ]);
      const [first] = (await read({}, ed())).items;
      expect(first).toMatchObject({ user: "owner", userId: "u_owner", keyId: null, connection: null, message: "why" });
      expect((await read({ limit: 3 }, ed()))).toMatchObject({ hasMore: true, nextOffset: 3 });
      // A contributor reads a row only when its target is readable (activity-own.test.ts): none of these entries and files exist.
      expect(await shown(userCtx("contributor", "u_co", "co"))).toEqual(["media.update m_pub null", "collection.update c_pages pages"]);
    });

    it('a "*" role reads no row of a collection that no longer exists, unless the user\'s or the key\'s own table names it', async () => {
      await seed();
      await log(as(owner(), "2026-12-18T00:00:00.000Z"), { action: "collection.create", targetType: "collection", targetId: "c_gone", collection: "gone" });
      const gone = async (ctx: Ctx) => (await shown(ctx)).filter((s) => s.endsWith(" gone"));
      for (const ctx of [ed(), userCtx("contributor", "u_co", "co")]) {
        expect(await gone(ctx)).toEqual([]);
        expect(await shown(ctx, { collection: "gone" })).toEqual([]);
        expect(await shown(ctx, { target: "c_gone" })).toEqual([]);
      }
      expect(await gone(userCtx({ "*": "editor", gone: "editor" }, "u_ed", "ed"))).toEqual(["collection.create c_gone gone"]);
      expect(await gone(userCtx({ "*": "contributor", gone: "contributor" }, "u_co", "co"))).toEqual(["collection.create c_gone gone"]);
      // A name in the key's own table is named too; a name the tables lower below contributor stays out.
      expect(await gone(userCtx({ "*": "editor" }, "u_ed", "ed", null, { keyRoles: { "*": "editor", gone: "editor" } }))).toEqual(["collection.create c_gone gone"]);
      expect(await gone(userCtx({ "*": "editor", gone: "reader" }, "u_ed", "ed"))).toEqual([]);
      for (const ctx of [userCtx({ gone: "editor" }, "u_ed", "ed"), mia(), owner()]) expect(await gone(ctx)).toEqual(["collection.create c_gone gone"]);
    });

    it("scoped: its collections' rows and public files, never another collection's private files", async () => {
      await seed();
      expect(await shown(userCtx("contributor", "u_co", "co", ["news", "nothing"]))).toEqual(["media.update m_pub null"]); // targets readable only
      for (const ctx of [userCtx("editor", "u_ed", "ed", ["news"]), userCtx("editor", "u_ed", "ed", ["news", "nothing"])]) {
        expect(await shown(ctx)).toEqual([
          "trash.empty e_news news", "entry.trash e_news news", "media.copy m_news news", "media.update m_pub null", "entry.create e_news news",
        ]);
        expect((await read({}, ctx)).items.every((i) => i.keyId === null && i.connection === null)).toBe(true);
        // A filter naming what is outside its rows is applied: an empty page, never a 403.
        expect(await shown(ctx, { collection: "secret" })).toEqual([]);
        expect(await shown(ctx, { target: "u_new" })).toEqual([]);
        expect(await shown(ctx, { target: "m_secret" })).toEqual([]);
        expect(await shown(ctx, { action: "user." })).toEqual([]);
        expect(await shown(ctx, { collection: "news", action: "entry." })).toEqual(["entry.trash e_news news", "entry.create e_news news"]);
        expect(await shown(ctx, { user: "owner", limit: 2 })).toEqual(["trash.empty e_news news", "entry.trash e_news news"]);
        await expect(read({ user: "nobody" }, ctx)).rejects.toMatchObject({ code: "not_found" });
        // Paging counts only its rows.
        expect(await read({ limit: 2, offset: 4 }, ctx)).toMatchObject({ hasMore: false, items: [expect.objectContaining({ action: "entry.create" })] });
      }
    });

    it("managers and admins see every row; a '' row shows collection null", async () => {
      await seed();
      // A key row whose key is not found is out of a manager's reach (today's rule), so a manager sees 11.
      for (const [ctx, n] of [[mia(), 11], [owner(), 12], [{ ...owner(), key: childKey("k_app", "k_own") }, 11]] as const) {
        const items = (await read({}, ctx)).items;
        expect(items).toHaveLength(n);
        expect(items.find((i) => i.targetId === "m_gone")).toMatchObject({ action: "media.delete", collection: null });
        expect(items.find((i) => i.targetId === "u_new")).toMatchObject({ action: "user.add" });
      }
      expect((await read({ target: "m_gone" }, owner())).items[0]).toMatchObject({ collection: null, keyId: "k_own", connection: "cli" });
      expect((await read({ target: "m_gone" }, mia())).items[0]).toMatchObject({ collection: null, keyId: null, connection: null });
    });
  });

  it("a manager sees every row but not admins' keys or connections", async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
    await seedUser("u_rita", "rita", "reader");
    await seedUser("u_ed", "ed", "editor");
    const ownerKey = (await createKey(owner(), "u_owner")).info;
    const ritaKey = (await createKey(owner(), "u_rita")).info;
    const edKey = (await createKey(owner(), "u_ed")).info;
    await env.DB.exec("DELETE FROM activity");

    const byOwner = (at: string) => as(owner(), at, testKey("k_own", "cli"));
    const keyCreate = (k: typeof ownerKey): ActivityRow =>
      ({ action: "key.create", targetType: "key", targetId: k.id, label: k.prefix, detail: { user: k.user.name } });
    await log(byOwner("2026-12-17T01:00:00.000Z"), { action: "entry.publish", targetType: "entry", targetId: "e_1", collection: "news" });
    await log(as(mia(), "2026-12-17T02:00:00.000Z", testKey("k_mia", "claude.ai")), { action: "entry.update", targetType: "entry", targetId: "e_1", collection: "news" });
    await log(byOwner("2026-12-17T03:00:00.000Z"), keyCreate(ownerKey));
    await log(byOwner("2026-12-17T04:00:00.000Z"), keyCreate(ritaKey));
    await log(byOwner("2026-12-17T05:00:00.000Z"), keyCreate(edKey));

    const shown = async (ctx: Ctx) => (await read({}, ctx)).items.map((i) => [i.action, i.targetId, i.user, i.keyId, i.connection]);
    const limited = [
      ["key.create", edKey.id, "owner", null, null],
      ["entry.update", "e_1", "mia", "k_mia", "claude.ai"],
      ["entry.publish", "e_1", "owner", null, null],
    ];
    expect(await shown(mia())).toEqual(limited);
    // An admin on a child key (an app key or an own child key) reads as a manager, on every channel, and the rows about its own
    // keys (k_own is not one of them, so the row names no key); on its root key, everything.
    expect(await shown({ ...owner(), key: childKey("k_app", "k_own") })).toEqual([
      limited[0], ["key.create", ownerKey.id, "owner", null, null], ...limited.slice(1),
    ]);
    expect(await shown({ ...owner(), key: testKey("k_own", "cli") })).toEqual(await shown(owner()));
    expect(await shown(owner())).toEqual([
      ["key.create", edKey.id, "owner", "k_own", "cli"],
      ["key.create", ritaKey.id, "owner", "k_own", "cli"],
      ["key.create", ownerKey.id, "owner", "k_own", "cli"],
      ["entry.update", "e_1", "mia", "k_mia", "claude.ai"],
      ["entry.publish", "e_1", "owner", "k_own", "cli"],
    ]);
    // Filters and paging count only the rows a manager sees.
    expect(await read({ action: "key.", limit: 1 }, mia())).toMatchObject({ items: [{ targetId: edKey.id }], hasMore: false });
  });

  describe("reading after a row id", () => {
    const readAfter = async (params: ActivityParams, ctx: Ctx = owner()) => (await read(params, ctx)) as ActivityAfterPage;
    const site = (ctx: Ctx, n: number) =>
      log(ctx, ...Array.from({ length: n }, (): ActivityRow => ({ action: "webhook.clear", targetType: "site", targetId: null })));
    const ids = async () => (await env.DB.prepare("SELECT id FROM activity ORDER BY id").all<{ id: number }>()).results.map((r) => r.id);

    it("after mode answers oldest first with exactly items, limit, after, nextAfter, hasMore", async () => {
      await site(as(owner(), "2026-12-17T01:00:00.000Z"), 1);
      await site(as(owner(), "2026-12-17T02:00:00.000Z"), 1);
      await site(as(owner(), "2026-12-17T03:00:00.000Z"), 1);
      const all = await ids();
      const r = await readAfter({ after: 0 });
      expect(Object.keys(r).sort()).toEqual(["after", "hasMore", "items", "limit", "nextAfter"]);
      expect(r.items.map((i) => i.id)).toEqual(all);
      expect(r).toMatchObject({ limit: 50, after: 0, nextAfter: all[2], hasMore: false });
      // Each item is the same as the newest-first log shows it.
      expect(r.items).toEqual((await read({})).items.reverse());
    });

    it("a filled page continues at its last row", async () => {
      await site(as(owner(), NOW), 5);
      const all = await ids();
      const first = await readAfter({ after: 0, limit: 2 });
      expect(first.items.map((i) => i.id)).toEqual(all.slice(0, 2));
      expect(first).toMatchObject({ nextAfter: all[1], hasMore: true });
      const seen = [...first.items.map((i) => i.id)];
      let page = first;
      while (page.hasMore) {
        page = await readAfter({ after: page.nextAfter, limit: 2 });
        seen.push(...page.items.map((i) => i.id));
      }
      expect(seen).toEqual(all);
      expect(page).toMatchObject({ nextAfter: all[4], hasMore: false });
      // A page that fills up exactly on the newest row has nothing more.
      expect(await readAfter({ after: all[2]!, limit: 2 })).toMatchObject({ items: [{ id: all[3] }, { id: all[4] }], nextAfter: all[4], hasMore: false });
    });

    it("after=0 on an empty log and after = the newest row give nothing; after beyond the newest row is refused", async () => {
      expect(await readAfter({ after: 0 })).toEqual({ items: [], limit: 50, after: 0, nextAfter: 0, hasMore: false });
      await expect(readAfter({ after: 1 })).rejects.toMatchObject({ code: "bad_request", message: "after 1 is past the newest row (none yet)" });
      await site(as(owner(), NOW), 3);
      const newest = (await ids()).at(-1)!;
      expect(await readAfter({ after: newest })).toEqual({ items: [], limit: 50, after: newest, nextAfter: newest, hasMore: false });
      await expect(readAfter({ after: 999999 })).rejects.toMatchObject({
        code: "bad_request",
        message: `after 999999 is past the newest row (${newest})`,
        hint: "The log was probably started again (a recreated site). Drop the kept value and start again: read without after and go on from the newest row's id, or use after=0.",
      });
    });

    it("rows written between looks appear once, ties in id order", async () => {
      await site(as(owner(), "2026-12-17T02:00:00.000Z"), 2);
      const first = await readAfter({ after: 0 });
      expect(first.items).toHaveLength(2);
      // Three more: two at the same time as the rows already read, one earlier than them.
      await site(as(owner(), "2026-12-17T02:00:00.000Z"), 1);
      await site(as(owner(), "2026-12-17T01:00:00.000Z"), 1);
      await site(as(owner(), "2026-12-17T02:00:00.000Z"), 1);
      const added = (await ids()).slice(2);
      const next = await readAfter({ after: first.nextAfter });
      expect(next.items.map((i) => [i.id, i.at])).toEqual([
        [added[0], "2026-12-17T02:00:00.000Z"], [added[1], "2026-12-17T01:00:00.000Z"], [added[2], "2026-12-17T02:00:00.000Z"],
      ]);
      expect(next).toMatchObject({ nextAfter: added[2], hasMore: false });
      expect(await readAfter({ after: next.nextAfter })).toMatchObject({ items: [], nextAfter: added[2], hasMore: false });
    });

    it("one look examines at most the window", async () => {
      await seedUser("u_rita", "rita", "reader");
      await site(as(owner(), NOW), 250); // rows a reader may not read
      await log(as(owner(), NOW), { action: "user.update", targetType: "user", targetId: "u_rita" });
      const all = await ids();
      const rita = userCtx("reader", "u_rita", "rita");
      const one = await readAfter({ after: 0 }, rita);
      expect(one).toMatchObject({ items: [], nextAfter: all[99], hasMore: true });
      const two = await readAfter({ after: one.nextAfter }, rita);
      expect(two).toMatchObject({ items: [], nextAfter: all[199], hasMore: true });
      const three = await readAfter({ after: two.nextAfter }, rita);
      expect(three).toMatchObject({ items: [{ id: all[250], action: "user.update", targetId: "u_rita" }], nextAfter: all[250], hasMore: false });
      // On Workers Paid the window is 1,000 rows: one look.
      expect(await readAfter({ after: 0 }, { ...rita, env: paidEnv() })).toMatchObject({
        items: [{ id: all[250] }], nextAfter: all[250], hasMore: false,
      });
    });

    it("after mode reads exactly what the newest-first log shows, for every kind of caller", { timeout: 180_000 }, async () => {
      // A clock that only moves forward: newest first is then id descending, and its reverse is the after order.
      let tick = Date.parse("2026-12-01T00:00:00.000Z");
      const clock = () => new Date((tick += 1000));
      const restricted = ["vault"];
      await seedUser("u_owner", "owner", "admin");
      await seedUser("u_mia", "mia", "manager");
      await seedUser("u_ed", "ed", { "*": "editor" });
      await seedUser("u_co", "co", { "*": "contributor" });
      await seedUser("u_mix", "mix", { news: "editor", inbox: "contributor" });
      await seedUser("u_sc", "sc", "editor", { collections: ["news"] });
      await seedUser("u_rita", "rita", "reader");
      await seedUser("u_dee", "dee", { news: "editor" }, { canInvite: true });
      const boot: Ctx = { ...owner(), now: clock };
      const keyOf = async (user: string) => (await createKey(boot, user)).info.id;
      const k = {
        owner: await keyOf("u_owner"), mia: await keyOf("u_mia"), ed: await keyOf("u_ed"), co: await keyOf("u_co"), mix: await keyOf("u_mix"),
        sc: await keyOf("u_sc"), rita: await keyOf("u_rita"), dee: await keyOf("u_dee"),
      };
      /** Contexts as authentication builds them, each on its own key. */
      const ctxs = {
        owner: { ...owner(), key: testKey(k.owner, "cli") },
        ownerChild: { ...owner(), key: childKey("k_app", k.owner) },
        mia: { ...userCtx("manager", "u_mia", "mia", null, { restricted }), key: testKey(k.mia, "claude.ai") },
        co: { ...userCtx({ "*": "contributor" }, "u_co", "co", null, { restricted }), key: testKey(k.co, "cli") },
        ed: { ...userCtx({ "*": "editor" }, "u_ed", "ed", null, { restricted }), key: testKey(k.ed, "cli") },
        mix: { ...userCtx({ news: "editor", inbox: "contributor" }, "u_mix", "mix", null, { restricted }), key: testKey(k.mix, "cli") },
        sc: { ...userCtx("editor", "u_sc", "sc", ["news"], { restricted }), key: testKey(k.sc, "cli") },
        rita: { ...userCtx("reader", "u_rita", "rita", null, { restricted }), key: testKey(k.rita, "cli") },
        dee: { ...userCtx({ news: "editor" }, "u_dee", "dee", null, { canInvite: true, restricted }), key: testKey(k.dee, "cli") },
      } satisfies Record<string, Ctx>;
      const by = <C extends Ctx>(ctx: C): C => ({ ...ctx, now: clock });
      const adm = by(ctxs.owner);
      let n = 0;
      const bytes = () => new Uint8Array([...fixtures.png, ...String(++n).split("").map(Number)]);
      const png = (ctx: Ctx, opts?: { private: string }) =>
        uploadMedia(by(ctx), { bytes: bytes(), filename: `f${n}.png`, mimeType: "image/png" }, opts);

      const title = [{ name: "title", type: "text" }];
      await createCollection(adm, { name: "news", fields: title });
      await createCollection(adm, { name: "pages", fields: title });
      await createCollection(adm, { name: "inbox", public: false, fields: title });
      await createCollection(adm, { name: "vault", restricted: true, fields: title });
      await createCollection(adm, { name: "old", fields: title });
      // A collection deleted for good, its rows left in the log.
      await createCollection(adm, { name: "gone", fields: title });
      await createEntry(adm, "gone", { data: { title: "g" }, status: "published" });
      await trashCollection(adm, "gone");
      await emptyTrash(adm);
      await createEntry(adm, "old", { data: { title: "o" }, status: "published" });
      // An invitee of the delegate, and an invitation for them.
      const { user: hana } = await addUser(by(ctxs.dee), { name: "hana", roles: { news: "contributor" } });
      await createKey(by(ctxs.dee), "hana", { invitation: true });
      await issueChildKey(adm, { parentKeyId: k.ed, clientId: "c", label: "app" });
      await issueChildKey(adm, { parentKeyId: k.owner, clientId: "c", label: "app" });

      let target = "";
      for (let i = 0; i < 26; i++) {
        await createEntry(adm, "news", { data: { title: `n${i}` }, status: "published" });
        const draft = await createEntry(by(ctxs.co), "news", { data: { title: `co${i}` } });
        if (i === 0) target = draft.id;
        if (i % 3 === 0) await publishEntry(by(ctxs.sc), "news", draft.id);
        const inbox = await createEntry(by(ctxs.mix), "inbox", { data: { title: `mx${i}` } });
        if (i % 4 === 1) await publishEntry(adm, "inbox", inbox.id);
        const page = await createEntry(by(ctxs.ed), "pages", { data: { title: `p${i}` } });
        await publishEntry(by(ctxs.ed), "pages", page.id);
        await createEntry(adm, "vault", { data: { title: `v${i}` }, status: i % 2 ? "published" : "draft" });
        await png(adm);
        await png(ctxs.mix, { private: "inbox" });
        if (i % 2 === 0) await png(adm, { private: "inbox" });
        if (i % 3 === 1) await png(ctxs.co);
        if (i % 5 === 2) await trashEntry(adm, "news", draft.id);
        if (i % 4 === 0) {
          await log(adm, { action: "user.update", targetType: "user", targetId: "u_rita" }, { action: "user.update", targetType: "user", targetId: hana.id });
          await log(by(ctxs.rita), { action: "key.update", targetType: "key", targetId: k.rita });
          await log(by(ctxs.mia), { action: "user.update", targetType: "user", targetId: "u_co" }, { action: "key.update", targetType: "key", targetId: k.owner });
          await log(adm, { action: "webhook.set", targetType: "site", targetId: null });
          await log(adm, { action: "media.delete", targetType: "media", targetId: `m_old${i}`, collection: "" });
          await log(adm, { action: "entry.update", targetType: "entry", targetId: `e_gone${i}`, collection: "gone" });
        }
        if (i === 13) await trashCollection(adm, "old");
      }
      const total = (await ids()).length;
      expect(total).toBeGreaterThanOrEqual(250);

      const filters: ActivityParams[] = [{}, { collection: "news" }, { action: "entry." }, { target }];
      const sizes = new Set<number>();
      for (const [name, ctx] of Object.entries(ctxs)) {
        for (const filter of filters) {
          const newestFirst = (await listActivity({ ...ctx, env: paidEnv() }, { ...filter, limit: 1000 })).items;
          expect(newestFirst.length, name).toBeLessThan(1000);
          const collected: ActivityItem[] = [];
          let after = 0;
          for (let pages = 0; ; pages++) {
            expect(pages, `${name} ${JSON.stringify(filter)}`).toBeLessThan(total);
            const page = (await listActivity(ctx, { ...filter, after, limit: 7 })) as ActivityAfterPage;
            expect(page.items.length).toBeLessThanOrEqual(7);
            expect(page.nextAfter).toBeGreaterThanOrEqual(after);
            collected.push(...page.items);
            after = page.nextAfter;
            if (!page.hasMore) break;
          }
          expect(collected, `${name} ${JSON.stringify(filter)}`).toEqual(newestFirst.reverse());
          if (Object.keys(filter).length === 0) sizes.add(collected.length);
        }
      }
      // The callers read different parts of the log: the test is not one view nine times.
      expect(sizes.size).toBeGreaterThanOrEqual(7);
    });

    it("after must be a non-negative whole number and never goes with offset", async () => {
      for (const [after, received] of [[-1, "-1"], [1.5, "1.5"], [NaN, "NaN"], [2 ** 53, "9007199254740992"]] as const) {
        await expect(read({ after }), received).rejects.toMatchObject({
          code: "bad_request", message: `Invalid after (received "${received}")`, hint: expect.stringContaining("nextAfter"),
        });
      }
      const err = await read({ after: 5, offset: 0 }).then(() => null, (e: unknown) => e as { code: string; message: string; hint: string });
      expect(err).toMatchObject({ code: "bad_request", message: "after and offset do not go together" });
      expect(err!.hint).toContain("nextAfter");
    });

    it("GET /api/activity takes after", async () => {
      await withOwner();
      const ok = await api("GET", "/api/activity?after=0", { key: OWNER_KEY });
      expect(ok.status).toBe(200);
      expect(await json(ok)).toEqual({ items: [], limit: 50, after: 0, nextAfter: 0, hasMore: false });
      for (const value of ["abc", "-1", "", "1.5", "%205", "9007199254740992", "1e3"]) {
        const res = await api("GET", `/api/activity?after=${value}`, { key: OWNER_KEY });
        expect(res.status, value).toBe(400);
        expect((await json(res)).error, value).toMatchObject({ code: "bad_request", message: `Invalid after (received "${decodeURIComponent(value)}")` });
      }
      const both = await api("GET", "/api/activity?after=1&offset=0", { key: OWNER_KEY });
      expect(both.status).toBe(400);
      expect((await json(both)).error).toEqual({
        code: "bad_request", message: "after and offset do not go together", hint: "after continues from nextAfter; drop offset.",
      });
    });
  });
});
