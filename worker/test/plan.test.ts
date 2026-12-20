import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import { capsOf, planOf } from "../src/core/plan";
import { paidFetch } from "./fixtures/plan";
import { userKey } from "./fixtures/users";

const K = "fcms_" + "p".repeat(32);
const NOW = "2026-12-01T00:00:00.000Z";

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
});

describe("the site's plan", () => {
  it("the plan comes from the PLAN setting", () => {
    expect(planOf({ PLAN: "paid" })).toBe("paid");
    expect(capsOf({ PLAN: "paid" })).toEqual({ list: 1000, batch: 1000, ruleCheck: 20000, ruleCheckChars: 10_000_000 });
    for (const e of [{}, { PLAN: "" }, { PLAN: "free" }, { PLAN: "Paid" }, { PLAN: "pro" }]) {
      expect(planOf(e), JSON.stringify(e)).toBe("free");
      expect(capsOf(e)).toEqual({ list: 100, batch: 25, ruleCheck: 1000, ruleCheckChars: 500_000 });
    }
  });

  it("GET /api/me reports the plan and the caps", async () => {
    const editor = await userKey("editor", "ed");
    const headers = { Authorization: `Bearer ${editor}` };
    const free = await (await SELF.fetch("https://cms.test/api/me", { headers })).json<Record<string, unknown>>();
    expect(Object.keys(free)).toEqual(["user", "plan", "caps"]);
    expect(free).toMatchObject({ user: { role: "editor" }, plan: "free", caps: { list: 100, batch: 25 } });
    const paid = await (await paidFetch("https://cms.test/api/me", { headers })).json<Record<string, unknown>>();
    expect(paid).toMatchObject({ plan: "paid", caps: { list: 1000, batch: 1000 } });
    // ruleCheck and ruleCheckChars bound a collection update's own check, not a caller's request: /api/me does not list it.
    expect(Object.keys(paid.caps as object)).toEqual(["list", "batch"]);
    const pub = await (await paidFetch("https://cms.test/api")).json<Record<string, unknown>>();
    expect(pub).not.toHaveProperty("plan");
  });
});
