import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, publishEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { bootstrapSql } from "../src/core/key-format";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import type { Env } from "../src/env";
import { VERSION } from "../src/version";
import { clearWebhook, getWebhook, publicFingerprint, runWebhook, setWebhook } from "../src/core/webhook";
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
