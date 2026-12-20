import { SELF, env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import { findActiveKey } from "../src/core/key-auth";
import { issueChildKey } from "../src/core/keys";
import { userCtx, userKey } from "./fixtures/users";

// 0.34.0: a child key (an app key from an MCP sign-in page, or an own child key) reaches at most what a manager reaches,
// and manages no keys but invitations, on every channel. A root key acts per its role on every channel.

const K = "fcms_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

const api = (method: string, path: string, key: string, body?: unknown) =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Out });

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
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Out;
const errorOf = (r: Out) => JSON.parse(r.content[0].text).error;

/** An app key of this root key, as a connector's sign-in page makes it. */
async function appKey(root: string): Promise<string> {
  const parent = (await findActiveKey(env.DB, root))!;
  return (await issueChildKey(userCtx("admin", "u_owner", "owner"), { parentKeyId: parent.keyId, clientId: "https://app.example/c.json", label: "App" }))!.key;
}
/** An own child key of this root key (keys create --child). */
async function ownChild(root: string): Promise<string> {
  const { status, body } = await answer(await api("POST", "/api/keys", root, { label: "script" }));
  expect(status).toBe(201);
  return body.key;
}

const CHILD_HINT =
  "Use your own key, not an app's: an admin's own key reaches admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a header). An app connected through an MCP sign-in page holds a child key.";
const OUT_OF_REACH = { code: "forbidden", message: "A child key reaches only managers, editors and contributors", hint: CHILD_HINT };
const CANNOT_GIVE = { code: "forbidden", message: "A child key gives only the roles manager, editor and contributor", hint: CHILD_HINT };
const NO_KEYS = {
  code: "forbidden", message: "A child key cannot manage keys",
  hint: "Use your own key, not an app's: manage keys from a terminal (femtocms keys) or with your own key over the HTTP API; a child key may still invite people. An app connected through an MCP sign-in page holds a child key.",
};
const NO_WEBHOOK = {
  code: "forbidden", message: "A child key cannot use the rebuild webhook",
  hint: "Use your own admin key, not an app's (a terminal or script using this same key is refused too). A child key reaches at most what a manager reaches.",
};
const NO_TRANSFER = {
  code: "forbidden", message: "A child key cannot export or import",
  hint: "An export holds every user and key hash and an import makes users and keys: use your own admin key, not an app's (femtocms export and femtocms import in a terminal).",
};

let edKey: string;
let edKeyId: string;
beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
  await userKey("admin", "adm");
  await userKey("reader", "web");
  edKey = await userKey("editor", "ed");
  edKeyId = (await findActiveKey(env.DB, edKey))!.keyId;
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

