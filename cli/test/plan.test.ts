import { describe, expect, it } from "vitest";
import { detectPlan, isWorkersPaid, parsePlanFlag, planLine, resolvePlan } from "../src/deploy/plan";
import type { RunResult, Runner } from "../src/deploy/tools";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const PAID = { rate_plan: { id: "workers_paid", scope: "account" }, state: "Paid" };

/** A fake cf answering every call with `reply`, recording the args. */
function cf(reply: RunResult) {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    return reply;
  };
  return { run, calls };
}

describe("detectPlan", () => {
  it("detectPlan reads workers_paid at account scope", async () => {
    const paid = cf(ok(JSON.stringify([PAID])));
    expect(await detectPlan(paid.run)).toEqual({ plan: "paid" });
    expect(paid.calls).toEqual([["accounts", "subscriptions", "get", "--per-page", "50"]]);
    expect(await detectPlan(cf(ok(JSON.stringify({ result: [PAID] }))).run)).toEqual({ plan: "paid" });
    // A banner around the JSON is fine.
    expect(await detectPlan(cf(ok(`Fetching…\n${JSON.stringify([PAID])}\n`)).run)).toEqual({ plan: "paid" });
    for (const subs of [
      [{ rate_plan: { id: "teams_free", scope: "account" }, state: "Paid" }],
      [{ rate_plan: { id: "free", scope: "zone" }, state: "Paid" }],
      [{ ...PAID, state: "Cancelled" }],
      [{ rate_plan: { id: "workers_paid", scope: "zone" }, state: "Paid" }],
      [],
    ]) {
      expect(await detectPlan(cf(ok(JSON.stringify(subs))).run), JSON.stringify(subs)).toEqual({ plan: "free" });
    }
  });

  it("a failed or unreadable answer is Free with a reason, and never throws", async () => {
    expect(await detectPlan(cf({ code: 1, stdout: "", stderr: "Authentication error\nmore detail" }).run))
      .toEqual({ plan: "free", reason: "Authentication error" });
    expect(await detectPlan(cf(ok("not json at all")).run)).toEqual({ plan: "free", reason: "unreadable answer" });
    expect(await detectPlan(cf(ok(JSON.stringify({ result: "x" }))).run)).toEqual({ plan: "free", reason: "unreadable answer" });
    const throwing: Runner = async () => {
      throw new Error("spawn cf ENOENT");
    };
    expect(await detectPlan(throwing)).toEqual({ plan: "free", reason: "spawn cf ENOENT" });
  });

  it("isWorkersPaid needs workers_paid, account scope and Paid together", () => {
    expect(isWorkersPaid([PAID])).toBe(true);
    expect(isWorkersPaid([{ ...PAID, rate_plan: { id: "workers_paid" } }])).toBe(false);
    expect(isWorkersPaid("x")).toBe(false);
    expect(isWorkersPaid([null, 1, PAID])).toBe(true);
  });
});

describe("resolvePlan", () => {
  it("--plan wins and runs no detection; a detection wins over the stored plan", async () => {
    const none = cf(ok(JSON.stringify([PAID])));
    expect(await resolvePlan(none.run, "free", "paid")).toEqual({ plan: "free", source: "flag" });
    expect(none.calls).toEqual([]);
    expect(await resolvePlan(cf(ok("[]")).run, undefined, "paid")).toEqual({ plan: "free", source: "detected" });
    expect(await resolvePlan(cf(ok(JSON.stringify([PAID]))).run)).toEqual({ plan: "paid", source: "detected" });
  });

  it("a failed detection uses the stored plan when there is one, else Free", async () => {
    const failing = cf({ code: 1, stdout: "", stderr: "Missing permission" }).run;
    expect(await resolvePlan(failing, undefined, "paid")).toEqual({ plan: "paid", source: "stored", reason: "Missing permission" });
    expect(await resolvePlan(failing)).toEqual({ plan: "free", source: "failed", reason: "Missing permission" });
  });
});

describe("parsePlanFlag and planLine", () => {
  it("parsePlanFlag takes free or paid", () => {
    expect(parsePlanFlag("free")).toBe("free");
    expect(parsePlanFlag("paid")).toBe("paid");
    expect(() => parsePlanFlag("pro")).toThrow('--plan must be free or paid (received "pro")');
    expect(() => parsePlanFlag("Paid")).toThrow('--plan must be free or paid (received "Paid")');
  });

  it("planLine gives the exact lines", () => {
    expect(planLine({ plan: "paid", source: "detected" })).toBe("Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000");
    expect(planLine({ plan: "paid", source: "flag" })).toBe("Workers plan: Paid (--plan): lists up to 1,000, batches up to 1,000");
    expect(planLine({ plan: "free", source: "detected" })).toBe("Workers plan: Free (detected): lists up to 100, batches up to 100");
    expect(planLine({ plan: "free", source: "failed", reason: "Authentication error" })).toBe(
      "Workers plan: Free (could not detect it: Authentication error): lists up to 100, batches up to 100. " +
        "If this account is on Workers Paid, run the command again with --plan paid.",
    );
    expect(planLine({ plan: "paid", source: "stored", reason: "Missing permission" })).toBe(
      "Workers plan: Paid (as stored by the last deploy or upgrade; could not detect it: Missing permission): lists up to 1,000, batches up to 1,000. " +
        "If the account's plan has changed, run the command again with --plan free or --plan paid.",
    );
  });
});
