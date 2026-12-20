import { SELF, env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEY_STORAGE_LINE } from "../src/core/handover";
import { bootstrapSql } from "../src/core/key-format";
import { findActiveKey } from "../src/core/key-auth";
import { createKey, issueChildKey } from "../src/core/keys";
import { userCtx, userKey } from "./fixtures/users";
import { pinClock } from "./fixtures/clock";

const K = "fcms_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";

const clients: Client[] = [];
async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://cms.test/mcp"), {
    fetch: (input, init) => SELF.fetch(input as string, init),
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Out;
const errorOf = (r: Out) => JSON.parse(r.content[0].text).error;

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

/** A child key of this user's key, as a connector's sign-in page makes it (an app key). */
async function appKey(root: string): Promise<string> {
  const parent = (await findActiveKey(env.DB, root))!;
  const ctx = userCtx("admin", "u_owner", "owner");
  return (await issueChildKey(ctx, { parentKeyId: parent.keyId, clientId: "https://app.example/c.json", label: "App" }))!.key;
}

const ROLES = async () => [
  ["contributor", await userKey("contributor", "hanako")],
  ["editor", await userKey("editor", "ed")],
  ["manager", await userKey("manager", "mia")],
  ["admin", K],
] as const;

const DESCRIPTIONS: Record<string, string> = {
  list_keys:
    "List your own keys, newest first, revoked ones too: your key, the child keys you made for apps, the keys apps got through a sign-in page, and invitations made for you that are not used yet. Shows each key's prefix, never the key. Works only when this session uses your own key: a session connected through a sign-in page holds a child key and gets forbidden. Other people's keys are managed with the CLI or the HTTP API.",
  revoke_key:
    "Revoke one of your own keys (k_...; list_keys shows them), and its child keys with it. Revoking the key this session uses ends this connection. Works only when this session uses your own key (a child key gets forbidden). Other people's keys are managed with the CLI or the HTTP API.",
  rotate_key:
    "Give the key this session uses a new secret: the same id, label, expiry, limits and where rule; the old secret stops working at once. The new key is returned only this once: put it into your own connection settings right away (the MCP client's Authorization header, or femtocms login), tell the person, and never repeat it in a reply or write it into your memory; until then this connection fails. Works only when this session uses your own key: a session connected through a sign-in page holds a child key and gets forbidden (there, the person runs femtocms keys rotate in a terminal).",
  create_child_key:
    "Make a child key of the key this session uses, for one app that sends a key in a header (a server, a script). It acts as you, shares your key's write limits, ends no later than your key, and is revoked with it. The key is returned only this once: put it straight into the app's secret settings, and never repeat it in a reply or write it into your memory. Works only when this session uses your own key (a child key gets forbidden); a reader cannot make child keys.",
};

