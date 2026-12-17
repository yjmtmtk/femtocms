import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ENTRY_TITLE_SQL, entryAction, LABEL_MAX, logRows, logSelect } from "../src/core/activity";
import type { Ctx } from "../src/core/context";
import { entryTitle } from "../src/core/revisions";
import type { FieldDef } from "../src/core/types";
import { seedUser, userCtx } from "./fixtures/users";

const NOW = "2026-12-17T00:00:00.000Z";
const editor = (): Ctx => ({ ...userCtx("editor", "u_ed", "ed"), key: { id: "k_1", connection: "claude.ai" }, now: () => new Date(NOW) });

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
    ];
    for (const [id, collection, data, slug] of entries) {
      await env.DB.prepare("INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?)")
        .bind(id, collection, slug, JSON.stringify(data), NOW, NOW).run();
      const fields = collections.find(([c]) => c === collection)![1];
      const row = await env.DB.prepare(`SELECT ${ENTRY_TITLE_SQL} AS t FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id = ?`)
        .bind(id).first<{ t: string }>();
      expect(row, id).toEqual({ t: entryTitle(fields, data, slug, id).slice(0, LABEL_MAX) });
    }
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
