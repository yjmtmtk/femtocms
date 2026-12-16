import { PLAN_LIMITS, type Plan } from "../../../worker/src/core/plan";
import { extractJson, type Runner } from "./tools";

export type { Plan };

/**
 * Where the plan a deploy or upgrade uses came from: `--plan`; a detection; the plan the profile stored from the last
 * deploy or upgrade (when the detection failed); or Free (the detection failed and nothing was stored).
 */
export type PlanSource = "flag" | "detected" | "stored" | "failed";
export interface PlanChoice { plan: Plan; source: PlanSource; reason?: string }

/** `--plan`'s value; anything but free or paid stops the command before any work. */
export function parsePlanFlag(value: string): Plan {
  if (value === "free" || value === "paid") return value;
  throw new Error(`--plan must be free or paid (received "${value}")`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * True when some subscription is Workers Paid: `rate_plan.id` "workers_paid" with `rate_plan.scope` "account" and `state`
 * "Paid". `state` alone decides nothing (free plans such as teams_free show "Paid" too); a zone's plan is not Workers.
 */
export function isWorkersPaid(subscriptions: unknown): boolean {
  if (!Array.isArray(subscriptions)) return false;
  return subscriptions.some((s) =>
    isObject(s) && isObject(s.rate_plan) && s.rate_plan.id === "workers_paid" && s.rate_plan.scope === "account" && s.state === "Paid");
}

/** The first line of what cf said when it failed. */
function failureLine(r: { code: number; stdout: string; stderr: string }): string {
  const line = `${r.stderr}\n${r.stdout}`.split("\n").map((l) => l.trim()).find(Boolean);
  return line ?? `cf exited with code ${r.code}`;
}

/** The subscription list in cf's answer: the answer itself when it is an array, else its `result` array. */
function subscriptionList(stdout: string): unknown[] | undefined {
  const of = (v: unknown) => (Array.isArray(v) ? v : isObject(v) && Array.isArray(v.result) ? v.result : undefined);
  const found = of(extractJson(stdout));
  if (found) return found;
  // A banner around an array: extractJson tries {…} first, which finds an object inside the array.
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end <= start) return undefined;
  try {
    return of(JSON.parse(stdout.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

const PER_PAGE = 50;
const MAX_PAGES = 20;

/**
 * Asks cf for the account's subscriptions (`run` is bound to the account), page by page (`--per-page 50`; `--page <n>`
 * from the second on) while a page is full and no Workers Paid was found. A `reason` only when it could not tell: cf
 * failed (its first line), an answer had no subscription list (`unreadable answer`), a later page could not be read
 * (cf answering the same page again included), or there were more than 20 pages; then the plan is Free. Never throws.
 */
export async function detectPlan(run: Runner): Promise<{ plan: Plan; reason?: string }> {
  try {
    let previous = "";
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await run(["accounts", "subscriptions", "get", "--per-page", String(PER_PAGE), ...(page > 1 ? ["--page", String(page)] : [])]);
      const pageFailed = (reason: string) => ({ plan: "free" as const, reason: page === 1 ? reason : `could not read page ${page} of the subscriptions: ${reason}` });
      if (r.code !== 0) return pageFailed(failureLine(r));
      const list = subscriptionList(r.stdout);
      if (!list) return pageFailed("unreadable answer");
      if (isWorkersPaid(list)) return { plan: "paid" };
      if (list.length < PER_PAGE) return { plan: "free" };
      const seen = JSON.stringify(list);
      if (seen === previous) return pageFailed(`cf answered page ${page - 1} again`);
      previous = seen;
    }
    const most = (PER_PAGE * MAX_PAGES).toLocaleString("en-US");
    return { plan: "free", reason: `more than ${most} subscriptions; only the first ${most} were read` };
  } catch (e) {
    return { plan: "free", reason: (e as Error).message || "cf could not be run" };
  }
}

/**
 * The plan a deploy or upgrade uses: `flag` (no detection), else a detection, else (detection failed) the `stored` plan
 * of the last deploy or upgrade, else Free.
 */
export async function resolvePlan(run: Runner, flag?: Plan, stored?: Plan): Promise<PlanChoice> {
  if (flag) return { plan: flag, source: "flag" };
  const detected = await detectPlan(run);
  if (detected.reason === undefined) return { plan: detected.plan, source: "detected" };
  if (stored) return { plan: stored, source: "stored", reason: detected.reason };
  return { plan: "free", source: "failed", reason: detected.reason };
}

/** True when the profile should store the plan: one the user gave or cf reported (a fallback changes nothing). */
export const planIsKnown = (c: PlanChoice): boolean => c.source === "flag" || c.source === "detected";

const NAMES: Record<Plan, string> = { free: "Free", paid: "Paid" };
const n = (v: number) => v.toLocaleString("en-US");

/** The line deploy and upgrade print before the Worker goes up. */
export function planLine(c: PlanChoice): string {
  const caps = `lists up to ${n(PLAN_LIMITS[c.plan].list)}, batches up to ${n(PLAN_LIMITS[c.plan].batch)}`;
  const name = NAMES[c.plan];
  switch (c.source) {
    case "flag":
      return `Workers plan: ${name} (--plan): ${caps}`;
    case "detected":
      return `Workers plan: ${name} (detected): ${caps}`;
    case "stored":
      return `Workers plan: ${name} (as stored by the last deploy or upgrade; could not detect it: ${c.reason}): ${caps}. ` +
        "If the account's plan has changed, run the command again with --plan free or --plan paid.";
    case "failed":
      return `Workers plan: ${name} (could not detect it: ${c.reason}): ${caps}. If this account is on Workers Paid, run the command again with --plan paid.`;
  }
}
