import { describe, expect, it } from "vitest";
import { FemtoClient } from "../src/client";
import { webhookClear, webhookSet, webhookShow, webhookText } from "../src/commands/webhook";

interface Call { method: string; path: string; json?: unknown }
function server(reply: unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return Response.json(reply);
  }) as typeof fetch;
  return { calls, client: new FemtoClient({ url: "https://cms.test", key: "fcms_x" }, fetchImpl) };
}
const state = { url: "https://hooks.example.com/x", lastSentAt: "2026-12-13T00:00:00.000Z", lastStatus: 200, lastError: null };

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
    expect(webhookText({ url: null, lastSentAt: null, lastStatus: null, lastError: null })).toBe("No webhook is set.");
  });
});
