import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, publishEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { bootstrapSql } from "../src/core/key-format";
import { exportData, importData } from "../src/core/transfer";
import { resetSite } from "../src/core/trash";
import { emptyTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import type { Env } from "../src/env";
import { VERSION } from "../src/version";
import { clearWebhook, getWebhook, publicFingerprint, runWebhook, setWebhook } from "../src/core/webhook";
import { rowsDb } from "./fixtures/rows-db";
import { userCtx, userKey } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const internal = (now?: string): Ctx => ({ ...createCtx(env, "", "public"), ...(now ? { now: () => new Date(now) } : {}) });
const URL_ = "https://hooks.example.com/build?token=abc";

interface Sent { url: string; init: RequestInit }
function fakeFetch(statuses: (number | Error)[] = []) {
  const sent: Sent[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    const next = statuses.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response("ok", { status: next });
  }) as typeof fetch;
  return { fn, sent };
}

beforeEach(async () => {
  await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
});

describe("webhook settings", () => {
  it("only an admin can read, set or clear it", async () => {
    for (const ctx of [userCtx("editor", "u_e", "e"), userCtx("contributor", "u_c", "c"), createCtx(env, "https://cms.test", "public")]) {
      await expect(getWebhook(ctx)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|unauthorized/) });
      await expect(setWebhook(ctx, URL_)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|unauthorized/) });
      await expect(clearWebhook(ctx)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|unauthorized/) });
    }
  });

  it("the URL must be https and at most 500 characters", async () => {
    for (const url of ["http://hooks.example.com/x", "hooks.example.com", "", `https://x.test/${"a".repeat(490)}`, 5, null]) {
      await expect(setWebhook(admin(), url), String(url)).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "url" })] });
    }
  });

  it("set, read and clear", async () => {
    expect(await getWebhook(admin())).toEqual({ url: null, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null });
    expect(await setWebhook(admin(), URL_)).toEqual({ url: URL_, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null });
    expect((await getWebhook(admin())).url).toBe(URL_);
    expect(await clearWebhook(admin())).toEqual({ url: null, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null });
    const rows = await env.DB.prepare("SELECT key FROM settings WHERE key LIKE 'webhook%'").all();
    expect(rows.results).toEqual([]);
  });
});

