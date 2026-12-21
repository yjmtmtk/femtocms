import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";
import { appKey, connect } from "./fixtures/mcp";
import { paidFetch } from "./fixtures/plan";
import { userKey } from "./fixtures/users";

// What an AI client reads, pinned byte for byte: the instructions and the tools/list answer (names, descriptions, argument
// schemas and annotations) of every kind of session that gets tools. A wording change shows as a diff of these files.
// Readers and submitters get no tools (403 on /mcp, see mcp.test.ts).

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const free: Fetch = (input, init) => SELF.fetch(input, init);

beforeEach(async () => {
  await withOwner();
});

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

const file = (kind: "instructions" | "tools", session: string) =>
  `./__snapshots__/mcp-${kind}-${session}.${kind === "tools" ? "json" : "txt"}`;

async function pin(session: string, key: string, opts: { paid?: boolean; tools?: string } = {}): Promise<void> {
  await expect((await connect(key, opts)).getInstructions()).toMatchFileSnapshot(file("instructions", session));
  await expect(await toolsOf(key, opts.paid ? paidFetch : free)).toMatchFileSnapshot(file("tools", opts.tools ?? session));
}

describe("what each session reads", () => {
  it("admin: root key, child key (same tools, one more note) and Workers Paid", async () => {
    await pin("admin", K);
    await pin("admin-child", await appKey(K), { tools: "admin" });
    await pin("admin-paid", K, { paid: true });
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

  it("editor in one collection, reader elsewhere", async () => {
    await pin("editor-table", await userKey({ "*": "reader", news: "editor" }, "ted"));
  });

  it("editor everywhere but a reader in one collection (same tools as editor)", async () => {
    await pin("editor-carve-out", await userKey({ "*": "editor", payroll: "reader" }, "pat"), { tools: "editor" });
  });

  it("delegate", async () => {
    await pin("delegate", await userKey({ news: "editor", column: "contributor" }, "dee", "u_dee", { canInvite: true }));
  });

  it("contributor, without and with a scope (same tools)", async () => {
    await pin("contributor", await userKey("contributor", "hanako"));
    await pin("contributor-scoped", await userKey("contributor", "sc", "u_sc", { collections: ["news"] }), { tools: "contributor" });
  });
});