describe("the four key tools", () => {
  it("every MCP role has them, with the spec's texts, arguments and annotations", async () => {
    for (const [role, key] of await ROLES()) {
      const { tools } = await (await connect(key)).listTools();
      const tool = (n: string) => tools.find((t) => t.name === n)!;
      for (const [name, description] of Object.entries(DESCRIPTIONS)) expect(tool(name).description, `${role} ${name}`).toBe(description);
      const props = (n: string) => tool(n).inputSchema.properties as Record<string, { description?: string }>;
      expect(Object.keys(props("list_keys"))).toEqual([]);
      expect(Object.keys(props("revoke_key")).sort()).toEqual(["id", "message"]);
      expect(props("revoke_key").id!.description).toBe("The key's id (k_...).");
      expect(Object.keys(props("rotate_key")).sort()).toEqual(["message", "revokeChildren"]);
      expect(props("rotate_key").revokeChildren!.description).toBe(
        "true also revokes every child key of this key, in the same step: use it when the key may have leaked, since whoever had it could have made child keys. Default false (they are kept).",
      );
      expect(Object.keys(props("create_child_key")).sort()).toEqual(["expiresAt", "label", "message", "where"]);
      expect(props("create_child_key").label!.description).toBe(
        "Names the app that will use the key, e.g. \"muse-server\" (at most 64 characters). Required.",
      );
      expect(props("create_child_key").expiresAt!.description).toBe(
        "When the child key stops working: a date (ends that UTC day) or a date-time with a zone, no later than your key's expiry. Leave out to copy your key's.",
      );
      expect(props("create_child_key").where!.description).toBe(
        "Where the child key may be used from, inside your key's rule: { ip: [...], host: [...] } (each optional). Leave out to follow your key's rule alone.",
      );
      expect((tool("create_child_key").inputSchema as { required?: string[] }).required).toEqual(["label"]);
      expect(tool("list_keys").annotations?.readOnlyHint, role).toBe(true);
      expect(tool("revoke_key").annotations?.destructiveHint, role).toBe(true);
      expect(tool("rotate_key").annotations?.destructiveHint, role).toBe(true);
      expect(tool("create_child_key").annotations?.destructiveHint, role).toBe(false);
    }
  });

  it("the invite_user description says a new invitation, not a new key", async () => {
    const { tools } = await (await connect(K)).listTools();
    expect(tools.find((t) => t.name === "invite_user")!.description).toMatch(
      /^Give a person access: creates the user when the name is new \(role defaults to editor\), brings back a removed user of that name, or gives an active user a new invitation \(their role never changes here; use update_user\)\. /,
    );
  });

  it("a child key (an app's) is refused by each of them with the HTTP API's text, and nothing is written", async () => {
    const root = await userKey("editor", "ed");
    const app = await appKey(root);
    const rootId = (await findActiveKey(env.DB, root))!.keyId;
    const client = await connect(app);
    const http = await SELF.fetch("https://cms.test/api/keys/rotate", { method: "POST", headers: { Authorization: `Bearer ${app}`, "Content-Type": "application/json" }, body: "{}" });
    expect(http.status).toBe(403);
    const expected = ((await http.json()) as Out).error;
    expect(expected.message).toBe("A child key cannot manage keys");
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>();
    for (const [name, args] of [
      ["list_keys", {}], ["revoke_key", { id: rootId }], ["rotate_key", {}], ["create_child_key", { label: "x" }],
    ] as const) {
      const r = await call(client, name, args);
      expect(r.isError, name).toBe(true);
      expect(errorOf(r), name).toMatchObject({ code: "forbidden", message: expected.message, hint: expected.hint });
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first()).toEqual(before);
    expect(await env.DB.prepare("SELECT revoked_at FROM keys WHERE id = ?").bind(rootId).first()).toEqual({ revoked_at: null });
  });

  it("rotate_key over a root key: a new key comes once, the old one stops, the new one works, the message is logged", async () => {
    for (const [role, key] of await ROLES()) {
      const client = await connect(key);
      const r = await call(client, "rotate_key", { message: `rotate ${role}` });
      expect(r.isError, role).toBeUndefined();
      expect(r.structuredContent.key).toMatch(/^fcms_/);
      expect(r.structuredContent.children).toEqual({ kept: 0, revoked: 0 });
      expect(r.structuredContent.info.id).toMatch(/^k_/);
      const old = await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${key}` } });
      expect(old.status, role).toBe(401);
      const fresh = await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${r.structuredContent.key}` } });
      expect(fresh.status, role).toBe(200);
      const row = await env.DB.prepare("SELECT message, detail FROM activity WHERE action = 'key.rotate' AND target_id = ?")
        .bind(r.structuredContent.info.id).first<{ message: string; detail: string }>();
      expect(row?.message, role).toBe(`rotate ${role}`);
      expect(row?.detail ?? "", role).not.toContain(r.structuredContent.key);
    }
  });

  it("rotate_key with revokeChildren revokes the children in the same step; a non-boolean is refused", async () => {
    const root = await userKey("editor", "ed");
    const app = await appKey(root);
    const client = await connect(root);
    const bad = await call(client, "rotate_key", { revokeChildren: "x" });
    expect(bad.isError).toBe(true);
    const kept = await call(client, "rotate_key", {});
    expect(kept.structuredContent.children).toEqual({ kept: 1, revoked: 0 });
    const client2 = await connect(kept.structuredContent.key);
    const revoked = await call(client2, "rotate_key", { revokeChildren: true });
    expect(revoked.structuredContent.children).toEqual({ kept: 0, revoked: 1 });
    expect((await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${app}` } })).status).toBe(401);
  });

  it("create_child_key makes a child of the session's key; the child works, shares the parent's id, and cannot manage keys", async () => {
    for (const [role, key] of await ROLES()) {
      const client = await connect(key);
      const r = await call(client, "create_child_key", { label: `muse-${role}`, expiresAt: "2999-01-01", message: "for the app" });
      expect(r.isError, role).toBeUndefined();
      expect(r.structuredContent.key).toMatch(/^fcms_/);
      expect(r.structuredContent.info).toMatchObject({ label: `muse-${role}` });
      expect(r.structuredContent.info.expiresAt).toBe("2999-01-02T00:00:00.000Z");
      const child = await connect(r.structuredContent.key);
      expect((await call(child, "list_keys")).isError, role).toBe(true);
      expect((await call(child, "create_child_key", { label: "x" })).isError, role).toBe(true);
    }
    const bad = await call(await connect(K), "create_child_key", {});
    expect(bad.isError).toBe(true);
    const wide = await call(await connect(K), "create_child_key", { label: "x", where: { ip: ["203.0.113.0/24"], extra: 1 } });
    expect(wide.isError).toBe(true);
  });

  it("create_child_key with a where rule: one inside the parent's rule is stored, a wider one is refused with the 0.32.0 forbidden text", async () => {
    await userKey("editor", "ed");
    const parent = (await createKey(userCtx("admin", "u_owner", "owner"), "u_ed", { where: { host: ["cms.test"] } })).key;
    const client = await connect(parent);
    const inside = await call(client, "create_child_key", { label: "app", where: { host: ["cms.test"] } });
    expect(inside.isError).toBeUndefined();
    expect(inside.structuredContent.info.where).toEqual({ host: ["cms.test"] });
    const stored = await env.DB.prepare("SELECT where_rule FROM keys WHERE id = ?").bind(inside.structuredContent.info.id).first<{ where_rule: string }>();
    expect(JSON.parse(stored!.where_rule)).toEqual({ host: ["cms.test"] });
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
    for (const where of [{ host: ["cms.test", "other.example"] }, { ip: ["203.0.113.0/24"] }, { host: ["other.example"] }]) {
      const wide = await call(client, "create_child_key", { label: "wide", where });
      expect(wide.isError).toBe(true);
      expect(errorOf(wide)).toMatchObject({
        code: "forbidden", message: "A key limited to some places can only make keys limited to the same places or fewer",
        hint: "Leave where out to copy your key's rule, or give IP ranges and host names inside it. A key without a rule can give any.",
      });
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n).toBe(before);
  });

  it("create_child_key refuses a reader's session as the HTTP API does (a reader has no MCP, so the core stays the guard)", async () => {
    const reader = await userKey("reader", "rita");
    const res = await SELF.fetch("https://cms.test/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${reader}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("list_keys and revoke_key act on the session user's own keys only, even for a manager and an admin", async () => {
    const manager = await userKey("manager", "mia");
    const other = await userKey("editor", "ed");
    const otherId = (await findActiveKey(env.DB, other))!.keyId;
    for (const key of [manager, K]) {
      const client = await connect(key);
      const list = await call(client, "list_keys");
      expect(list.isError).toBeUndefined();
      const ids = (list.structuredContent.items as { id: string; user?: string }[]).map((i) => i.id);
      expect(ids).not.toContain(otherId);
      expect(ids).toContain((await findActiveKey(env.DB, key))!.keyId);
      const refused = await call(client, "revoke_key", { id: otherId });
      expect(refused.isError).toBe(true);
      expect(errorOf(refused).code).toBe("not_found");
    }
    expect((await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${other}` } })).status).toBe(200);
  });

  it("revoke_key revokes an own child key and its children; revoking the session's own key ends the connection", async () => {
    const root = await userKey("editor", "ed");
    const client = await connect(root);
    const child = await call(client, "create_child_key", { label: "app" });
    const revoked = await call(client, "revoke_key", { id: child.structuredContent.info.id, message: "app retired" });
    expect(revoked.isError).toBeUndefined();
    expect(revoked.structuredContent.revokedAt).toEqual(expect.any(String));
    expect((await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${child.structuredContent.key}` } })).status).toBe(401);
    const listed = await call(client, "list_keys");
    expect((listed.structuredContent.items as { id: string }[]).map((i) => i.id)).toContain(child.structuredContent.info.id);
    const own = await call(client, "revoke_key", { id: (await findActiveKey(env.DB, root))!.keyId });
    expect(own.isError).toBeUndefined();
    expect((await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${root}` } })).status).toBe(401);
  });

  it("the three write tools count one write each; list_keys does not", async () => {
    pinClock(); // every write in one UTC minute
    const key = await userKey("editor", "limited");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE user_id = 'u_limited'").bind('[{"count":2,"per":"minute"}]').run();
    const client = await connect(key);
    for (let i = 0; i < 3; i++) expect((await call(client, "list_keys")).isError).toBeUndefined();
    expect((await call(client, "create_child_key", { label: "a" })).isError).toBeUndefined();
    const second = await call(client, "create_child_key", { label: "b" });
    expect(second.isError).toBeUndefined();
    const refused = await call(client, "create_child_key", { label: "c" });
    expect(errorOf(refused)).toMatchObject({ code: "rate_limited" });
    expect(errorOf(await call(client, "rotate_key"))).toMatchObject({ code: "rate_limited" });
    expect(errorOf(await call(client, "revoke_key", { id: "k_none" }))).toMatchObject({ code: "rate_limited" });
    expect((await call(client, "list_keys")).isError).toBeUndefined();
  });
});