describe("runWebhook (the cron)", () => {
  it("does nothing and sends nothing without a URL", async () => {
    const f = fakeFetch();
    await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    expect(await runWebhook(internal(), f.fn)).toBe("none");
    expect(f.sent).toEqual([]);
  });

  it("without a URL a tick runs one statement that reads only the webhook_url setting", async () => {
    const sql: string[] = [];
    const base = internal();
    const db = new Proxy(base.db, {
      get(target, prop, receiver) {
        if (prop === "prepare") return (q: string) => (sql.push(q), target.prepare(q));
        if (prop === "batch") return (stmts: D1PreparedStatement[]) => (sql.push(`batch of ${stmts.length}`), target.batch(stmts));
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await runWebhook({ ...base, db }, fakeFetch().fn)).toBe("none");
    expect(sql).toEqual(["SELECT value FROM settings WHERE key = 'webhook_url'"]);
  });

  it("setting the URL does not fire; a publish fires once with the JSON body", async () => {
    await createEntry(admin(), "news", { data: { title: "old" }, status: "published" });
    await setWebhook(admin(), URL_);
    const f = fakeFetch();
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    const e = await createEntry(admin(), "news", { data: { title: "new" } });
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged"); // a draft changes nothing public
    await publishEntry(admin(), "news", e.id);
    expect(await runWebhook(internal(), f.fn)).toBe("sent");
    expect(f.sent).toHaveLength(1);
    const { url, init } = f.sent[0]!;
    expect(url).toBe(URL_);
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("User-Agent")).toBe(`femtocms/${VERSION}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({ site: "dev-site", event: "content_changed", at: expect.any(String) });
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    expect((await getWebhook(admin())).lastStatus).toBe(200);
    expect((await getWebhook(admin())).lastSentAt).not.toBeNull();
  });

  it("a burst of edits to published entries gives one call", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await setWebhook(admin(), URL_);
    for (const t of ["b", "c", "d"]) await updateEntry(admin(), "news", a.id, { data: { title: t } });
    const f = fakeFetch();
    expect(await runWebhook(internal(), f.fn)).toBe("sent");
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    expect(f.sent).toHaveLength(1);
  });

  it("the webhook sees one change for a batch", async () => {
    await setWebhook(admin(), URL_);
    const f = fakeFetch();
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    const items = Array.from({ length: 100 }, (_, i) => ({ slug: `n-${i}`, create: true, data: { title: `t${i}` }, status: "published" }));
    const reads = await env.DB.batch(batchReads(env.DB, "news", items));
    await saveEntries(admin(), "news", items, reads);
    expect(await runWebhook(internal(), f.fn)).toBe("sent");
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    expect(f.sent).toHaveLength(1);
  });

  it("unpublish, trash, restore and collection changes count; private collections do not", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await createCollection(admin(), { name: "secret", public: false, fields: [{ name: "title", type: "text" }] });
    await setWebhook(admin(), URL_);
    const f = fakeFetch();
    await createEntry(admin(), "secret", { data: { title: "s" }, status: "published" });
    // Entries of a private collection are not part of what the public sees.
    expect(await runWebhook(internal(), f.fn)).toBe("unchanged");
    for (const step of [
      () => unpublishEntry(admin(), "news", a.id),
      () => publishEntry(admin(), "news", a.id),
      () => trashEntry(admin(), "news", a.id),
      () => restoreFromTrash(admin(), a.id),
      () => updateCollection(admin(), "news", { label: "News" }),
    ]) {
      await step();
      expect(await runWebhook(internal(), f.fn)).toBe("sent");
    }
  });

  it("a scheduled time arriving and an unpublishAt passing change the fingerprint", async () => {
    await createEntry(admin(), "news", { data: { title: "later" }, status: "published", publishedAt: "2030-01-01T00:00:00Z", unpublishAt: "2030-02-01T00:00:00Z" });
    const before = await publicFingerprint(internal("2029-12-31T00:00:00Z"));
    const during = await publicFingerprint(internal("2030-01-15T00:00:00Z"));
    const after = await publicFingerprint(internal("2030-03-01T00:00:00Z"));
    expect(during).not.toBe(before);
    expect(after).not.toBe(during);
    expect(after).toBe(before);
  });

  it("a failure is recorded and retried; the third failure in a row gives up on that change", async () => {
    const a = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await setWebhook(admin(), URL_);
    await updateEntry(admin(), "news", a.id, { data: { title: "b" } });
    const f = fakeFetch([500, new Error("network down"), 502, 200]);
    const T1 = "2030-01-01T00:01:00.000Z", T2 = "2030-01-01T00:02:00.000Z", T3 = "2030-01-01T00:03:00.000Z", T4 = "2030-01-01T00:05:00.000Z";
    // Every attempt records lastAttemptAt; lastSentAt stays the last success (none yet).
    expect(await runWebhook(internal(T1), f.fn)).toBe("failed");
    expect(await getWebhook(admin())).toMatchObject({ lastStatus: 500, lastError: "HTTP 500", lastAttemptAt: T1, lastSentAt: null });
    expect(await runWebhook(internal(T2), f.fn)).toBe("failed");
    expect(await getWebhook(admin())).toMatchObject({ lastStatus: null, lastError: "network down", lastAttemptAt: T2, lastSentAt: null });
    expect(await runWebhook(internal(T3), f.fn)).toBe("gave_up");
    expect(await getWebhook(admin())).toMatchObject({ lastStatus: 502, lastError: expect.stringContaining("HTTP 502"), lastAttemptAt: T3, lastSentAt: null });
    expect(await runWebhook(internal("2030-01-01T00:04:00.000Z"), f.fn)).toBe("unchanged");
    expect((await getWebhook(admin())).lastAttemptAt).toBe(T3); // no attempt, no change
    await updateEntry(admin(), "news", a.id, { data: { title: "c" } });
    expect(await runWebhook(internal(T4), f.fn)).toBe("sent");
    expect(await getWebhook(admin())).toMatchObject({ lastStatus: 200, lastError: null, lastAttemptAt: T4, lastSentAt: T4 });
    await setWebhook(admin(), URL_); // setting again starts the record over
    expect(await getWebhook(admin())).toMatchObject({ lastAttemptAt: null, lastSentAt: null });
    expect(f.sent).toHaveLength(4);
  });
});

/**
 * A fixed clock for writes and ticks: each tick is one minute after the one before, and writes happen half a minute after
 * the last tick, so no write shares a millisecond with another step.
 */
function clock() {
  let t = Date.UTC(2030, 0, 1);
  const at = (ms: number) => new Date(ms).toISOString();
  return {
    /** The time of the last tick. */
    now: () => at(t),
    write: (): Ctx => ({ ...admin(), now: () => new Date(t + 30_000) }),
    /** The next tick's context (the clock moves a minute). */
    next: (db?: D1Database): Ctx => {
      t += 60_000;
      const ctx = internal(at(t));
      return db ? { ...ctx, db } : ctx;
    },
  };
}

const settingsOf = async (): Promise<Record<string, string>> => {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
};
const FINGERPRINT_SQL = "SELECT (SELECT COUNT(*) ||";
const fingerprintSent = (m: ReturnType<typeof rowsDb>) => m.trips.flat().some((s) => s.sql.startsWith(FINGERPRINT_SQL));

describe("the minute tick sees every public change", () => {
  type Step = (w: Ctx) => Promise<unknown>;
  const published = (w: Ctx, title = "a") => createEntry(w, "news", { data: { title }, status: "published" });
  const draft = (w: Ctx) => createEntry(w, "news", { data: { title: "d" } });
  const idOf = async (title: string) =>
    (await env.DB.prepare("SELECT id FROM entries WHERE data ->> '$.title' = ?").bind(title).first<{ id: string }>())!.id;
  let exported: Awaited<ReturnType<typeof exportData>> | undefined;
  const newsId = async () => (await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>())!.id;

  const kinds: { name: string; before?: Step; change: Step; expect: "sent" | "unchanged" }[] = [
    { name: "entry create (published)", change: (w) => published(w), expect: "sent" },
    { name: "draft create", change: draft, expect: "unchanged" },
    { name: "update of a published entry", before: published, change: async (w) => updateEntry(w, "news", await idOf("a"), { data: { title: "b" } }), expect: "sent" },
    { name: "draft edit", before: draft, change: async (w) => updateEntry(w, "news", await idOf("d"), { data: { title: "e" } }), expect: "unchanged" },
    { name: "publish", before: draft, change: async (w) => publishEntry(w, "news", await idOf("d")), expect: "sent" },
    { name: "unpublish", before: published, change: async (w) => unpublishEntry(w, "news", await idOf("a")), expect: "sent" },
    { name: "entry trash", before: published, change: async (w) => trashEntry(w, "news", await idOf("a")), expect: "sent" },
    {
      name: "entry restore", before: async (w) => { await published(w); await trashEntry(w, "news", await idOf("a")); },
      change: async (w) => restoreFromTrash(w, await idOf("a")), expect: "sent",
    },
    { name: "collection create", change: (w) => createCollection(w, { name: "pages", fields: [] }), expect: "sent" },
    { name: "collection label", change: (w) => updateCollection(w, "news", { label: "News" }), expect: "sent" },
    { name: "collection public flag", before: published, change: (w) => updateCollection(w, "news", { public: false }), expect: "sent" },
    {
      name: "field rename (renamedFrom)", before: published,
      change: (w) => updateCollection(w, "news", { fields: [{ name: "heading", type: "text", renamedFrom: "title" }] }), expect: "sent",
    },
    { name: "collection trash", before: published, change: (w) => trashCollection(w, "news"), expect: "sent" },
    {
      name: "collection restore", before: async (w) => { await published(w); await trashCollection(w, "news"); },
      change: async (w) => restoreFromTrash(w, await newsId()), expect: "sent",
    },
    {
      name: "import into an emptied site",
      before: async (w) => {
        await published(w);
        const dump = await exportData(w);
        await resetSite(w);
        await emptyTrash(w);
        exported = dump;
      },
      change: (w) => importData(w, { data: exported! }),
      expect: "sent",
    },
    { name: "reset", before: published, change: (w) => resetSite(w), expect: "sent" },
    {
      name: "emptying a trash of rows the public cannot see",
      before: async (w) => {
        await published(w, "keep");
        await published(w);
        await trashEntry(w, "news", await idOf("a"));
        await createCollection(w, { name: "old", fields: [] });
        await trashCollection(w, "old");
      },
      change: (w) => emptyTrash(w), expect: "unchanged",
    },
  ];

  /**
   * Runs three ticks, one minute apart, and expects each to report "unchanged" (the first stores the signature and the
   * fingerprint). The writes of the setup were stamped at most 30 seconds after the clock's time, so by the last tick they
   * are older than the write lookback (two minutes). It does not check that the last tick skipped the fingerprint.
   */
  const settle = async (c: ReturnType<typeof clock>, f: ReturnType<typeof fakeFetch>) => {
    for (let i = 0; i < 3; i++) expect(await runWebhook(c.next(), f.fn)).toBe("unchanged");
  };

  for (const k of kinds) {
    it(`${k.name}: ${k.expect}`, async () => {
      const c = clock();
      await k.before?.(c.write());
      await setWebhook(c.write(), URL_);
      const f = fakeFetch();
      await settle(c, f);
      await k.change(c.write());
      expect(await runWebhook(c.next(), f.fn)).toBe(k.expect);
      expect(f.sent).toHaveLength(k.expect === "sent" ? 1 : 0);
      expect(await runWebhook(c.next(), f.fn)).toBe("unchanged");
    });
  }

  it("a trashed and a restored entry in the same minute fire", async () => {
    const c = clock();
    await published(c.write(), "a");
    await published(c.write(), "b");
    await trashEntry(c.write(), "news", await idOf("b"));
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    await settle(c, f);
    await trashEntry(c.write(), "news", await idOf("a"));
    await restoreFromTrash(c.write(), await idOf("b"));
    expect(await runWebhook(c.next(), f.fn)).toBe("sent");
  });

  it("two collections trashed and two restored in the same minute fire", async () => {
    // Same live count, row id sum and newest updated_at before and after: only public_seq moves.
    const c = clock();
    for (const name of ["a", "b", "c"]) await createCollection(c.write(), { name, fields: [{ name: "title", type: "text" }] });
    await createEntry(c.write(), "c", { data: { title: "x" }, status: "published" });
    await trashCollection(c.write(), "a");
    await trashCollection(c.write(), "b");
    const { results } = await env.DB.prepare("SELECT id, name, rowid AS r FROM collections").all<{ id: string; name: string; r: number }>();
    const row = Object.fromEntries(results.map((x) => [x.name, x]));
    expect(row.news!.r + row.c!.r).toBe(row.a!.r + row.b!.r);
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    await settle(c, f);
    await trashCollection(c.write(), "news");
    await trashCollection(c.write(), "c");
    await restoreFromTrash(c.write(), row.a!.id);
    await restoreFromTrash(c.write(), row.b!.id);
    expect(await runWebhook(c.next(), f.fn)).toBe("sent");
  });

  for (const kind of ["created", "published"] as const) {
    it(`a write that commits after a later one is still seen (${kind})`, async () => {
      // W1 takes its time t1, W2 takes t2 > t1 and commits first, a tick stores the signature (newest updated_at t2), then
      // W1 commits: the newest updated_at stays t2 and t1 is before the window start.
      const c = clock();
      const d = await draft(c.write());
      await setWebhook(c.write(), URL_);
      const f = fakeFetch();
      await settle(c, f);
      const t1 = new Date(Date.parse(c.now()) + 20_000).toISOString();
      await published(c.write(), "w2"); // t2 = t1 + 10 s
      expect(await runWebhook(c.next(), f.fn)).toBe("sent");
      expect(t1 < (await settingsOf()).webhook_checked_at!).toBe(true);
      const news = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'news'").first<{ id: string }>())!.id;
      await (kind === "created"
        ? env.DB.prepare(
          "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at) VALUES ('e_late00000001', ?, NULL, 'published', '{\"title\":\"w1\"}', ?, ?, ?)",
        ).bind(news, t1, t1, t1)
        : env.DB.prepare("UPDATE entries SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").bind(t1, t1, d.id)
      ).run();
      expect(await runWebhook(c.next(), f.fn)).toBe("sent");
      expect(f.sent).toHaveLength(2);
    });
  }

  it("a collection write that commits after a later one is still seen", async () => {
    // A (news: public false → true) takes its time t1, B (pages' label) takes t2 > t1 and commits first, a tick stores the
    // signature (newest collection updated_at t2), then A commits: count, row id sum and the newest updated_at stay as they were.
    const c = clock();
    await createCollection(c.write(), { name: "pages", fields: [] });
    await published(c.write());
    await updateCollection(c.write(), "news", { public: false });
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    await settle(c, f);
    const t1 = new Date(Date.parse(c.now()) + 20_000).toISOString();
    await updateCollection(c.write(), "pages", { label: "Pages" }); // t2 = t1 + 10 s
    expect(await runWebhook(c.next(), f.fn)).toBe("sent");
    const before = await settingsOf();
    await env.DB.prepare("UPDATE collections SET public = 1, updated_at = ? WHERE name = 'news'").bind(t1).run();
    expect((await env.DB.prepare("SELECT MAX(updated_at) AS m FROM collections").first<{ m: string }>())!.m > t1).toBe(true);
    expect(await runWebhook(c.next(), f.fn)).toBe("sent");
    expect((await settingsOf()).webhook_signature).toBe(before.webhook_signature);
    expect(f.sent).toHaveLength(2);
  });

  it("an entry with a future updatedAt does not keep the quiet ticks computing the fingerprint", async () => {
    const c = clock();
    await published(c.write());
    const future = new Date(Date.parse(c.now()) + 365 * 86_400_000).toISOString();
    await env.DB.prepare("UPDATE entries SET updated_at = ?").bind(future).run();
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    await settle(c, f);
    for (let i = 0; i < 3; i++) {
      const m = rowsDb(env.DB);
      expect(await runWebhook(c.next(m.db), f.fn)).toBe("unchanged");
      expect(fingerprintSent(m)).toBe(false);
    }
    expect(f.sent).toEqual([]);
  });

  it("a scheduled publishedAt arriving fires with no write", async () => {
    const c = clock();
    // Publishes between the third and the fourth tick, after the write lookback has passed.
    await createEntry(c.write(), "news", { data: { title: "later" }, status: "published", publishedAt: "2030-01-01T00:03:10.000Z" });
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    for (const expected of ["unchanged", "unchanged", "unchanged", "sent", "unchanged"]) expect(await runWebhook(c.next(), f.fn)).toBe(expected);
    expect(f.sent).toHaveLength(1);
  });

  it("a publishedAt equal to a tick's time fires on that tick and not again", async () => {
    const c = clock();
    // Exactly the fourth tick's time, after the write lookback has passed: only the window can fire it.
    await createEntry(c.write(), "news", { data: { title: "on time" }, status: "published", publishedAt: "2030-01-01T00:04:00.000Z" });
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    for (const expected of ["unchanged", "unchanged", "unchanged", "sent"]) expect(await runWebhook(c.next(), f.fn)).toBe(expected);
    expect(c.now()).toBe("2030-01-01T00:04:00.000Z");
    const m = rowsDb(env.DB);
    expect(await runWebhook(c.next(m.db), f.fn)).toBe("unchanged");
    expect(fingerprintSent(m)).toBe(false);
    expect(f.sent).toHaveLength(1);
  });

  it("an unpublishAt passing fires with no write", async () => {
    const c = clock();
    await createEntry(c.write(), "news", { data: { title: "soon gone" }, status: "published", unpublishAt: "2030-01-01T00:04:10.000Z" });
    await setWebhook(c.write(), URL_);
    const f = fakeFetch();
    for (const expected of ["unchanged", "unchanged", "unchanged", "unchanged", "sent", "unchanged"]) {
      expect(await runWebhook(c.next(), f.fn)).toBe(expected);
    }
    expect(f.sent).toHaveLength(1);
  });

  it("an unchanged tick reads only the signature", async () => {
    const c = clock();
    await published(c.write());
    await setWebhook(c.write(), URL_);
    await settle(c, fakeFetch());
    const m = rowsDb(env.DB);
    expect(await runWebhook(c.next(m.db), fakeFetch().fn)).toBe("unchanged");
    expect(fingerprintSent(m)).toBe(false);
    expect(m.total().written).toBe(0);
  });

  it("a draft edit computes the fingerprint while it is in the write lookback, then stops", async () => {
    const c = clock();
    await draft(c.write());
    await setWebhook(c.write(), URL_);
    await settle(c, fakeFetch());
    await updateEntry(c.write(), "news", await idOf("d"), { data: { title: "e" } });
    const sent: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const m = rowsDb(env.DB);
      expect(await runWebhook(c.next(m.db), fakeFetch().fn)).toBe("unchanged");
      sent.push(fingerprintSent(m));
      if (i === 0) expect((await settingsOf()).webhook_checked_at).toBe(c.now());
    }
    // The edit is half a minute before the first tick: the signature moves at the first, the lookback holds two more.
    expect(sent).toEqual([true, true, true, false, false]);
  });

  it("a failed delivery keeps its window", async () => {
    const c = clock();
    // Publishes between the third and the fourth tick, after the write lookback has passed.
    await createEntry(c.write(), "news", { data: { title: "later" }, status: "published", publishedAt: "2030-01-01T00:03:10.000Z" });
    await setWebhook(c.write(), URL_);
    const f = fakeFetch([500]);
    await settle(c, f);
    const before = await settingsOf();
    // The tick whose window holds the publish time fails: neither the signature nor the window start moves.
    expect(await runWebhook(c.next(), f.fn)).toBe("failed");
    const failed = await settingsOf();
    expect(failed.webhook_signature).toBe(before.webhook_signature);
    expect(failed.webhook_checked_at).toBe(before.webhook_checked_at);
    // The next tick's own minute no longer holds the publish time, yet the change is delivered.
    expect(await runWebhook(c.next(), f.fn)).toBe("sent");
    expect((await settingsOf()).webhook_checked_at).toBe(c.now());
    expect(await runWebhook(c.next(), f.fn)).toBe("unchanged");
    expect(f.sent).toHaveLength(2);
  });

  it("a site upgraded from 0.15.0 does not fire on its first tick", async () => {
    const c = clock();
    await published(c.write());
    // What 0.15.0 stored: the URL and the fingerprint, no signature.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (key, value) VALUES ('webhook_url', ?)").bind(URL_),
      env.DB.prepare("INSERT INTO settings (key, value) VALUES ('webhook_fingerprint', ?)").bind(await publicFingerprint(c.write())),
    ]);
    const f = fakeFetch();
    expect(await runWebhook(c.next(), f.fn)).toBe("unchanged");
    const s = await settingsOf();
    expect(s.webhook_signature).toEqual(expect.any(String));
    expect(s.webhook_checked_at).toBe(c.now());
    expect(f.sent).toEqual([]);
  });

  it("setWebhook stores the signature and the window start", async () => {
    const c = clock();
    const w = c.write();
    await setWebhook(w, URL_);
    const s = await settingsOf();
    expect(s.webhook_signature).toEqual(expect.any(String));
    expect(s.webhook_checked_at).toBe(w.now().toISOString());
  });

  it("clearWebhook removes them and keeps public_seq", async () => {
    const c = clock();
    await published(c.write());
    await setWebhook(c.write(), URL_);
    await trashEntry(c.write(), "news", await idOf("a"));
    expect((await settingsOf()).public_seq).toBe("1");
    await clearWebhook(c.write());
    expect(await settingsOf()).toEqual({ public_seq: "1" });
  });
});

describe("HTTP /api/webhook", () => {
  const K = "fcms_" + "a".repeat(32);
  beforeEach(async () => {
    await env.DB.exec(await bootstrapSql(K, "2026-11-26T00:00:00.000Z"));
  });
  const call = (method: string, key: string, body?: unknown) => SELF.fetch("https://cms.test/api/webhook", {
    method, headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  it("GET, PUT and DELETE for an admin; 403 for an editor", async () => {
    expect(await (await call("PUT", K, { url: URL_ })).json()).toMatchObject({ url: URL_ });
    expect(await (await call("GET", K)).json()).toMatchObject({ url: URL_ });
    expect(await (await call("DELETE", K)).json()).toMatchObject({ url: null });
    const editor = await userKey("editor", "ed");
    expect((await call("GET", editor)).status).toBe(403);
  });

  it("webhook is a reserved collection name", async () => {
    await expect(createCollection(admin(), { name: "webhook", fields: [] })).rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("scheduled handler", () => {
  it("is exported and ticks the webhook (nothing set: a no-op; set and unchanged: no call)", async () => {
    const { createExecutionContext, createScheduledController, waitOnExecutionContext } = await import("cloudflare:test");
    const worker = (await import("../src/index")).default as unknown as ExportedHandler<Env>;
    expect(typeof worker.scheduled).toBe("function");
    const tick = async () => {
      const ctx = createExecutionContext();
      await worker.scheduled!(createScheduledController({ cron: "* * * * *" }), env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await tick();
    await setWebhook(admin(), URL_);
    await tick(); // the fingerprint stored at set time still matches: no outbound call is attempted
    expect(await getWebhook(admin())).toEqual({ url: URL_, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null });
  });
});
