import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { SUBMITTER_DEFAULT_LIMITS, consumeWrites, formatLimit, parseLimits, windowOf, type KeyLimit } from "../src/core/limits";
import { ORIGIN } from "./fixtures/users";

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM key_counts").run();
});

const AT = new Date("2026-12-18T08:30:15.000Z");

/** A context whose key carries these limits; `clock` is the time it sees. */
function limitedCtx(limits: KeyLimit[] | null, opts?: { rootId?: string; clock?: () => Date }): Ctx {
  const rootId = opts?.rootId ?? "k_root";
  const ctx = createCtx(env, ORIGIN, "contributor", { id: "u_a", name: "a" }, { id: rootId, connection: "test", rootId, limits, where: null });
  ctx.now = opts?.clock ?? (() => AT);
  return ctx;
}
const count = async (ctx: Ctx, per: string): Promise<number | null> =>
  (await env.DB.prepare("SELECT count FROM key_counts WHERE key_id = ? AND per = ? ORDER BY window_start DESC").bind(ctx.key!.rootId, per).first<{ count: number }>())?.count ?? null;

describe("parseLimits", () => {
  it("reads strings and refuses bad ones", () => {
    expect(parseLimits(["5/minute", "100/day"])).toEqual([{ count: 5, per: "minute" }, { count: 100, per: "day" }]);
    for (const bad of [["0/day"], ["1.5/day"], ["5/week"], ["5"], ["5/day", "6/day"], ["1/minute", "1/hour", "1/day", "1/month"], "5/day", [5], ["-1/day"], ["99999999999999999999/day"]])
      expect(() => parseLimits(bad)).toThrow(expect.objectContaining({ code: "validation_failed" }));
    expect(parseLimits(undefined)).toBeNull();
    expect(parseLimits(null)).toBeNull();
    expect(parseLimits([])).toBeNull();
  });
  it("names the item that is wrong", () => {
    try { parseLimits(["5/day", "0/hour"], "limits"); expect.unreachable(); }
    catch (e) { expect(e).toMatchObject({ issues: [expect.objectContaining({ path: "limits[1]" })] }); }
    try { parseLimits(["5/day", "6/day"], "--limit"); expect.unreachable(); }
    catch (e) { expect(e).toMatchObject({ issues: [expect.objectContaining({ path: "--limit[1]" })] }); }
  });
  it("accepts three limits and formats them back", () => {
    const l = parseLimits(["1/minute", "2/hour", "3/year"]);
    expect(l?.map(formatLimit)).toEqual(["1/minute", "2/hour", "3/year"]);
    expect(SUBMITTER_DEFAULT_LIMITS.map(formatLimit)).toEqual(["5/minute", "100/day"]);
  });
});

