// The site's Workers plan and the caps it sets. The Worker reads it from its PLAN setting (a text binding) on every
// request, with no D1 read. Only the CLI writes PLAN (deploy, upgrade); HTTP and MCP can read it (GET /api/me) but never
// change it. Exactly "paid" is Workers Paid; anything else, or no setting, is Workers Free.

export type Plan = "free" | "paid";

/**
 * `list`: the largest `limit` of an entry list. `batch`: the most items of one batch write (25 on Free: on real Workers a
 * 100-item batch of ~2 KB products took about 20 ms of CPU, over Free's 10 ms). `ruleCheck`: the most stored values a
 * collection update checks against a field's changed rules (rule-check.ts); a pattern check of 10,000 short values took
 * ~20 ms locally (query included; the validation alone ~5 ms of CPU). `ruleCheckChars`: the same check also stops once the
 * values it read add up to this many characters of JSON (500,000 on Free, 10,000,000 on Paid), so long values (a markdown
 * body, a list) cannot push the request past the CPU or memory limit after the update is saved. On real Workers Free,
 * 2,000 values or 1,000,000 characters made such an update 11 ms of CPU at p50 (the check alone ~6-8 ms), so Free has half.
 */
export interface PlanLimits { list: number; batch: number; ruleCheck: number; ruleCheckChars: number }

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { list: 100, batch: 25, ruleCheck: 1000, ruleCheckChars: 500_000 },
  paid: { list: 1000, batch: 1000, ruleCheck: 20000, ruleCheckChars: 10_000_000 },
};

export function planOf(env: { PLAN?: string }): Plan {
  return env.PLAN === "paid" ? "paid" : "free";
}

export function limitsOf(env: { PLAN?: string }): PlanLimits {
  return PLAN_LIMITS[planOf(env)];
}