const snapshot = async () => ({
  users: (await env.DB.prepare("SELECT * FROM users ORDER BY id").all()).results,
  keys: (await env.DB.prepare("SELECT id, user_id, hash, label, revoked_at, where_rule, parent_key_id FROM keys ORDER BY id").all()).results,
  settings: (await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'webhook%' ORDER BY key").all()).results,
});

describe("an admin's child key over the HTTP API", () => {
  it("is refused for other people's keys, the webhook, export and import, and capped for people; nothing is written", async () => {
    for (const child of [await appKey(K), await ownChild(K)]) {
      const before = await snapshot();
      for (const [method, path, body, refusal] of [
        ["GET", "/api/keys", undefined, NO_KEYS],
        ["GET", "/api/keys?user=ed", undefined, NO_KEYS],
        ["DELETE", `/api/keys/${edKeyId}`, undefined, NO_KEYS],
        ["PATCH", `/api/keys/${edKeyId}`, { where: { host: ["cms.test"] } }, NO_KEYS],
        ["POST", "/api/users/ed/keys", {}, NO_KEYS],
        ["POST", "/api/users/ed/keys", { replace: true }, NO_KEYS],
        ["GET", "/api/webhook", undefined, NO_WEBHOOK],
        ["PUT", "/api/webhook", { url: "https://hooks.example/x" }, NO_WEBHOOK],
        ["DELETE", "/api/webhook", undefined, NO_WEBHOOK],
        ["GET", "/api/export", undefined, NO_TRANSFER],
        ["POST", "/api/import", { data: { format: "femtocms-export", version: 1 } }, NO_TRANSFER],
        ["POST", "/api/users", { name: "boss", role: "admin" }, CANNOT_GIVE],
        ["POST", "/api/users", { name: "svc", role: "reader" }, CANNOT_GIVE],
        ["PATCH", "/api/users/ed", { role: "admin" }, CANNOT_GIVE],
        ["PATCH", "/api/users/adm", { name: "adm2" }, OUT_OF_REACH],
        ["PATCH", "/api/users/owner", { name: "boss" }, OUT_OF_REACH],
        ["DELETE", "/api/users/adm", undefined, OUT_OF_REACH],
        ["DELETE", "/api/users/web", undefined, OUT_OF_REACH],
        ["POST", "/api/users/adm/keys", { invitation: true }, OUT_OF_REACH],
      ] as const) {
        const got = await answer(await api(method, path, child, body));
        expect(got, `${method} ${path} ${JSON.stringify(body)}`).toEqual({ status: 403, body: { error: refusal } });
        expect(await snapshot(), `${method} ${path}`).toEqual(before);
      }
      // A manager's reach stays: managers, editors and contributors, and invitations for them.
      expect((await answer(await api("PATCH", "/api/users/ed", child, { role: "manager" }))).body.user).toMatchObject({ name: "ed", role: "manager" });
      expect((await answer(await api("PATCH", "/api/users/ed", child, { role: "editor" }))).status).toBe(200);
      const invited = await answer(await api("POST", "/api/users/ed/keys", child, { invitation: true }));
      expect(invited.status).toBe(201);
      expect(invited.body.invitation).toMatch(/^fcmsi_/);
    }
  });

  it("the same answers come from the root key's role on every channel: the root key does all of it", async () => {
    expect((await api("GET", "/api/keys", K)).status).toBe(200);
    expect((await api("GET", "/api/webhook", K)).status).toBe(200);
    expect((await api("GET", "/api/export", K)).status).toBe(200);
    expect((await answer(await api("PATCH", "/api/users/adm", K, { name: "adm2" }))).body.user).toMatchObject({ name: "adm2", role: "admin" });
    expect((await api("POST", "/api/users/ed/keys", K, {})).status).toBe(201);
  });
});

describe("a manager's child key", () => {
  it("manages no other people's keys over HTTP, but keeps a manager's reach for people and invitations", async () => {
    const mia = await userKey("manager", "mia");
    expect((await api("GET", "/api/keys", mia)).status).toBe(200); // the root key: unchanged
    const child = await appKey(mia);
    const before = await snapshot();
    for (const [method, path, body] of [
      ["GET", "/api/keys", undefined],
      ["DELETE", `/api/keys/${edKeyId}`, undefined],
      ["PATCH", `/api/keys/${edKeyId}`, { where: null }],
      ["POST", "/api/users/ed/keys", {}],
    ] as const) {
      expect(await answer(await api(method, path, child, body)), `${method} ${path}`).toEqual({ status: 403, body: { error: NO_KEYS } });
    }
    expect(await snapshot()).toEqual(before);
    // The webhook answers a manager's child key as it answers a manager: the admin role is needed.
    expect((await answer(await api("GET", "/api/webhook", child))).body.error).toMatchObject({ code: "forbidden", message: "This operation requires the admin role" });
    expect((await api("POST", "/api/users/ed/keys", child, { invitation: true })).status).toBe(201);
    expect((await answer(await api("PATCH", "/api/users/adm", child, { name: "x" }))).body.error).toMatchObject({ code: "forbidden", message: "A manager cannot change an admin" });
  });
});

describe("the same key over MCP", () => {
  it("an admin's app key gets the same refusals from the people tools as over HTTP", async () => {
    const client = await connect(await appKey(K));
    const before = await snapshot();
    for (const [name, args, refusal] of [
      ["invite_user", { user: "newbie", role: "admin" }, CANNOT_GIVE],
      ["invite_user", { user: "adm" }, OUT_OF_REACH],
      ["invite_user", { user: "owner", replace: true }, OUT_OF_REACH],
      ["update_user", { user: "ed", role: "admin" }, CANNOT_GIVE],
      ["update_user", { user: "adm", name: "adm2" }, OUT_OF_REACH],
      ["remove_user", { user: "web" }, OUT_OF_REACH],
    ] as const) {
      const r = await call(client, name, args);
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(errorOf(r), `${name} ${JSON.stringify(args)}`).toEqual(refusal);
      expect(await snapshot()).toEqual(before);
    }
    expect((await call(client, "update_user", { user: "ed", role: "manager" })).structuredContent.user).toMatchObject({ role: "manager" });
  });

  it("an admin's root key in a header is a full admin for people and the activity log", async () => {
    const client = await connect(K);
    expect((await call(client, "update_user", { user: "adm", name: "adm2" })).structuredContent.user).toMatchObject({ name: "adm2", role: "admin" });
    const invited = await call(client, "invite_user", { user: "boss", role: "admin" });
    expect(invited.isError).toBeUndefined();
    expect(invited.structuredContent.user).toMatchObject({ name: "boss", role: "admin" });
    expect((await call(client, "remove_user", { user: "web" })).structuredContent.user).toMatchObject({ name: "web", removedAt: expect.any(String) });
    // The owner's rows show their key and connection, and key rows of admins' keys are there.
    const items = (await call(client, "list_activity", {})).structuredContent.items as Out[];
    expect(items.some((i) => i.user === "owner" && i.keyId !== null)).toBe(true);
    expect(items.some((i) => i.action === "key.create" && i.detail?.user === "boss")).toBe(true);
  });

  it("list_activity over MCP equals GET /api/activity for the same key: a manager's view for a child key, everything for the root key", async () => {
    await call(await connect(K), "invite_user", { user: "boss", role: "admin" });
    const child = await appKey(K);
    const byMcp = async (key: string) => (await call(await connect(key), "list_activity", {})).structuredContent;
    const byHttp = async (key: string) => (await answer(await api("GET", "/api/activity", key))).body;
    const childView = await byHttp(child);
    expect(await byMcp(child)).toEqual(childView);
    expect(await byMcp(K)).toEqual(await byHttp(K));
    // The child sees no admin's key rows and no admin's key or connection; the root key does.
    expect(childView.items.some((i: Out) => i.action === "key.create" && i.detail?.user === "boss")).toBe(false);
    expect(childView.items.filter((i: Out) => i.user === "owner").every((i: Out) => i.keyId === null && i.connection === null)).toBe(true);
    const mia = await userKey("manager", "mia");
    expect(await byHttp(child)).toEqual({ ...(await byHttp(mia)) });
  });

  it("the admin instructions name the cap only for a child key, and every admin hears that other people's keys and the webhook have no tools", async () => {
    const CHILD_LINE =
      "This session holds a child key (an app's key), which reaches at most what a manager reaches: invite_user, update_user and remove_user act only on managers, editors and contributors and give only those roles, and list_activity reads as a manager reads. Admins (the owner included), readers and submitters are managed with your own key: the CLI, the HTTP API, or MCP with that key in a header.";
    const NO_TOOLS = "There are no MCP tools for other people's keys or the rebuild webhook: use the CLI or the HTTP API with your own key (a child key cannot).";
    const root = (await connect(K)).getInstructions()!;
    const child = (await connect(await appKey(K))).getInstructions()!;
    expect(child).toContain(CHILD_LINE);
    expect(root).not.toContain(CHILD_LINE);
    for (const text of [root, child]) {
      expect(text).toContain(NO_TOOLS);
      expect(text).not.toMatch(/Over MCP/);
    }
    // A manager's reach does not depend on the key, so a manager's instructions are the same for both.
    const mia = await userKey("manager", "mia");
    expect((await connect(await appKey(mia))).getInstructions()).toBe((await connect(mia)).getInstructions());
  });
});

describe("review fixes", () => {
  it("a child key never invites its own user: no new root key for itself, no replace that locks its person out", async () => {
    const mia = await userKey("manager", "mia");
    const child = await appKey(mia);
    const before = await snapshot();
    for (const body of [{ invitation: true }, { invitation: true, replace: true }]) {
      expect(await answer(await api("POST", "/api/users/mia/keys", child, body)), JSON.stringify(body)).toEqual({ status: 403, body: { error: NO_KEYS } });
    }
    const client = await connect(child);
    for (const args of [{ user: "mia" }, { user: "u_mia", replace: true }]) {
      const r = await call(client, "invite_user", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(errorOf(r)).toEqual(NO_KEYS);
    }
    expect(await snapshot()).toEqual(before);
    expect((await api("GET", "/api/keys", mia)).status).toBe(200);
    // The root key may still invite its own user (as before).
    expect((await api("POST", "/api/users/mia/keys", mia, { invitation: true })).status).toBe(201);
  });

  it("a child key cannot upload import files, and its refused import deletes no file", async () => {
    const child = await appKey(K);
    const id = "m_0123456789ab";
    await env.MEDIA.put(`media/${id}`, "kept");
    const put = await SELF.fetch(`https://cms.test/api/media/${id}?filename=a.txt`, {
      method: "PUT", headers: { Authorization: `Bearer ${child}`, "Content-Type": "text/plain", "Content-Length": "3" }, body: "new",
    });
    expect(await answer(put)).toEqual({ status: 403, body: { error: NO_TRANSFER } });
    const session = await answer(await api("POST", "/api/media/uploads", child, { filename: "a.txt", size: 3, importId: id }));
    expect(session).toEqual({ status: 403, body: { error: NO_TRANSFER } });
    const imported = await answer(await api("POST", "/api/import", child, { data: { format: "femtocms-export", version: 1, media: [{ id }] } }));
    expect(imported).toEqual({ status: 403, body: { error: NO_TRANSFER } });
    expect(await (await env.MEDIA.get(`media/${id}`))!.text()).toBe("kept");
  });

  it("a child key of a key with limits hears that a child key cannot manage keys, as on PATCH", async () => {
    await userKey("manager", "mia");
    const { createKey } = await import("../src/core/keys");
    const limited = (await createKey(userCtx("admin", "u_owner", "owner"), "u_mia", { limits: ["5/minute"] })).key;
    const child = await appKey(limited);
    expect(await answer(await api("POST", "/api/users/ed/keys", child, {}))).toEqual({ status: 403, body: { error: NO_KEYS } });
    expect(await answer(await api("PATCH", `/api/keys/${edKeyId}`, child, { where: null }))).toEqual({ status: 403, body: { error: NO_KEYS } });
  });
});
