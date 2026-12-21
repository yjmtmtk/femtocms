import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { app } from "../src/index";
import { MAX_TOOL_LISTS, buildMcpServer, toolListCache } from "../src/mcp/server";
import { countingDb } from "./fixtures/count-db";
import { userCtx, userKey } from "./fixtures/users";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

// tools/list is cached per isolate (0.32.1): a wrong cached list, such as a contributor shown an admin's tools, would be a
// security bug, so every list is checked against one made with an empty cache, byte for byte.

const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;
const LIST = { jsonrpc: "2.0", id: 7, method: "tools/list" };

/** The raw body of a tools/list answer, from the app in this isolate (so it shares the cache the test reads). */
async function listBody(key: string, plan: "free" | "paid" = "free", db?: D1Database): Promise<string> {
  const res = await app.request("https://cms.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify(LIST),
  }, { ...(env as unknown as Env), ...(plan === "paid" ? { PLAN: "paid" } : {}), ...(db ? { DB: db } : {}) }, exec());
  expect(res.status).toBe(200);
  return res.text();
}

/** The same answer with an empty cache: what the SDK converts itself. */
async function fresh(key: string, plan: "free" | "paid" = "free"): Promise<string> {
  toolListCache.clear();
  const body = await listBody(key, plan);
  toolListCache.clear();
  return body;
}

const names = (body: string): string[] => JSON.parse(body).result.tools.map((t: { name: string }) => t.name);

let keys: Record<string, string>;
beforeEach(async () => {
  await withOwner();
  toolListCache.clear();
  keys = {
    admin: K,
    manager: await userKey("manager", "mgr"),
    editor: await userKey("editor", "ed"),
    contributor: await userKey("contributor", "con"),
    scopedEditor: await userKey("editor", "sed", "u_sed", { collections: ["news"] }),
    scopedContributor: await userKey("contributor", "scon", "u_scon", { collections: ["news"] }),
    tableEditor: await userKey({ "*": "reader", news: "editor" }, "ted"),
    delegate: await userKey({ news: "editor", column: "contributor" }, "del", "u_del", { canInvite: true }),
  };
});

describe("tools/list cache", () => {
  it("each rights shape and plan gets its own list, equal byte for byte to an uncached one, whatever was cached before", async () => {
    const callers = Object.keys(keys);
    const plans = ["free", "paid"] as const;
    const expected = new Map<string, string>();
    for (const who of callers) for (const plan of plans) expected.set(`${who}/${plan}`, await fresh(keys[who]!, plan));

    // The lists differ where they must: by rights and by plan. A contributor's rights are the same in some collections; an
    // editor in one collection who reads the rest has the rights of an editor in some collections (publish, no anyMedia).
    const shapes = callers.length - 2;
    expect(new Set(expected.values()).size).toBe(shapes * plans.length);
    expect(expected.get("scopedContributor/free")).toBe(expected.get("contributor/free"));
    expect(expected.get("tableEditor/free")).toBe(expected.get("scopedEditor/free"));
    expect(expected.get("delegate/free")).not.toBe(expected.get("editor/free"));
    expect(expected.get("delegate/free")).not.toBe(expected.get("scopedEditor/free"));
    expect(expected.get("delegate/free")).not.toBe(expected.get("manager/free"));
    expect(names(expected.get("delegate/free")!)).toEqual(expect.arrayContaining(["invite_user", "list_users", "update_user", "remove_user"]));
    expect(names(expected.get("delegate/free")!)).not.toContain("empty_trash");
    expect(names(expected.get("contributor/free")!)).not.toContain("create_collection");
    expect(names(expected.get("admin/free")!)).toContain("create_collection");
    expect(names(expected.get("scopedEditor/free")!)).not.toContain("prune_media");
    expect(names(expected.get("editor/free")!)).toContain("prune_media");
    expect(expected.get("admin/paid")).toContain("1-1000 on this site");
    expect(expected.get("admin/free")).toContain("1-100 on this site");

    // Warm the cache with every list (admin first), then ask each again in a different order: each is its own list.
    toolListCache.clear();
    for (const who of callers) for (const plan of plans) await listBody(keys[who]!, plan);
    for (const who of [...callers].reverse()) {
      for (const plan of plans) expect(await listBody(keys[who]!, plan), `${who}/${plan}`).toBe(expected.get(`${who}/${plan}`));
    }
    expect(toolListCache.size).toBe(shapes * plans.length);
  });

  it("the second request serves the cached answer", async () => {
    const first = await listBody(keys.contributor!);
    expect(toolListCache.size).toBe(1);
    const [cacheKey] = [...toolListCache.keys()];
    toolListCache.set(cacheKey!, { tools: [] });
    expect(JSON.parse(await listBody(keys.contributor!)).result.tools).toEqual([]);
    expect(JSON.parse(first).result.tools.length).toBeGreaterThan(0);
  });

  it("a user whose roles change gets the new rights' list", async () => {
    const asEditor = await fresh(keys.editor!);
    const asManager = await fresh(keys.manager!);
    await listBody(keys.editor!);
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"manager"}' WHERE id = 'u_ed'`).run();
    expect(await listBody(keys.editor!)).toBe(asManager);
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"editor"}' WHERE id = 'u_ed'`).run();
    expect(await listBody(keys.editor!)).toBe(asEditor);
  });

  it("tools/list for a role-table key reads D1 as often as for a plain editor key", async () => {
    const plain = countingDb(env.DB);
    await listBody(keys.editor!, "free", plain.db);
    const table = countingDb(env.DB);
    await listBody(keys.tableEditor!, "free", table.db);
    expect(table.calls.length).toBe(plain.calls.length);
    expect(plain.calls.length).toBeGreaterThan(0);
  });

  it("the cache never holds more than its bound", async () => {
    for (let i = 0; i < MAX_TOOL_LISTS; i++) toolListCache.set(`filler-${i}`, { tools: [] });
    const body = await listBody(keys.admin!);
    expect(toolListCache.size).toBeLessThanOrEqual(MAX_TOOL_LISTS);
    expect(names(body)).toContain("create_collection");
  });

  it("replaces the SDK's own tools/list handler (an SDK that renames it fails here)", async () => {
    const server = buildMcpServer(userCtx("admin", "u_owner", "owner"));
    const handlers = (server.server as unknown as { _requestHandlers: Map<string, (r: unknown, e: unknown) => Promise<unknown>> })._requestHandlers;
    expect(handlers).toBeInstanceOf(Map);
    const list = handlers.get("tools/list")!;
    const first = await list(LIST, {});
    // The SDK's handler converts anew each time; the cache gives back the very same object.
    expect(await list(LIST, {})).toBe(first);
    const next = buildMcpServer(userCtx("admin", "u_owner", "owner"));
    const nextHandlers = (next.server as unknown as { _requestHandlers: typeof handlers })._requestHandlers;
    expect(await nextHandlers.get("tools/list")!(LIST, {})).toBe(first);
  });
});
