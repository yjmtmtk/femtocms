import { SELF, env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import { findActiveKey } from "../src/core/key-auth";
import { issueChildKey } from "../src/core/keys";
import { paidFetch } from "./fixtures/plan";
import { userCtx, userKey } from "./fixtures/users";

// What an AI client reads, pinned byte for byte: the instructions and the tools/list answer (names, descriptions, argument
// schemas and annotations) of every kind of session that gets tools. A wording change shows as a diff of these files.
// Readers and submitters get no tools (403 on /mcp, see mcp.test.ts).
const K = "fcms_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const free: Fetch = (input, init) => SELF.fetch(input, init);

const clients: Client[] = [];
beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function instructionsOf(key: string, fetch: Fetch = free): Promise<string> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("https://cms.test/mcp"), {
    fetch: (input, init) => fetch(input as string, init),
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  }));
  clients.push(client);
  return client.getInstructions()!;
}

/** The raw tools/list answer, as JSON with two-space indents (what the server sends, not the SDK's parsed copy). */
async function toolsOf(key: string, fetch: Fetch = free): Promise<string> {
  const res = await fetch("https://cms.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(res.status).toBe(200);
  return JSON.stringify((await res.json() as { result: { tools: unknown[] } }).result.tools, null, 2) + "\n";
}

/** An app key of this root key, as a connector's sign-in page makes it (a child key). */
async function appKey(root: string): Promise<string> {
  const parent = (await findActiveKey(env.DB, root))!;
  return (await issueChildKey(userCtx("admin", "u_owner", "owner"), { parentKeyId: parent.keyId, clientId: "https://app.example/c.json", label: "App" }))!.key;
}

const file = (kind: "instructions" | "tools", session: string) =>
  `./__snapshots__/mcp-${kind}-${session}.${kind === "tools" ? "json" : "txt"}`;

async function pin(session: string, key: string, opts: { fetch?: Fetch; tools?: string } = {}): Promise<void> {
  await expect(await instructionsOf(key, opts.fetch)).toMatchFileSnapshot(file("instructions", session));
  await expect(await toolsOf(key, opts.fetch)).toMatchFileSnapshot(file("tools", opts.tools ?? session));
}

describe("what each session reads", () => {
  it("admin: root key, child key (same tools, one more note) and Workers Paid", async () => {
    await pin("admin", K);
    await pin("admin-child", await appKey(K), { tools: "admin" });
    await pin("admin-paid", K, { fetch: paidFetch });
  });

  it("manager", async () => {
    await pin("manager", await userKey("manager", "mia"));
  });

  it("editor", async () => {
    await pin("editor", await userKey("editor", "ed"));
  });

  it("editor with a scope", async () => {
    await pin("editor-scoped", await userKey("editor", "ed", "u_ed", { collections: ["news", "events"] }));
  });

  it("contributor, without and with a scope (same tools)", async () => {
    await pin("contributor", await userKey("contributor", "hanako"));
    await pin("contributor-scoped", await userKey("contributor", "sc", "u_sc", { collections: ["news"] }), { tools: "contributor" });
  });
});