describe("windowOf", () => {
  it("rolls over the year at UTC midnight", () => {
    const w = windowOf("year", new Date("2026-12-31T23:59:59.999Z"));
    expect(w.start).toBe("2026-01-01T00:00:00.000Z");
    expect(w.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(windowOf("month", new Date("2027-01-01T00:00:00.000Z")).start).toBe("2027-01-01T00:00:00.000Z");
    expect(windowOf("day", new Date("2026-12-18T08:59:00+09:00")).start).toBe("2026-12-17T00:00:00.000Z");
  });
  it("gives every window's start and exclusive end", () => {
    const at = new Date("2026-12-18T08:30:15.123Z");
    const got = (per: Parameters<typeof windowOf>[0]) => { const w = windowOf(per, at); return [w.start, w.end.toISOString()]; };
    expect(got("minute")).toEqual(["2026-12-18T08:30:00.000Z", "2026-12-18T08:31:00.000Z"]);
    expect(got("hour")).toEqual(["2026-12-18T08:00:00.000Z", "2026-12-18T09:00:00.000Z"]);
    expect(got("day")).toEqual(["2026-12-18T00:00:00.000Z", "2026-12-19T00:00:00.000Z"]);
    expect(got("month")).toEqual(["2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"]);
  });
});

describe("consumeWrites", () => {
  it("does nothing for a key without limits", async () => {
    await consumeWrites(limitedCtx(null), 5);
    await consumeWrites(createCtx(env, ORIGIN, "public"), 5);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())?.n).toBe(0);
  });
  it("allows up to the limit, then rate_limited naming it with retryAfter", async () => {
    const ctx = limitedCtx([{ count: 2, per: "minute" }, { count: 100, per: "day" }]);
    await consumeWrites(ctx, 1); await consumeWrites(ctx, 1);
    await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({
      code: "rate_limited", status: 429, message: expect.stringContaining("2/minute"),
      retryAfter: 45, hint: expect.stringContaining("2026-12-18T08:31:00.000Z"),
    });
    expect(await count(ctx, "minute")).toBe(2);
  });
  it("names the first full limit in the key's order", async () => {
    const ctx = limitedCtx([{ count: 1, per: "day" }, { count: 1, per: "hour" }]);
    await consumeWrites(ctx, 1);
    await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({ message: expect.stringContaining("1/day"), retryAfter: 15 * 3600 + 29 * 60 + 45 });
  });
  it("with n above what is left refuses and writes no partial count past the limit", async () => {
    const ctx = limitedCtx([{ count: 3, per: "hour" }]);
    await consumeWrites(ctx, 2);
    await expect(consumeWrites(ctx, 2)).rejects.toMatchObject({ code: "rate_limited" });
    expect(await count(ctx, "hour")).toBe(2);
    await consumeWrites(ctx, 1);
    expect(await count(ctx, "hour")).toBe(3);
  });
  it("refuses a first call larger than the limit and inserts nothing", async () => {
    const ctx = limitedCtx([{ count: 3, per: "hour" }]);
    await expect(consumeWrites(ctx, 4)).rejects.toMatchObject({ code: "rate_limited" });
    expect(await count(ctx, "hour")).toBeNull();
    await consumeWrites(ctx, 3);
    expect(await count(ctx, "hour")).toBe(3);
  });
  it("refuses a request larger than a limit before counting anything, without retryAfter", async () => {
    const ctx = limitedCtx([{ count: 100, per: "day" }, { count: 20, per: "hour" }]);
    await consumeWrites(ctx, 3);
    const err = await consumeWrites(ctx, 25).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "rate_limited", status: 429,
      message: "This request needs 25 writes but this key allows at most 20 per hour",
      hint: "Send at most 20 per batch.",
    });
    expect((err as { retryAfter?: number }).retryAfter).toBeUndefined();
    // Nothing was added to the day (or the hour): a request that can never fit uses nothing up.
    expect(await count(ctx, "day")).toBe(3);
    expect(await count(ctx, "hour")).toBe(3);
  });
  it("starts a fresh count in the next window and drops older windows of that limit", async () => {
    let now = AT;
    const ctx = limitedCtx([{ count: 1, per: "minute" }], { clock: () => now });
    await consumeWrites(ctx, 1);
    await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({ code: "rate_limited" });
    now = new Date("2026-12-18T08:31:00.000Z");
    await consumeWrites(ctx, 1);
    const rows = (await env.DB.prepare("SELECT window_start, count FROM key_counts WHERE key_id = ?").bind("k_root").all()).results;
    expect(rows).toEqual([{ window_start: "2026-12-18T08:31:00.000Z", count: 1 }]);
  });
  it("a refused call counts in no window: refusals in a full minute do not use up the day", async () => {
    const ctx = limitedCtx([{ count: 5, per: "minute" }, { count: 100, per: "day" }]);
    for (let i = 0; i < 5; i++) await consumeWrites(ctx, 1);
    for (let i = 0; i < 20; i++) await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("5/minute") });
    expect(await count(ctx, "minute")).toBe(5);
    expect(await count(ctx, "day")).toBe(5);
  });
  it("gives back exactly the windows a refused call raised, and names the full one", async () => {
    const ctx = limitedCtx([{ count: 10, per: "hour" }, { count: 3, per: "day" }]);
    for (let i = 0; i < 3; i++) await consumeWrites(ctx, 1);
    await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("3/day"), retryAfter: 15 * 3600 + 29 * 60 + 45 });
    expect(await count(ctx, "hour")).toBe(3);
    expect(await count(ctx, "day")).toBe(3);
  });
  it("an n>1 call refused by one window leaves every window as before", async () => {
    const ctx = limitedCtx([{ count: 10, per: "minute" }, { count: 6, per: "hour" }, { count: 50, per: "day" }]);
    await consumeWrites(ctx, 4);
    await expect(consumeWrites(ctx, 3)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("6/hour") });
    expect([await count(ctx, "minute"), await count(ctx, "hour"), await count(ctx, "day")]).toEqual([4, 4, 4]);
    await consumeWrites(ctx, 2);
    expect([await count(ctx, "minute"), await count(ctx, "hour"), await count(ctx, "day")]).toEqual([6, 6, 6]);
  });
  it("counts per root key, so a child key shares its parent's counts", async () => {
    const limits: KeyLimit[] = [{ count: 2, per: "day" }];
    const parent = limitedCtx(limits, { rootId: "k_parent" });
    const child = createCtx(env, ORIGIN, "contributor", { id: "u_a", name: "a" }, { id: "k_child", connection: "c", rootId: "k_parent", limits, where: null });
    child.now = () => AT;
    await consumeWrites(parent, 1); await consumeWrites(child, 1);
    await expect(consumeWrites(parent, 1)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(consumeWrites(child, 1)).rejects.toMatchObject({ code: "rate_limited" });
    expect(await count(limitedCtx(limits, { rootId: "k_other" }), "day")).toBeNull();
  });
});
