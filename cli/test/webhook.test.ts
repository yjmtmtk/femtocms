import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FemtoClient } from "../src/client";
import { runWebhookCommand, webhookClear, webhookSet, webhookShow, webhookText } from "../src/commands/webhook";
import type { RunResult, Runner } from "../src/deploy/tools";

interface Call { method: string; path: string; json?: unknown }
function server(reply: unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return Response.json(reply);
  }) as typeof fetch;
  return { calls, client: new FemtoClient({ url: "https://cms.test", key: "fcms_x" }, fetchImpl) };
}
const state = { url: "https://hooks.example.com/x", lastSentAt: "2026-12-13T00:00:00.000Z", lastAttemptAt: "2026-12-13T00:00:00.000Z", lastStatus: 200, lastError: null };

describe("webhook command", () => {
  it("show, set and clear call GET, PUT { url } and DELETE /api/webhook", async () => {
    const s = server(state);
    await webhookShow(s.client);
    await webhookSet(s.client, "https://hooks.example.com/x");
    await webhookClear(s.client);
    expect(s.calls).toEqual([
      { method: "GET", path: "/api/webhook", json: undefined },
      { method: "PUT", path: "/api/webhook", json: { url: "https://hooks.example.com/x" } },
      { method: "DELETE", path: "/api/webhook", json: undefined },
    ]);
  });

  it("the human text names the URL and the last delivery", () => {
    expect(webhookText(state)).toBe("Webhook: https://hooks.example.com/x\nLast sent: 2026-12-13T00:00:00.000Z (HTTP 200)");
    expect(webhookText({ ...state, lastError: "HTTP 500", lastStatus: 500 })).toContain("Last error: HTTP 500");
    // Failures only: never sent, but the attempts show.
    expect(webhookText({ ...state, lastSentAt: null, lastAttemptAt: "2026-12-13T00:03:00.000Z", lastStatus: 404, lastError: "HTTP 404 (gave up after 3 attempts)" }))
      .toBe("Webhook: https://hooks.example.com/x\nLast sent: never\nLast attempt: 2026-12-13T00:03:00.000Z (HTTP 404)\nLast error: HTTP 404 (gave up after 3 attempts)");
    expect(webhookText({ ...state, lastSentAt: null, lastAttemptAt: null })).toBe("Webhook: https://hooks.example.com/x\nLast sent: never");
    expect(webhookText({ url: null, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null })).toBe("No webhook is set.");
  });
});

const SITE = { workerName: "cafe", d1Id: "db-1", bucket: "femtocms-cafe", accountId: "acc1" };
const PROD = { name: "cafe", profile: { url: "https://cms.test", key: "fcms_x", site: SITE } };
const empty = { url: null, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null };

/** A fake cf: records each call with its account and the Build Output it found, answering with `reply`. */
function fakeCf(reply: RunResult) {
  const calls: { args: string[]; account?: string; triggers?: unknown }[] = [];
  const run: Runner = async (args, opts) => {
    const config = opts?.cwd ? join(opts.cwd, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json") : "";
    calls.push({
      args, account: opts?.env?.CLOUDFLARE_ACCOUNT_ID,
      triggers: config && existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).triggers : undefined,
    });
    return reply;
  };
  return { calls, cf: async () => run };
}

