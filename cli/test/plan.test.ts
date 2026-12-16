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

  it("detectPlan reads every page of subscriptions; a page it cannot read is a failed detection, never a silent Free", async () => {
    const ZONE = { rate_plan: { id: "free", scope: "zone" }, state: "Paid" };
    const zones = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ ...ZONE, id: `z${from + i}` }));
    /** A fake cf answering page N (page 1 without --page) from `pages`, or failing. */
    const paged = (pages: (unknown[] | RunResult)[]) => {
      const calls: string[][] = [];
      const run: Runner = async (args) => {
        calls.push(args);
        const i = args.indexOf("--page");
        const page = pages[i === -1 ? 0 : Number(args[i + 1]) - 1];
        if (page === undefined) return ok("[]");
        return Array.isArray(page) ? ok(JSON.stringify(page)) : page;
      };
      return { run, calls };
    };
    // Workers Paid on page 2 of 50 zone plans.
    const two = paged([zones(50), [ZONE, PAID]]);
    expect(await detectPlan(two.run)).toEqual({ plan: "paid" });
    expect(two.calls).toEqual([
      ["accounts", "subscriptions", "get", "--per-page", "50"],
      ["accounts", "subscriptions", "get", "--per-page", "50", "--page", "2"],
    ]);
    // A full first page, then a short one: Free, read to the end.
    const free = paged([zones(50), zones(3)]);
    expect(await detectPlan(free.run)).toEqual({ plan: "free" });
    expect(free.calls).toHaveLength(2);
    // An exactly full last page is followed by an empty one.
    const exact = paged([zones(50), zones(50, 50)]);
    expect(await detectPlan(exact.run)).toEqual({ plan: "free" });
    expect(exact.calls).toHaveLength(3);
    // Paid on the first page: no more pages are asked for.
    const first = paged([[...zones(49), PAID]]);
    expect(await detectPlan(first.run)).toEqual({ plan: "paid" });
    expect(first.calls).toHaveLength(1);
    // A later page that fails, or cannot be read, is a failed detection with the reason.
    expect(await detectPlan(paged([zones(50), { code: 1, stdout: "", stderr: "unknown flag: --page" }]).run))
      .toEqual({ plan: "free", reason: "could not read page 2 of the subscriptions: unknown flag: --page" });
    expect(await detectPlan(paged([zones(50), ok("not json")]).run))
      .toEqual({ plan: "free", reason: "could not read page 2 of the subscriptions: unreadable answer" });
    // A cf that ignores --page (the same page again) cannot be read to the end.
    expect(await detectPlan(paged([zones(50), zones(50)]).run))
      .toEqual({ plan: "free", reason: "could not read page 2 of the subscriptions: cf answered page 1 again" });
    // No end in sight: it stops after 20 pages (1,000 subscriptions) and says so.
    let n = 0;
    const endless: Runner = async () => ok(JSON.stringify(zones(50, 50 * n++)));
    expect(await detectPlan(endless)).toEqual({ plan: "free", reason: "more than 1,000 subscriptions; only the first 1,000 were read" });
    expect(n).toBe(20);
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
