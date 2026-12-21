import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { listActivity, type ActivityParams } from "../src/core/activity";
import { createCtx, type Ctx } from "../src/core/context";
import { balanceAssertion, groupSumsSql, type Ledger, ledgerPageSql, wholeLedgerAssertion } from "../src/core/balance";
import { batchUniqueSql } from "../src/core/batch";
import { indexDdl } from "../src/core/indexes";
import { keyStatement } from "../src/core/key-auth";
import { mediaOpenSql } from "../src/core/media-access";
import { buildListQuery } from "../src/core/query";
import { changeSignature } from "../src/core/webhook";
import type { Collection } from "../src/core/types";
import { ORIGIN, userCtx } from "./fixtures/users";

// The query plans SQLite picks for the queries that read the most rows. D1 keeps no ANALYZE statistics, and neither does
// the local miniflare database, so the plans here are the plans D1 chooses. Row counts do not change them.

const NOW = "2026-12-16T00:00:00.000Z";
const CID = "c_posts0000001";

/** The `detail` lines of `EXPLAIN QUERY PLAN sql`, joined by "\n". */
async function planOf(sql: string, binds: unknown[]): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

/** What the public sees in one collection (visibleWhere for a public caller). Binds: collection id, now, now. */
const PUBLIC = "collection_id = ? AND deleted_at IS NULL AND status = 'published' AND published_at <= ? AND (unpublish_at IS NULL OR unpublish_at > ?)";
const DEFAULT_ORDER = "published_at DESC, created_at DESC, id ASC";

beforeEach(async () => {
  await env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES (?, 'posts', 'list', '[]', ?, ?)")
    .bind(CID, NOW, NOW).run();
  const entry = (id: string, status: string, published: string | null, deleted: string | null, unpublish: string | null) =>
    env.DB.prepare(
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, deleted_at, unpublish_at) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)",
    ).bind(id, CID, id, status, NOW, NOW, published, deleted, unpublish);
  await env.DB.batch([
    entry("e_000000000001", "published", "2026-12-01T00:00:00.000Z", null, null),
    entry("e_000000000002", "published", "2026-12-02T00:00:00.000Z", null, "2027-01-01T00:00:00.000Z"),
    entry("e_000000000003", "draft", null, null, null),
    entry("e_000000000004", "published", "2026-12-03T00:00:00.000Z", "2026-12-10T00:00:00.000Z", null),
    env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES ('m_000000000001', 'a.png', 'image/png', 1, ?)").bind(NOW),
  ]);
});