describe("runWebhookCommand", () => {
  it("the webhook keeps PLAN", async () => {
    const plans: unknown[] = [];
    const run: Runner = async (_args, opts) => {
      const config = join(opts!.cwd!, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json");
      plans.push(JSON.parse(readFileSync(config, "utf8")).env.PLAN);
      return { code: 0, stdout: "", stderr: "" };
    };
    const paid = { ...PROD, profile: { ...PROD.profile, site: { ...SITE, plan: "paid" as const } } };
    await runWebhookCommand({ target: paid, url: "https://hooks.example.com/x", cf: async () => run, client: server(state).client, log: () => {} });
    await runWebhookCommand({ target: paid, clear: true, cf: async () => run, client: server(empty).client, log: () => {} });
    await runWebhookCommand({ target: PROD, url: "https://hooks.example.com/x", cf: async () => run, client: server(state).client, log: () => {} });
    expect(plans).toEqual([{ type: "text", value: "paid" }, { type: "text", value: "paid" }, { type: "text", value: "free" }]);
  });

  it("set against production: PUT validates the URL first, then cf registers the minute schedule on that Worker", async () => {
    const s = server(state);
    const cf = fakeCf({ code: 0, stdout: "schedule: * * * * *", stderr: "" });
    const logs: string[] = [];
    const out = await runWebhookCommand({ target: PROD, url: "https://hooks.example.com/x", cf: cf.cf, client: s.client, log: (m) => logs.push(m) });
    expect(out).toEqual(state);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/webhook"]);
    expect(cf.calls).toEqual([{ args: ["workers", "triggers", "deploy", "--prebuilt"], account: "acc1", triggers: [{ type: "scheduled", schedule: "* * * * *" }] }]);
    expect(logs.join("\n")).toMatch(/minute schedule/);
  });

  it("a URL the site refuses never reaches cf", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init?.method ?? "GET");
      return Response.json({ error: { code: "validation_failed", message: "Invalid input", issues: [{ path: "url", message: "url must start with https://" }] } }, { status: 422 });
    }) as typeof fetch;
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    await expect(runWebhookCommand({
      target: PROD, url: "http://x.test", cf: cf.cf, client: new FemtoClient(PROD.profile, fetchImpl), log: () => {},
    })).rejects.toThrow();
    expect(calls).toEqual(["PUT"]);
    expect(cf.calls).toEqual([]);
  });

  it("when cf cannot register the schedule (e.g. the account's Cron Trigger limit), the URL is cleared again and the error carries cf's words and the Free-plan hint", async () => {
    const s = server(empty);
    const cf = fakeCf({ code: 1, stdout: "", stderr: "You have exceeded the limit of 5 cron triggers." });
    const err = await runWebhookCommand({ target: PROD, url: "https://hooks.example.com/x", cf: cf.cf, client: s.client, log: () => {} })
      .then(() => undefined, (e: Error) => e);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/webhook", "DELETE /api/webhook"]);
    expect(err?.message).toContain("You have exceeded the limit of 5 cron triggers.");
    expect(err?.message).toContain("the webhook was removed again");
    expect(err?.message).toContain("Workers Free allows 5 Cron Triggers per account (Workers Paid 1,000).");
  });

  it("--clear removes the URL, then swaps the minute schedule for a yearly one (cf cannot remove a schedule); the slot note stays", async () => {
    const s = server(empty);
    const cf = fakeCf({ code: 0, stdout: "schedule: 0 0 1 1 *", stderr: "" });
    const logs: string[] = [];
    expect(await runWebhookCommand({ target: PROD, clear: true, cf: cf.cf, client: s.client, log: (m) => logs.push(m) })).toEqual(empty);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api/webhook"]);
    expect(cf.calls).toEqual([{ args: ["workers", "triggers", "deploy", "--prebuilt"], account: "acc1", triggers: [{ type: "scheduled", schedule: "0 0 1 1 *" }] }]);
    const text = logs.join("\n");
    expect(text).toContain("once a year");
    expect(text).toMatch(/Cron Trigger slot/);
    expect(text).toContain("Workers & Pages");
    expect(text).toContain("cafe");
  });

  it("--clear when cf fails: the URL stays cleared, cf's error is printed, and the minute schedule is said to be harmless", async () => {
    const s = server(empty);
    const cf = fakeCf({ code: 1, stdout: "", stderr: "Authentication error" });
    const logs: string[] = [];
    expect(await runWebhookCommand({ target: PROD, clear: true, cf: cf.cf, client: s.client, log: (m) => logs.push(m) })).toEqual(empty);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api/webhook"]);
    const text = logs.join("\n");
    expect(text).toContain("Authentication error");
    expect(text).toMatch(/minute schedule may still be registered/);
    expect(text).toMatch(/harmless/);
  });

  it("--clear through a connection with no Cloudflare details clears the URL and says the schedule could not be changed", async () => {
    const s = server(empty);
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    const logs: string[] = [];
    const bare = { name: "env", profile: { url: "https://cms.test", key: "fcms_x" } };
    expect(await runWebhookCommand({ target: bare, clear: true, cf: cf.cf, client: s.client, log: (m) => logs.push(m) })).toEqual(empty);
    expect(s.calls.map((c) => c.method)).toEqual(["DELETE"]);
    expect(cf.calls).toEqual([]);
    expect(logs.join("\n")).toMatch(/could not be changed/);
  });

  it("show only reads", async () => {
    const s = server(state);
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    expect(await runWebhookCommand({ target: PROD, cf: cf.cf, client: s.client, log: () => {} })).toEqual(state);
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    expect(cf.calls).toEqual([]);
  });

  it("a production profile named local is not the local site: show and set work (the local flag decides, not the name)", async () => {
    const s = server(state);
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    const named = { ...PROD, name: "local" };
    expect(await runWebhookCommand({ target: named, cf: cf.cf, client: s.client, log: () => {} })).toEqual(state);
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("the local site is refused before any request: dev runs no cron", async () => {
    const s = server(state);
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    const local = { name: "local", profile: { url: "http://127.0.0.1:8787", key: "fcms_x" }, local: true as const };
    for (const o of [{}, { url: "https://hooks.example.com/x" }, { clear: true }]) {
      await expect(runWebhookCommand({ target: local, ...o, cf: cf.cf, client: s.client, log: () => {} }))
        .rejects.toThrow(/only in production.*femtocms dev runs no cron/s);
    }
    expect(s.calls).toEqual([]);
    expect(cf.calls).toEqual([]);
  });

  it("setting through a connection with no Cloudflare details (login, environment) is refused before the PUT", async () => {
    const s = server(state);
    const cf = fakeCf({ code: 0, stdout: "", stderr: "" });
    const bare = { name: "env", profile: { url: "https://cms.test", key: "fcms_x" } };
    await expect(runWebhookCommand({ target: bare, url: "https://hooks.example.com/x", cf: cf.cf, client: s.client, log: () => {} }))
      .rejects.toThrow(/femtocms deploy/);
    expect(s.calls).toEqual([]);
    expect(await runWebhookCommand({ target: bare, cf: cf.cf, client: s.client, log: () => {} })).toEqual(state); // show still works
  });
});