describe("instructions", () => {
  const KEYS_NOTE =
    `Keys: ${KEY_STORAGE_LINE} Never repeat a key or an invitation in a reply. ` +
    "rotate_key, create_child_key, list_keys and revoke_key act on your own keys, and only when this session uses your own key, not a child key (a session connected through a sign-in page holds a child key). " +
    "An invitation (fcmsi_...) is not a key: the person it was made for exchanges it once (npx femtocms login --url <site> --key <invitation>, a connector's sign-in page, or POST /api/keys/redeem).";
  const MESSAGE_START = "Every write tool takes message:";

  it("KEYS_NOTE is in every role's instructions, right before the message note", async () => {
    for (const [role, key] of await ROLES()) {
      const text = (await connect(key)).getInstructions()!;
      expect(text, role).toContain(KEYS_NOTE);
      const lines = text.split("\n");
      const at = lines.indexOf(KEYS_NOTE);
      expect(lines[at + 1]!.startsWith(MESSAGE_START), role).toBe(true);
    }
  });

  it("the non-admin 'You can' list has the keys line after the media lines; the admin line names other people's keys", async () => {
    const line = "- rotate your own key, make child keys for apps, and list and revoke your own keys (rotate_key, create_child_key, list_keys, revoke_key)";
    for (const [role, key] of await ROLES()) {
      const text = (await connect(key)).getInstructions()!;
      if (role === "admin") {
        expect(text).not.toContain(line);
        expect(text).toContain("There are no MCP tools for other people's keys or the rebuild webhook: use the CLI or the HTTP API with your own key (a child key cannot).");
        expect(text).not.toContain("Listing and revoking single keys");
      } else {
        const lines = text.split("\n");
        const at = lines.indexOf(line);
        expect(at, role).toBeGreaterThan(0);
        expect(lines[at - 1], role).toMatch(/media/);
      }
    }
  });
});