describe("query plans", () => {
  it("the key statement reads only the restricted collections, through collections_restricted", async () => {
    const sql = (keyStatement(env.DB, "h") as unknown as { statement: string }).statement;
    expect(sql).toContain("FROM collections WHERE restricted = 1)");
    const p = await planOf(sql, ["h"]);
    expect(p).toMatch(/SCAN collections USING (COVERING )?INDEX collections_restricted$/m);
  });

  it("the batch's unique check uses entries_unique_<f>", async () => {
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))").run();
    const p = await planOf(batchUniqueSql("sku"), [CID, JSON.stringify(["A-1", "B-2", 3])]);
    expect(p).toMatch(/USING INDEX entries_unique_sku/);
    expect(p).not.toMatch(/SCAN e\b/);
  });

  it("the balance check and read are answered from the balance index alone", async () => {
    const L: Ledger = { field: "qty", by: "item", min: 0, max: 30 };
    const ledger = (balance: object) =>
      JSON.stringify([{ name: "item", type: "reference", collection: "items" }, { name: "qty", type: "number", integer: true, balance }]);
    for (const ddl of indexDdl([{ k: "f", v: ledger({ by: "item", min: 0 }) }, { k: "f", v: ledger({ min: 0 }) }])) {
      await env.DB.prepare(ddl).run();
    }
    const byItem = /USING COVERING INDEX entries_balance_qty_0item/;
    const whole = /USING COVERING INDEX entries_balance_qty\b/;
    const plans = [
      ["groupSumsSql", await planOf(groupSumsSql(L), [CID, JSON.stringify(["e_a"])]), byItem],
      ["ledgerPageSql", await planOf(ledgerPageSql(L, 10, 0), [CID]), byItem],
      ["groupSumsSql without by", await planOf(groupSumsSql({ ...L, by: null }), [CID]), whole],
      ["ledgerPageSql without by", await planOf(ledgerPageSql({ ...L, by: null }, 10, 0), [CID]), whole],
    ] as const;
    for (const [label, p, index] of plans) {
      expect(p, `${label}\n${p}`).toMatch(index);
      expect(p, `${label}\n${p}`).not.toMatch(/SCAN e\b|SCAN entries|TEMP B-TREE/);
    }
    // The assertions run the same sums, and so read the same index.
    const sent = (s: D1PreparedStatement) => s as unknown as { statement: string; params: unknown[] };
    for (const s of [balanceAssertion(env.DB, CID, L, ["e_a"]), wholeLedgerAssertion(env.DB, CID, L)]) {
      const p = await planOf(sent(s).statement, sent(s).params);
      expect(p, p).toMatch(byItem);
      expect(p, p).not.toMatch(/SCAN e\b|SCAN entries/);
    }
  });

  it("public default order walks entries_recent without sorting", async () => {
    const p = await planOf(`SELECT * FROM entries WHERE ${PUBLIC} ORDER BY ${DEFAULT_ORDER} LIMIT 11`, [CID, NOW, NOW]);
    expect(p).toMatch(/USING INDEX entries_recent/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("public sort=-publishedAt walks entries_status without sorting", async () => {
    const p = await planOf(`SELECT * FROM entries WHERE ${PUBLIC} ORDER BY published_at DESC, id ASC LIMIT 11`, [CID, NOW, NOW]);
    expect(p).toMatch(/USING INDEX entries_status/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("staff status=all default order walks entries_recent", async () => {
    const p = await planOf(`SELECT * FROM entries WHERE collection_id = ? AND deleted_at IS NULL ORDER BY ${DEFAULT_ORDER} LIMIT 11`, [CID]);
    expect(p).toMatch(/USING INDEX entries_recent/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("staff drafts and pending use entries_status", async () => {
    // Planner remedy: by itself the default order lures the planner onto entries_recent, which walks every live entry of
    // the collection to find the drafts. A unary + on published_at takes that order off the indexes, so the status
    // equality wins and only the drafts are read (and sorted). sort=-publishedAt needs no remedy.
    const DRAFTS = "collection_id = ? AND deleted_at IS NULL AND status = ?";
    const PENDING = "collection_id = ? AND deleted_at IS NULL AND status = 'draft' AND review_requested_at IS NOT NULL";
    for (const [where, binds] of [[DRAFTS, [CID, "draft"]], [PENDING, [CID]]] as const) {
      expect(await planOf(`SELECT * FROM entries WHERE ${where} ORDER BY +published_at DESC, created_at DESC, id ASC LIMIT 11`, [...binds]))
        .toMatch(/USING INDEX entries_status \(collection_id=\? AND deleted_at=\? AND status=\?\)/);
      const byPublished = await planOf(`SELECT * FROM entries WHERE ${where} ORDER BY published_at DESC, id ASC LIMIT 11`, [...binds]);
      expect(byPublished).toMatch(/USING INDEX entries_status/);
      expect(byPublished).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("sort=-updatedAt stays inside the collection", async () => {
    const p = await planOf(`SELECT * FROM entries WHERE ${PUBLIC} ORDER BY updated_at DESC, id ASC LIMIT 11`, [CID, NOW, NOW]);
    expect(p).toMatch(/collection_id=\?/);
    expect(p).not.toMatch(/SCAN entries/);
  });

  it("a filter on unpublishAt stays inside the collection", async () => {
    const p = await planOf(`SELECT * FROM entries WHERE ${PUBLIC} AND unpublish_at > ? ORDER BY ${DEFAULT_ORDER} LIMIT 11`, [CID, NOW, NOW, NOW]);
    expect(p).toMatch(/collection_id=\?/);
    expect(p).not.toMatch(/SCAN entries/);
  });

  it("the sitemap query walks entries_recent", async () => {
    const p = await planOf(
      `SELECT id, slug, status, published_at, unpublish_at, created_at, updated_at FROM entries WHERE ${PUBLIC} ORDER BY ${DEFAULT_ORDER} LIMIT 50000`,
      [CID, NOW, NOW],
    );
    expect(p).toMatch(/USING INDEX entries_recent/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("trashed entries use entries_trashed", async () => {
    // trash.ts: ENTRY_SELECT, then the trash list's WHERE
    const p = await planOf(
      "SELECT e.id, e.slug, e.data, e.deleted_at, e.trashed_with, e.status, e.created_by, e.collection_id, " +
        "c.name AS cname, c.kind AS ckind, c.fields AS cfields, c.deleted_at AS c_deleted " +
        "FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.deleted_at IS NOT NULL AND e.trashed_with IS NULL",
      [],
    );
    expect(p).toMatch(/SEARCH e USING INDEX entries_trashed/);
  });

  it("the media list walks media_recent; media trash uses media_trashed", async () => {
    const list = await planOf("SELECT * FROM media WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 11 OFFSET 0", []);
    expect(list).toMatch(/USING INDEX media_recent/);
    expect(list).not.toMatch(/TEMP B-TREE/);
    const trash = await planOf("SELECT id, filename, deleted_at FROM media WHERE deleted_at IS NOT NULL", []);
    expect(trash).toMatch(/USING INDEX media_trashed/);
  });

  it("a contributor's media list makes the held list once (a list subquery, not a correlated one) and still walks media_recent", async () => {
    const ctx = userCtx({ "*": "reader", posts: "contributor" }, "u_c", "c");
    const open = mediaOpenSql(ctx, { many: true });
    const p = await planOf(
      `SELECT m.* FROM media m WHERE m.deleted_at IS NULL AND ${open.sql} ORDER BY m.created_at DESC, m.rowid DESC LIMIT 11 OFFSET 0`, open.binds,
    );
    expect(p).toMatch(/SCAN m USING INDEX media_recent/);
    expect(p).not.toMatch(/TEMP B-TREE(?! FOR json_group_array\(DISTINCT\))|CORRELATED LIST/); // only an entry past HELD_SPLIT_MAX dedupes its ids
    // The held list: collections, their entries (an index search), the items of each, then the media row by its id.
    expect(p).toMatch(/SEARCH c USING INDEX sqlite_autoindex_collections_2 \(name=\?\)\n(.*\n)*SEARCH e USING INDEX entries_\w+ \(collection_id=\? AND deleted_at=\?\)\n(.*\n)*SCAN j VIRTUAL TABLE INDEX \d+:\n(.*\n)*SEARCH m2 USING INDEX sqlite_autoindex_media_1 \(id=\?\)/);
    expect(p).toMatch(/SEARCH m3 USING INDEX media_collection/);
    // An entry past HELD_SPLIT_MAX only: its pieces, their items, the media row by its id (not every file of the collection).
    expect(p).toMatch(/CORRELATED SCALAR SUBQUERY \d+\n(.*\n)*SCAN p VIRTUAL TABLE INDEX \d+:\n(.*\n)*SCAN j4 VIRTUAL TABLE INDEX \d+:\n(.*\n)*SEARCH m4 USING INDEX sqlite_autoindex_media_1 \(id=\?\)/);
    expect(p).not.toMatch(/SEARCH m4 USING INDEX media_collection/);
    // One file (no `many`): heldBy, the per-row scan of the file's collection.
    const one = mediaOpenSql(ctx);
    expect(await planOf(`SELECT m.* FROM media m WHERE m.id = ? AND ${one.sql}`, ["m_000000000001", ...one.binds])).toMatch(/CORRELATED SCALAR SUBQUERY/);
  });

  it("the signature's parts are index reads", async () => {
    const updated = await planOf("SELECT MAX(updated_at) FROM entries WHERE collection_id = ?", [CID]);
    expect(updated).toMatch(/USING COVERING INDEX entries_updated/);
    const published = await planOf(
      "SELECT 1 FROM entries WHERE collection_id = ? AND deleted_at IS NULL AND status = 'published' AND published_at > ? AND published_at <= ? LIMIT 1",
      [CID, NOW, NOW],
    );
    expect(published).toMatch(/USING COVERING INDEX entries_status/);
    const unpublished = await planOf("SELECT 1 FROM entries WHERE unpublish_at > ? AND unpublish_at <= ? LIMIT 1", [NOW, NOW]);
    expect(unpublished).toMatch(/USING COVERING INDEX entries_unpublish/);
  });

  it("the changeSignature statement reads entries only through indexes", async () => {
    // The statement and binds changeSignature sends, caught on their way to D1.
    let sent: { sql: string; binds: unknown[] } | undefined;
    const db = new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            const stmt = t.prepare(sql);
            return new Proxy(stmt, {
              get(s, q) {
                if (q === "bind") return (...binds: unknown[]) => ((sent = { sql, binds }), s.bind(...binds));
                const v = Reflect.get(s, q) as unknown;
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await changeSignature({ ...createCtx(env, "", "public"), db }, "2026-12-15T00:00:00.000Z", NOW);
    const p = await planOf(sent!.sql, sent!.binds);
    expect(p).not.toMatch(/SCAN entries|SCAN e\b/);
    expect(p).toMatch(/entries_updated/);
    expect(p).toMatch(/entries_status/);
    expect(p).toMatch(/entries_unpublish/);
    expect(p, p).toMatch(/entries_updated \(collection_id=\? AND updated_at>\? AND updated_at<\?\)/);
  });

  it("the page statement is 0.18's", async () => {
    const collection: Collection = {
      id: CID, name: "posts", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
      fields: [{ name: "title", type: "text" }, { name: "category", type: "text" }], createdAt: NOW, updatedAt: NOW,
    };
    const cases: [string, "public" | "admin" | "contributor", Parameters<typeof buildListQuery>[1], string, boolean][] = [
      ["public default", "public", {}, "entries_recent", false],
      ["public sort=-publishedAt", "public", { sort: "-publishedAt" }, "entries_status", false],
      ["staff drafts", "admin", { status: "draft" }, "entries_status \\(collection_id=\\? AND deleted_at=\\? AND status=\\?\\)", true],
      // A contributor's drafts are its own: the same index, its creator checked on the few drafts it finds.
      ["contributor drafts", "contributor", { status: "draft" }, "entries_status \\(collection_id=\\? AND deleted_at=\\? AND status=\\?\\)", true],
      ["contributor all", "contributor", { status: "all" }, "entries_recent", false],
      ["public filtered", "public", { filter: { category: "x" } }, "entries_recent", false],
    ];
    for (const [label, role, params, index, sorts] of cases) {
      for (const limit of [10, 1000]) {
        for (const fields of [undefined, ["title"]]) {
          const q = buildListQuery(collection, { ...params, limit, fields }, { role, userId: role === "contributor" ? "u_co" : null }, NOW, 1000);
          const p = await planOf(q.sql, q.binds);
          expect(p, `${label} ${limit} ${fields}\n${p}`).toMatch(new RegExp(`USING INDEX ${index}`));
          // Drafts in the default order are sorted on purpose (only the few drafts are read), as before.
          if (!sorts) expect(p, `${label} ${limit}`).not.toMatch(/TEMP B-TREE/);
          expect(q.sql).toMatch(new RegExp(` LIMIT ${limit + 1} OFFSET 0$`));
        }
      }
    }
  });

  it("buildListQuery output plans like the pins", async () => {
    const collection: Collection = {
      id: CID, name: "posts", label: null, description: null, kind: "list", public: true, restricted: false, href: null, fields: [],
      createdAt: NOW, updatedAt: NOW,
    };
    const plan = async (params: Parameters<typeof buildListQuery>[1], role: "public" | "admin") => {
      const q = buildListQuery(collection, params, { role, userId: null }, NOW, 100);
      return planOf(q.sql, q.binds);
    };
    const cases: [string, string, "public" | "admin", Parameters<typeof buildListQuery>[1]][] = [
      ["public default", "entries_recent", "public", {}],
      ["public sort=-publishedAt", "entries_status", "public", { sort: "-publishedAt" }],
      ["staff status=all", "entries_recent", "admin", { status: "all" }],
      ["staff status=draft", "entries_status \\(collection_id=\\? AND deleted_at=\\? AND status=\\?\\)", "admin", { status: "draft" }],
      ["staff status=pending", "entries_status \\(collection_id=\\? AND deleted_at=\\? AND status=\\?\\)", "admin", { status: "pending" }],
      ["staff status=draft sort=-publishedAt", "entries_status", "admin", { status: "draft", sort: "-publishedAt" }],
    ];
    for (const [label, index, role, params] of cases) {
      const p = await plan(params, role);
      expect(p, label).toMatch(new RegExp(`USING INDEX ${index}`));
      // Drafts and pending in the default order are sorted on purpose (only the few drafts are read); the others must not sort.
      if (params.sort || (params.status !== "draft" && params.status !== "pending")) expect(p, label).not.toMatch(/TEMP B-TREE/);
    }
  });
});

describe("activity log plans", () => {
  /** EXPLAIN QUERY PLAN of the page statement listActivity runs as `ctx` with `params`. */
  async function activityPlan(ctx: Ctx, params: ActivityParams = {}): Promise<string> {
    let page: { sql: string; binds: unknown[] } | undefined;
    const db = new Proxy(ctx.db, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            const stmt = t.prepare(sql);
            // The page statement: `FROM activity a`, or in an after read the window `FROM (SELECT * FROM activity WHERE id > …) a`.
            if (!sql.includes("FROM activity a") && !sql.includes("FROM (SELECT * FROM activity WHERE id >")) return stmt;
            return { bind: (...binds: unknown[]) => ((page = { sql, binds }), stmt.bind(...binds)) };
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await listActivity({ ...ctx, db }, params);
    return planOf(page!.sql, page!.binds);
  }
  const contributor = () => userCtx("contributor", "u_co", "co");
  const scoped = (...collections: string[]) => userCtx("editor", "u_ed", "ed", collections);
  const manager = () => userCtx("manager", "u_mia", "mia");
  const owner = () => createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" });

  it("managers and admins walk activity_at without sorting, and a target filter uses activity_target", async () => {
    for (const ctx of [owner(), manager()]) {
      const all = await activityPlan(ctx);
      expect(all).toMatch(/SCAN a USING INDEX activity_at/);
      expect(all).not.toMatch(/TEMP B-TREE/);
      const since = await activityPlan(ctx, { since: "2026-12-17T00:00:00Z" });
      expect(since).toMatch(/SEARCH a USING INDEX activity_at/);
      expect(since).not.toMatch(/TEMP B-TREE/);
      const target = await activityPlan(ctx, { target: "e_000000000001" });
      expect(target).toMatch(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/);
      expect(target).not.toMatch(/SCAN a\b/);
    }
  });

  it("an unscoped contributor walks activity_at without sorting; its filters use their indexes", async () => {
    const all = await activityPlan(contributor());
    expect(all).toMatch(/SCAN a USING INDEX activity_at/);
    expect(all).not.toMatch(/activity_target|TEMP B-TREE(?! FOR json_group_array\(DISTINCT\))/);
    // "*" reaches only collections that still exist: one probe of the collections name index per row (0.37.0).
    expect(all).toMatch(/SEARCH c USING COVERING INDEX sqlite_autoindex_collections_\d \(name=\?\)/);
    expect(await activityPlan(contributor(), { since: "2026-12-01" })).toMatch(/SEARCH a USING INDEX activity_at \(at>\?\)/);
    const collection = await activityPlan(contributor(), { collection: "news" });
    expect(collection).toMatch(/SEARCH a USING INDEX activity_collection \(collection=\?\)/);
    expect(collection).not.toMatch(/TEMP B-TREE(?! FOR json_group_array\(DISTINCT\))/);
    expect(await activityPlan(contributor(), { target: "e_1" })).toMatch(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/);
  });

  it("a scoped editor reads one bounded branch per collection on activity_collection, one on activity_public_media and its own rows on activity_target", async () => {
    for (const ctx of [scoped("news"), scoped("news", "events", "a", "b", "c", "d", "e")]) {
      const p = await activityPlan(ctx);
      const n = Object.keys(ctx.user!.roles).length;
      expect(p.match(/SEARCH a USING INDEX activity_collection \(collection=\?\)/g), p).toHaveLength(n);
      expect(p.match(/SCAN a USING INDEX activity_public_media/g), p).toHaveLength(1);
      // The own rows: its keys' rows and its user's rows, two searches of activity_target.
      expect(p, p).toMatch(/MULTI-INDEX OR/);
      expect(p.match(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/g), p).toHaveLength(2);
      expect(p, p).not.toMatch(/activity_at\b|SCAN a\b(?! USING INDEX activity_public_media)/);
      expect(p, p).toMatch(/SEARCH a USING INTEGER PRIMARY KEY \(rowid=\?\)/); // the page's rows, by id
    }
    // since narrows every branch; a collection filter drops the public files' branch; a target filter is one search of activity_target.
    const since = await activityPlan(scoped("news"), { since: "2026-12-01" });
    expect(since).toMatch(/SEARCH a USING INDEX activity_collection \(collection=\? AND at>\?\)/);
    expect(since).toMatch(/SEARCH a USING INDEX activity_public_media \(at>\?\)/);
    const collection = await activityPlan(scoped("news", "events"), { collection: "news" });
    expect(collection).not.toMatch(/activity_public_media/);
    // Its two collections, and the own rows' branch, which the filter also narrows by that index (own rows have no collection).
    expect(collection.match(/SEARCH a USING INDEX activity_collection/g)).toHaveLength(3);
    const target = await activityPlan(scoped("news"), { target: "e_1" });
    expect(target).toMatch(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/);
    expect(target).not.toMatch(/activity_collection|activity_at\b/);
  });

  it("a contributor's band branch searches activity_collection bounded, and looks each row up once by id for the band's rule", async () => {
    const ctx = userCtx({ news: "editor", inbox: "contributor" }, "u_co", "co");
    const p = await activityPlan(ctx);
    expect(p.match(/SEARCH a USING INDEX activity_collection \(collection=\?\)/g), p).toHaveLength(2);
    expect(p, p).toMatch(/CORRELATED SCALAR SUBQUERY[\s\S]*SEARCH a USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    expect(p, p).not.toMatch(/activity_at\b|SCAN a\b(?! USING INDEX activity_public_media)|MATERIALIZE seen/);
  });

  it("a reader reads its own rows on activity_target, never walking the log", async () => {
    const reader = userCtx("reader", "u_r", "r");
    const p = await activityPlan(reader);
    expect(p.match(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/g), p).toHaveLength(2);
    expect(p, p).not.toMatch(/activity_at\b|activity_collection|activity_public_media|SCAN a\b/);
    const target = await activityPlan(reader, { target: "k_1" });
    expect(target, target).toMatch(/SEARCH a USING INDEX activity_target \(target_type=\? AND target_id=\?\)/);
    expect(target, target).not.toMatch(/SCAN a\b/);
  });

  it("after mode walks the window by rowid without sorting, for every kind of caller", async () => {
    const callers: [string, Ctx][] = [
      ["owner", owner()], ["manager", manager()], ["unscoped contributor", contributor()], ["scoped editor", scoped("news")],
      ["editor with a contributor band", userCtx({ news: "editor", inbox: "contributor" }, "u_co", "co")],
      ["reader", userCtx("reader", "u_r", "r")],
    ];
    for (const params of [{ after: 0 }, { after: 0, target: "e_1" }]) {
      for (const [label, ctx] of callers) {
        const p = await activityPlan(ctx, params);
        const why = `${label} ${JSON.stringify(params)}\n${p}`;
        expect(p, why).toMatch(/SEARCH activity USING INTEGER PRIMARY KEY \(rowid>\?\)/);
        expect(p, why).not.toMatch(/TEMP B-TREE(?! FOR json_group_array\(DISTINCT\))/);
        expect(p, why).not.toMatch(/activity_collection|activity_public_media|activity_at\b/);
      }
    }
  });

  it("a manager's collection filter searches activity_collection without sorting", async () => {
    const p = await activityPlan(manager(), { collection: "news" });
    expect(p).toMatch(/SEARCH a USING INDEX activity_collection \(collection=\?\)/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });
});
