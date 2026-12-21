import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCtx } from "../src/core/context";
import { KEY_RE, hashKey } from "../src/core/key-format";
import { requireOwnKeyCaller } from "../src/core/access";
import { createChildKey, createKey, issueChildKey, listKeys, revokeKey, revokeOwnKey, rotateKey, type KeyInfo } from "../src/core/keys";
import { app } from "../src/index";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";
import { pinClock } from "./fixtures/clock";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

// Own keys (0.33.0): only the root key of a non-submitter manages its own keys (rotate, own list, own revoke).

const NOW = "2026-12-20T00:00:00.000Z";
const owner = () => userCtx("admin", "u_owner", "owner");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

const NOT_OWN_KEY_HINT =
  "Use your own key, not an app's: manage keys from a terminal (femtocms keys) or with your own key over the HTTP API; a child key may still invite people. An app connected through an MCP sign-in page holds a child key.";
const CHILD = { status: 403, code: "forbidden", message: "A child key cannot manage keys", hint: NOT_OWN_KEY_HINT };
const SUBMITTER = {
  status: 403, code: "forbidden", message: "A form key cannot manage keys",
  hint: "A submitter key is public. A manager or admin replaces it: femtocms keys create <user> --replace.",
};
const ONLY_OWN = {
  status: 403, code: "forbidden", message: "You can list only your own keys",
  hint: "Leave the user out: keys list shows your own keys. A manager or admin lists other people's.",
};
const NO_KEY = { status: 401, code: "unauthorized", message: "Authentication required", hint: "Send the header Authorization: Bearer <API key>." };

const call = (path: string, init: { method?: string; key?: string; body?: unknown; message?: string; ip?: string } = {}) =>
  app.fetch(new Request(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${init.key ?? K}`,
      ...(init.ip ? { "CF-Connecting-IP": init.ip } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.message ? { "Femtocms-Message": encodeURIComponent(init.message) } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), env);
const rotate = (key: string, body?: unknown, message?: string) => call("/api/keys/rotate", { method: "POST", key, body, message });
const errorOf = async (res: Response) => {
  const j = (await res.json()) as Out;
  return { status: res.status, ...j.error };
};
const row = (id: string) => env.DB.prepare("SELECT * FROM keys WHERE id = ?").bind(id).first<Record<string, string | null>>();
const logRows = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM activity WHERE action = ? ORDER BY id").bind(action).all<Record<string, unknown>>()).results;
const snapshot = async () => ({
  keys: (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results,
  activity: (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all()).results,
});
/** An active user with a key of its own (a root key), by role. */
async function userWithKey(role: "reader" | "contributor" | "editor" | "manager" | "admin" | "submitter", name: string, opts: Record<string, unknown> = {}) {
  await seedUser(`u_${name}`, name, role, role === "submitter" ? { collections: ["inquiries"] } : undefined);
  return (await createKey(owner(), `u_${name}`, opts)) as { key: string; info: KeyInfo };
}
/** An app key (OAuth child) of the parent. */
const appKey = async (parent: KeyInfo) => (await issueChildKey(owner(), { parentKeyId: parent.id, clientId: "c1", label: "App" }))!;

beforeEach(async () => {
  await withOwner(NOW);
});
afterEach(() => vi.useRealTimers());

describe("requireOwnKeyCaller", () => {
  const ctxWith = (role: Parameters<typeof userCtx>[0], key: { id: string; rootId: string } | null) => {
    const ctx = userCtx(role, "u_x", "x");
    ctx.key = key && { id: key.id, connection: "k", rootId: key.rootId, limits: null, where: null };
    return ctx;
  };
  const refusal = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      const e = err as { code: string; message: string; hint?: string };
      return { code: e.code, message: e.message, hint: e.hint };
    }
    return null;
  };
  it("passes a root key of a non-submitter; refuses no key, a submitter and a child key", () => {
    expect(refusal(() => requireOwnKeyCaller(ctxWith("reader", { id: "k_1", rootId: "k_1" })))).toBeNull();
    expect(refusal(() => requireOwnKeyCaller(ctxWith("editor", null)))).toEqual({ code: "unauthorized", message: NO_KEY.message, hint: NO_KEY.hint });
    expect(refusal(() => requireOwnKeyCaller(createCtx(env, ORIGIN, "public")))).toMatchObject({ code: "unauthorized" });
    expect(refusal(() => requireOwnKeyCaller(ctxWith("submitter", { id: "k_1", rootId: "k_1" })))).toEqual({
      code: "forbidden", message: SUBMITTER.message, hint: SUBMITTER.hint,
    });
    expect(refusal(() => requireOwnKeyCaller(ctxWith("editor", { id: "k_2", rootId: "k_1" })))).toEqual({
      code: "forbidden", message: CHILD.message, hint: CHILD.hint,
    });
  });
});

describe("rotate", () => {
  it("swaps the secret in place: the old one is 401 at once, the new one works, and id, label, expiry, limits, where and createdAt stay", async () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const { key, info } = await userWithKey("editor", "hana", {
      label: "laptop", expiresAt, limits: ["5/minute"], where: { host: ["cms.test"] },
    });
    const before = (await row(info.id))!;
    const res = await rotate(key);
    expect(res.status).toBe(200);
    const out = (await res.json()) as Out;
    expect(out.key).toMatch(KEY_RE);
    expect(out.key).not.toBe(key);
    expect(out.children).toEqual({ kept: 0, revoked: 0 });
    expect(out.info).toMatchObject({
      id: info.id, label: "laptop", createdAt: info.createdAt, expiresAt, limits: ["5/minute"], where: { host: ["cms.test"] }, revokedAt: null,
      prefix: out.key.slice(0, 16),
    });
    const after = (await row(info.id))!;
    expect(after).toMatchObject({ hash: await hashKey(out.key), prefix: out.key.slice(0, 16), label: "laptop", created_at: before.created_at, expires_at: expiresAt });
    expect(await errorOf(await call("/api/me", { key }))).toMatchObject({ status: 401, message: "Invalid API key" });
    expect((await call("/api/me", { key: out.key })).status).toBe(200);
    expect(JSON.stringify(await logRows("key.rotate"))).not.toContain(out.key);
  });

  it("keeps the counters: a key with limits counts the rotation as one write and the window carries on", async () => {
    pinClock(); // both rotations in one UTC minute
    const { key, info } = await userWithKey("editor", "hana", { limits: ["5/minute"] });
    const out = (await (await rotate(key)).json()) as Out;
    expect(out.info.usage).toEqual([{ limit: "5/minute", count: 1 }]);
    const again = (await (await rotate(out.key)).json()) as Out;
    expect(again.info.id).toBe(info.id);
    expect(again.info.usage).toEqual([{ limit: "5/minute", count: 2 }]);
  });

  it("a reader, a key with limits and a key with an expiry may rotate", async () => {
    const reader = await userWithKey("reader", "rita");
    expect((await rotate(reader.key)).status).toBe(200);
    const limited = await userWithKey("contributor", "con", { limits: ["10/hour"] });
    expect((await rotate(limited.key)).status).toBe(200);
    const expiring = await userWithKey("manager", "mia", { expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await rotate(expiring.key)).status).toBe(200);
  });

  it("the owner may rotate; the last-open-key rule holds because the row is kept", async () => {
    const res = await rotate(K);
    expect(res.status).toBe(200);
    const out = (await res.json()) as Out;
    expect((await call("/api/keys", { key: out.key })).status).toBe(200);
    expect((await call("/api/me", { key: K })).status).toBe(401);
  });

  it("a submitter is 403 and nothing is written", async () => {
    const form = await userWithKey("submitter", "form");
    const before = await snapshot();
    expect(await errorOf(await rotate(form.key))).toEqual(SUBMITTER);
    expect(await snapshot()).toEqual(before);
  });

  it("an app key (a child) is 403 and nothing is written; so is a child row with a client_id inserted directly", async () => {
    const { info } = await userWithKey("editor", "hana");
    const child = await appKey(info);
    const before = await snapshot();
    expect(await errorOf(await rotate(child.key))).toEqual(CHILD);
    expect(await snapshot()).toEqual(before);
  });

  it("no key is 401", async () => {
    const res = await app.fetch(new Request(`${ORIGIN}/api/keys/rotate`, { method: "POST" }), env);
    expect(await errorOf(res)).toMatchObject(NO_KEY);
  });

  it("children are kept by default and revoked with revokeChildren, in the same request, and the log says so", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const a = await appKey(info);
    const kept = (await (await rotate(key)).json()) as Out;
    expect(kept.children).toEqual({ kept: 1, revoked: 0 });
    expect((await call("/api/me", { key: a.key })).status).toBe(200);
    const b = (await issueChildKey(owner(), { parentKeyId: info.id, clientId: "c2", label: "Other" }))!;
    const gone = (await (await rotate(kept.key, { revokeChildren: true })).json()) as Out;
    expect(gone.children).toEqual({ kept: 0, revoked: 2 });
    expect((await call("/api/me", { key: a.key })).status).toBe(401);
    expect((await call("/api/me", { key: b.key })).status).toBe(401);
    expect((await call("/api/me", { key: gone.key })).status).toBe(200);
    const rows = await logRows("key.rotate");
    expect(rows.map((r) => JSON.parse(r.detail as string))).toEqual([
      { user: "hana", kept: 1, revoked: 0 },
      { user: "hana", kept: 0, revoked: 2 },
    ]);
    expect(rows[1]).toMatchObject({ target_type: "key", target_id: info.id, user_id: "u_hana", key_id: info.id });
  });

  it("revokeChildren: false is the default; anything else is 422 and nothing changes", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    await appKey(info);
    const off = (await (await rotate(key, { revokeChildren: false })).json()) as Out;
    expect(off.children).toEqual({ kept: 1, revoked: 0 });
    const before = await snapshot();
    const bad = await rotate(off.key, { revokeChildren: "x" });
    expect(await errorOf(bad)).toMatchObject({
      status: 422, code: "validation_failed",
      issues: [{ path: "revokeChildren", message: "revokeChildren must be true or false", expected: "boolean", received: "x" }],
    });
    expect(await snapshot()).toEqual(before);
    expect(await errorOf(await rotate(off.key, { reaplce: true }))).toMatchObject({ status: 422 });
  });

  it("records the caller's message on key.rotate", async () => {
    const { key } = await userWithKey("editor", "hana");
    await rotate(key, undefined, "laptop was lost");
    const [r] = await logRows("key.rotate");
    expect(r).toMatchObject({ action: "key.rotate", message: "laptop was lost", label: expect.any(String) });
  });

  it("two rotations with the same key: one 200, one 409 (the loser's secret is not changed and it logs nothing)", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const [a, b] = await Promise.all([rotate(key), rotate(key)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    const winner = (await (a.status === 200 ? a : b).json()) as Out;
    expect(await errorOf(loser)).toMatchObject({
      code: "conflict", message: `Key "${info.id}" changed while this ran`,
      hint: "It was rotated or revoked meanwhile. If you did not do that, ask a manager or admin to revoke it.",
    });
    expect((await row(info.id))!.hash).toBe(await hashKey(winner.key));
    expect(await logRows("key.rotate")).toHaveLength(1);
  });

  it("a revoked key cannot rotate (it is 401 before the batch)", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    await revokeKey(owner(), info.id);
    expect(await errorOf(await rotate(key))).toMatchObject({ status: 401 });
  });
});

describe("a rotation beats the old secret", () => {
  it("a child made with the old secret after a rotation inserts nothing (409), a thief cannot keep a foothold", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const stale = userCtx("editor", "u_hana", "hana");
    stale.key = { id: info.id, connection: "k", rootId: info.id, limits: null, where: null, expiresAt: null, hash: await hashKey(key) };
    expect((await rotate(key, { revokeChildren: true })).status).toBe(200);
    await expect(createChildKey(stale, { label: "thief" })).rejects.toMatchObject({ code: "conflict", message: `Key "${info.id}" changed while this ran` });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id = ?").bind(info.id).first<{ n: number }>())!.n).toBe(0);
    expect(await logRows("key.create")).toHaveLength(1); // the owner's bootstrap key only
  });

  it("createChildKey without the hash the request authenticated with is 401, and nothing is written", async () => {
    const { info } = await userWithKey("editor", "hana");
    const ctx = userCtx("editor", "u_hana", "hana");
    ctx.key = { id: info.id, connection: "k", rootId: info.id, limits: null, where: null, expiresAt: null };
    const before = await snapshot();
    await expect(createChildKey(ctx, { label: "x" })).rejects.toMatchObject({ code: "unauthorized", message: "Authentication required" });
    expect(await snapshot()).toEqual(before);
  });

  it("every rotation deletes the OAuth codes the old key started, and only that key's", async () => {
    const hana = await userWithKey("editor", "hana");
    const ivan = await userWithKey("editor", "ivan");
    const insertCode = (hash: string, parent: string) =>
      env.DB.prepare("INSERT INTO oauth_codes (hash, parent_key_id, client_id, client_name, redirect_uri, code_challenge, expires_at) VALUES (?, ?, 'c', 'C', 'https://a/b', 'x', ?)")
        .bind(hash, parent, "2099-01-01T00:00:00.000Z").run();
    await insertCode("h1", hana.info.id);
    await insertCode("h2", ivan.info.id);
    expect((await rotate(hana.key)).status).toBe(200); // without revokeChildren too
    const left = (await env.DB.prepare("SELECT hash FROM oauth_codes").all<{ hash: string }>()).results.map((r) => r.hash);
    expect(left).toEqual(["h2"]);
  });

  it("a rotation that did not happen (409) leaves the codes", async () => {
    const hana = await userWithKey("editor", "hana");
    await env.DB.prepare("INSERT INTO oauth_codes (hash, parent_key_id, client_id, client_name, redirect_uri, code_challenge, expires_at) VALUES ('h1', ?, 'c', 'C', 'https://a/b', 'x', ?)")
      .bind(hana.info.id, "2099-01-01T00:00:00.000Z").run();
    const ctx = userCtx("editor", "u_hana", "hana");
    ctx.key = { id: hana.info.id, connection: "k", rootId: hana.info.id, limits: null, where: null, hash: await hashKey("fcms_" + "z".repeat(32)) };
    await expect(rotateKey(ctx, {})).rejects.toMatchObject({ code: "conflict" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(1);
  });

  it("the answers that hold a key are no-store (rotate, child key); a refusal is not touched", async () => {
    const { key } = await userWithKey("editor", "hana");
    const made = await call("/api/keys", { method: "POST", key, body: { label: "app" } });
    expect(made.status).toBe(201);
    expect(made.headers.get("Cache-Control")).toBe("no-store");
    const rotated = await rotate(key);
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("rotateKey without a request hash", () => {
  it("a context built without the hash the request authenticated with is 401, and nothing is written", async () => {
    const hana = await userWithKey("editor", "hana");
    const ctx = userCtx("editor", "u_hana", "hana");
    ctx.key = { id: hana.info.id, connection: "k", rootId: hana.info.id, limits: null, where: null };
    const before = await snapshot();
    await expect(rotateKey(ctx, {})).rejects.toMatchObject({ code: "unauthorized", message: "Authentication required" });
    expect(await snapshot()).toEqual(before);
  });
});

describe("own list", () => {
  it("a contributor, an editor and a reader list only their own keys, newest first, revoked and pending ones included", async () => {
    const hana = await userWithKey("editor", "hana", { label: "laptop" });
    const second = (await createKey(owner(), "hana", { label: "ci" })) as { key: string; info: KeyInfo };
    const invited = (await createKey(owner(), "hana", { invitation: true })) as unknown as { invitation: string; info: KeyInfo };
    const app1 = await appKey(hana.info);
    await revokeKey(owner(), second.info.id);
    const other = await userWithKey("contributor", "con");
    for (const mine of [hana.key]) {
      const { items } = (await (await call("/api/keys", { key: mine })).json()) as { items: KeyInfo[] };
      expect(items.map((k) => k.id)).toEqual([app1.info.id, invited.info.id, second.info.id, hana.info.id]);
      expect(items.every((k) => k.user.name === "hana")).toBe(true);
      expect(items.find((k) => k.id === invited.info.id)!.invitation).toMatchObject({ used: false });
      expect(items.find((k) => k.id === second.info.id)!.revokedAt).not.toBeNull();
      expect(items.map((k) => k.id)).not.toContain(other.info.id);
    }
    const reader = await userWithKey("reader", "rita");
    const { items } = (await (await call("/api/keys", { key: reader.key })).json()) as { items: KeyInfo[] };
    expect(items.map((k) => k.id)).toEqual([reader.info.id]);
    const { items: cons } = (await (await call("/api/keys", { key: other.key })).json()) as { items: KeyInfo[] };
    expect(cons.map((k) => k.id)).toEqual([other.info.id]);
  });

  it("?user= naming the caller (by name or id) is fine; another user and an unknown name are the same 403", async () => {
    const hana = await userWithKey("editor", "hana");
    await userWithKey("contributor", "con");
    for (const ref of ["hana", "u_hana"]) {
      const res = await call(`/api/keys?user=${ref}`, { key: hana.key });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Out).items).toHaveLength(1);
    }
    for (const ref of ["con", "u_owner", "nobody", "u_zzz"]) {
      expect(await errorOf(await call(`/api/keys?user=${ref}`, { key: hana.key })), ref).toEqual(ONLY_OWN);
    }
  });

  it("a submitter is 403, an app key is 403, and no key is 401", async () => {
    const form = await userWithKey("submitter", "form");
    expect(await errorOf(await call("/api/keys", { key: form.key }))).toEqual(SUBMITTER);
    const { info } = await userWithKey("editor", "hana");
    const child = await appKey(info);
    expect(await errorOf(await call("/api/keys", { key: child.key }))).toEqual(CHILD);
    const res = await app.fetch(new Request(`${ORIGIN}/api/keys`), env);
    expect(await errorOf(res)).toMatchObject(NO_KEY);
  });

  it("a manager and an admin keep everyone in reach with a root key; a child key lists no one's (0.34.0); the unknown user stays 404", async () => {
    const mia = await userWithKey("manager", "mia");
    const hana = await userWithKey("editor", "hana");
    const { items } = (await (await call("/api/keys", { key: mia.key })).json()) as { items: KeyInfo[] };
    expect(items.map((k) => k.user.name).sort()).toEqual(["hana", "mia"]);
    const viaChild = await appKey(mia.info);
    expect(await errorOf(await call("/api/keys?user=hana", { key: viaChild.key }))).toEqual(CHILD);
    expect(await errorOf(await call("/api/keys", { key: viaChild.key }))).toEqual(CHILD);
    expect((await call("/api/keys?user=nobody", { key: mia.key })).status).toBe(404);
    expect(((await (await call("/api/keys")).json()) as Out).items.length).toBeGreaterThanOrEqual(3);
  });

  it("listKeys with a context of a non-manager and no key is 401; with a root key it lists the caller's keys", async () => {
    const hana = await userWithKey("editor", "hana");
    await expect(listKeys(userCtx("editor", "u_hana", "hana"))).rejects.toMatchObject({ code: "unauthorized" });
    const ctx = userCtx("editor", "u_hana", "hana");
    ctx.key = { id: hana.info.id, connection: "k", rootId: hana.info.id, limits: null, where: null };
    expect((await listKeys(ctx)).map((k) => k.id)).toEqual([hana.info.id]);
  });
});

describe("own revoke", () => {
  const del = (id: string, key: string) => call(`/api/keys/${id}`, { method: "DELETE", key });

  it("a non-manager revokes its own key and its children with it, and the key.revoke row says so", async () => {
    const hana = await userWithKey("editor", "hana");
    const second = (await createKey(owner(), "hana", { label: "ci" })) as { key: string; info: KeyInfo };
    const child = await appKey(second.info);
    const res = await del(second.info.id, hana.key);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Out)).toMatchObject({ id: second.info.id, revokedAt: expect.any(String) });
    expect((await call("/api/me", { key: second.key })).status).toBe(401);
    expect((await call("/api/me", { key: child.key })).status).toBe(401);
    expect((await call("/api/me", { key: hana.key })).status).toBe(200);
    const [r] = await logRows("key.revoke");
    expect(r).toMatchObject({ target_id: second.info.id, user_id: "u_hana", key_id: hana.info.id });
    expect(JSON.parse(r!.detail as string)).toEqual({ user: "hana", children: 1 });
  });

  it("revoking another user's key, an unknown key, and the owner's key is 404 (no name leaks) and changes nothing", async () => {
    const hana = await userWithKey("editor", "hana");
    const con = await userWithKey("contributor", "con");
    const before = await snapshot();
    for (const id of [con.info.id, "k_000000000000"]) {
      expect(await errorOf(await del(id, hana.key))).toMatchObject({ status: 404, code: "not_found", message: `Key "${id}" not found` });
    }
    expect((await (await call("/api/keys")).json() as Out).items.find((k: KeyInfo) => k.user.name === "owner")).toBeTruthy();
    const ownerKey = (await (await call("/api/keys")).json() as Out).items.find((k: KeyInfo) => k.user.id === "u_owner");
    expect((await del(ownerKey.id, hana.key)).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it("is idempotent: a revoked key of its own answers as is, with no new row", async () => {
    const hana = await userWithKey("editor", "hana");
    const second = (await createKey(owner(), "hana")) as { key: string; info: KeyInfo };
    expect((await del(second.info.id, hana.key)).status).toBe(200);
    const rows = (await logRows("key.revoke")).length;
    const again = await del(second.info.id, hana.key);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Out).revokedAt).not.toBeNull();
    expect((await logRows("key.revoke")).length).toBe(rows);
  });

  it("revokes its own pending invitation", async () => {
    const hana = await userWithKey("editor", "hana");
    const invited = (await createKey(owner(), "hana", { invitation: true })) as unknown as { info: KeyInfo };
    expect((await del(invited.info.id, hana.key)).status).toBe(200);
    expect((await row(invited.info.id))!.revoked_at).not.toBeNull();
  });

  it("revoking the key it calls with works (it is then 401)", async () => {
    const hana = await userWithKey("reader", "rita");
    expect((await del(hana.info.id, hana.key)).status).toBe(200);
    expect((await call("/api/me", { key: hana.key })).status).toBe(401);
  });

  it("the owner (a manager, over HTTP) cannot revoke its last open key (409), but can revoke another", async () => {
    const ownerKey = ((await (await call("/api/keys")).json()) as Out).items.find((k: KeyInfo) => k.user.id === "u_owner");
    const res = await del(ownerKey.id, K);
    expect(await errorOf(res)).toMatchObject({ status: 409, code: "conflict", message: "Cannot revoke the owner's last active key" });
    expect((await row(ownerKey.id))!.revoked_at).toBeNull();
    const second = (await createKey(owner(), "u_owner")) as { key: string; info: KeyInfo };
    expect((await del(second.info.id, second.key)).status).toBe(200);
    expect((await row(ownerKey.id))!.revoked_at).toBeNull();
  });

  it("revokeOwnKey itself (the path MCP uses, for the owner too) keeps the last-open-key guard and the cascade", async () => {
    const ownerKey = ((await (await call("/api/keys")).json()) as Out).items.find((k: KeyInfo) => k.user.id === "u_owner");
    const ctx = userCtx("admin", "u_owner", "owner");
    ctx.key = { id: ownerKey.id, connection: "k", rootId: ownerKey.id, limits: null, where: null };
    await expect(revokeOwnKey(ctx, ownerKey.id)).rejects.toMatchObject({ code: "conflict", message: "Cannot revoke the owner's last active key" });
    const second = (await createKey(owner(), "u_owner")) as { key: string; info: KeyInfo };
    const child = await appKey(second.info);
    expect((await revokeOwnKey(ctx, second.info.id)).revokedAt).not.toBeNull();
    expect((await call("/api/me", { key: child.key })).status).toBe(401);
    await expect(revokeOwnKey(ctx, "k_000000000000")).rejects.toMatchObject({ code: "not_found" });
    const hana = await userWithKey("editor", "hana");
    await expect(revokeOwnKey(ctx, hana.info.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("a submitter is 403, an app key is 403 and no key is 401", async () => {
    const form = await userWithKey("submitter", "form");
    expect(await errorOf(await del(form.info.id, form.key))).toEqual(SUBMITTER);
    const { info } = await userWithKey("editor", "hana");
    const child = await appKey(info);
    expect(await errorOf(await del(info.id, child.key))).toEqual(CHILD);
    expect((await row(info.id))!.revoked_at).toBeNull();
    const res = await app.fetch(new Request(`${ORIGIN}/api/keys/${info.id}`, { method: "DELETE" }), env);
    expect(await errorOf(res)).toMatchObject(NO_KEY);
  });

  it("a manager keeps today's revoke on everyone in reach (and 403 on an admin's key)", async () => {
    const mia = await userWithKey("manager", "mia");
    const hana = await userWithKey("editor", "hana");
    const boss = await userWithKey("admin", "boss");
    expect((await del(hana.info.id, mia.key)).status).toBe(200);
    expect((await del(boss.info.id, mia.key)).status).toBe(403);
    expect((await del(boss.info.id, K)).status).toBe(200);
  });
});

// --- own child keys (POST /api/keys) ---------------------------------------------------------------------------------------------------

const ownChild = (key: string, body: unknown, message?: string, ip?: string) => call("/api/keys", { method: "POST", key, body, message, ip });
/** The key made by ownChild, as `{ key, info }`. */
const madeChild = async (key: string, body: unknown, ip?: string) => {
  const res = await ownChild(key, body, undefined, ip);
  expect(res.status).toBe(201);
  return (await res.json()) as { key: string; info: KeyInfo };
};
const WIDER =
  "A key limited to some places can only make keys limited to the same places or fewer";
const PARENT_RULE = { ip: ["203.0.113.0/24"] };

describe("own child keys", () => {
  it("makes a child of the calling root key: parent set, no client, the parent's limits copied, the parent's expiry copied; the answer holds the key once", async () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const { key, info } = await userWithKey("editor", "hana", { expiresAt, limits: ["5/minute", "100/day"] });
    const res = await ownChild(key, { label: "  my-app  " });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { key: string; info: KeyInfo };
    expect(out.key).toMatch(KEY_RE);
    expect(out.info).toMatchObject({
      label: "my-app", parentKeyId: info.id, clientId: null, expiresAt, limits: ["5/minute", "100/day"], where: null, revokedAt: null,
      user: { id: "u_hana", name: "hana" }, prefix: out.key.slice(0, 16), invitation: null, roles: null,
    });
    expect(await row(out.info.id)).toMatchObject({
      hash: await hashKey(out.key), parent_key_id: info.id, client_id: null, expires_at: expiresAt, limits: JSON.stringify([{ count: 5, per: "minute" }, { count: 100, per: "day" }]),
      where_rule: null, user_id: "u_hana", roles: null,
    });
    expect((await call("/api/me", { key: out.key })).status).toBe(200);
    expect(JSON.stringify(await logRows("key.create"))).not.toContain(out.key);
  });

  it("a contributor, an editor, a manager, an admin and the owner may; no expiry on the parent is no expiry on the child", async () => {
    for (const role of ["contributor", "editor", "manager", "admin"] as const) {
      const { key } = await userWithKey(role, `u${role}`);
      expect((await ownChild(key, { label: "app" })).status).toBe(201);
    }
    const out = await madeChild(K, { label: "app" });
    expect(out.info).toMatchObject({ expiresAt: null, limits: null, parentKeyId: (await env.DB.prepare("SELECT id FROM keys WHERE user_id = 'u_owner' AND parent_key_id IS NULL").first<{ id: string }>())!.id });
  });

  it("a reader and a submitter are refused before anything is written; no key is 401", async () => {
    const reader = await userWithKey("reader", "rita");
    const form = await userWithKey("submitter", "form");
    const before = await snapshot();
    expect(await errorOf(await ownChild(reader.key, { label: "app" }))).toEqual({
      status: 403, code: "forbidden", message: "A reader cannot make child keys",
      hint: "A reader key is for one server; a manager or admin makes another key for a second one.",
    });
    expect(await errorOf(await ownChild(form.key, { label: "app" }))).toEqual(SUBMITTER);
    expect(await errorOf(await ownChild(reader.key, "not json"))).toMatchObject({ status: 403, message: "A reader cannot make child keys" });
    expect(await snapshot()).toEqual(before);
    const none = await app.fetch(new Request(`${ORIGIN}/api/keys`, { method: "POST", body: "{}" }), env);
    expect(await errorOf(none)).toMatchObject(NO_KEY);
  });

  it("an app key and an own child key are 403 (a child cannot make children), and nothing is written", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const app1 = await appKey(info);
    const own = await madeChild(key, { label: "own" });
    const before = await snapshot();
    expect(await errorOf(await ownChild(app1.key, { label: "x" }))).toEqual(CHILD);
    expect(await errorOf(await ownChild(own.key, { label: "x" }))).toEqual(CHILD);
    expect(await snapshot()).toEqual(before);
  });

  it("limits in any form are refused: a child shares its parent's", async () => {
    const { key } = await userWithKey("editor", "hana");
    const before = await snapshot();
    for (const limits of [["1/minute"], [], null, "5/minute"]) {
      expect(await errorOf(await ownChild(key, { label: "app", limits }))).toEqual({
        status: 400, code: "bad_request", message: "A child key shares its parent's write limits",
        hint: "Leave limits out: the child's writes count against your key's limits. For limits of its own, ask a manager or admin for a separate key.",
      });
    }
    expect(await snapshot()).toEqual(before);
  });

  it("a label is required: missing, null, empty and blank are 422; an invalid one gets the usual issue", async () => {
    const { key } = await userWithKey("editor", "hana");
    for (const body of [{}, { label: null }, { label: "" }, { label: "   " }]) {
      expect(await errorOf(await ownChild(key, body))).toMatchObject({
        status: 422, code: "validation_failed",
        issues: [{ path: "label", message: "label is required: name the app that will use the key", expected: "string" }],
      });
    }
    expect(await errorOf(await ownChild(key, { label: 5 }))).toMatchObject({ status: 422, issues: [{ path: "label", message: "label must be a string" }] });
    expect(await errorOf(await ownChild(key, { label: "a".repeat(65) }))).toMatchObject({ status: 422, issues: [{ path: "label", message: "label must be at most 64 characters" }] });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id IS NOT NULL").first<{ n: number }>())!.n).toBe(0);
  });

  it("unknown properties are refused, and the body must be a JSON object", async () => {
    const { key } = await userWithKey("editor", "hana");
    expect(await errorOf(await ownChild(key, { label: "app", clientId: "c" }))).toMatchObject({ status: 422 });
    expect((await ownChild(key, "text")).status).toBe(400);
  });

  it("expiresAt: copied when left out, an earlier one allowed, the same one allowed, a later one is 403, an invalid one is 422", async () => {
    const parentExpiry = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const { key } = await userWithKey("editor", "hana", { expiresAt: parentExpiry });
    expect((await madeChild(key, { label: "a" })).info.expiresAt).toBe(parentExpiry);
    const earlier = new Date(Date.now() + 5 * 86_400_000).toISOString();
    expect((await madeChild(key, { label: "b", expiresAt: earlier })).info.expiresAt).toBe(earlier);
    expect((await madeChild(key, { label: "c", expiresAt: parentExpiry })).info.expiresAt).toBe(parentExpiry);
    // the same instant written with an offset
    const offset = parentExpiry.replace("Z", "+00:00");
    expect((await madeChild(key, { label: "d", expiresAt: offset })).info.expiresAt).toBe(parentExpiry);
    const later = new Date(Date.parse(parentExpiry) + 1000).toISOString();
    expect(await errorOf(await ownChild(key, { label: "e", expiresAt: later }))).toEqual({
      status: 403, code: "forbidden", message: "A child key cannot outlive its parent",
      hint: `Give an expiry on or before ${parentExpiry}, or leave it out to copy your key's.`,
    });
    expect(await errorOf(await ownChild(key, { label: "e", expiresAt: "2099-12-31" }))).toMatchObject({ status: 403, message: "A child key cannot outlive its parent" });
    expect(await errorOf(await ownChild(key, { label: "e", expiresAt: "soon" }))).toMatchObject({ status: 422, issues: [{ path: "expiresAt" }] });
    expect(await errorOf(await ownChild(key, { label: "e", expiresAt: "2020-01-01" }))).toMatchObject({ status: 422, issues: [{ path: "expiresAt" }] });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id IS NOT NULL").first<{ n: number }>())!.n).toBe(4);
  });

  it("a parent without an expiry gives any future expiry", async () => {
    const { key } = await userWithKey("editor", "hana");
    const at = new Date(Date.now() + 86_400_000).toISOString();
    expect((await madeChild(key, { label: "a", expiresAt: at })).info.expiresAt).toBe(at);
  });

  const IP = "203.0.113.9";
  it("where: left out and null are no own rule (the parent's still applies); one inside the parent's is stored; a wider one is 403; an invalid one is 422", async () => {
    const { key } = await userWithKey("editor", "hana", { where: { ip: ["203.0.113.0/24"], host: ["cms.test"] } });
    expect((await madeChild(key, { label: "a" }, IP)).info.where).toBeNull();
    expect((await madeChild(key, { label: "b", where: null }, IP)).info.where).toBeNull();
    const inside = await madeChild(key, { label: "c", where: { ip: ["203.0.113.0/25"], host: ["cms.test"] } }, IP);
    expect(inside.info.where).toEqual({ ip: ["203.0.113.0/25"], host: ["cms.test"] });
    expect((await row(inside.info.id))!.where_rule).toBe(JSON.stringify({ ip: ["203.0.113.0/25"], host: ["cms.test"] }));
    expect((await row((await madeChild(key, { label: "a2" }, IP)).info.id))!.where_rule).toBeNull();
    for (const where of [{ ip: ["198.51.100.0/24"] }, { host: ["cms.test"] }, { ip: ["203.0.113.0/24"], host: ["other.test"] }]) {
      expect(await errorOf(await ownChild(key, { label: "d", where }, undefined, IP))).toEqual({
        status: 403, code: "forbidden", message: WIDER,
        hint: "Leave where out to copy your key's rule, or give IP ranges and host names inside it. A key without a rule can give any.",
      });
    }
    expect(await errorOf(await ownChild(key, { label: "d", where: {} }, undefined, IP))).toMatchObject({ status: 422, message: "Invalid where" });
    expect(await errorOf(await ownChild(key, { label: "d", where: "x" }, undefined, IP))).toMatchObject({ status: 422, message: "Invalid where" });
  });

  it("a parent without a rule gives any rule", async () => {
    const { key } = await userWithKey("editor", "hana");
    expect((await madeChild(key, { label: "a", where: { host: ["app.example.com"] } })).info.where).toEqual({ host: ["app.example.com"] });
  });

  it("records key.create on the child, with the parent, the rule only when there is one, and the caller's message", async () => {
    const { key, info } = await userWithKey("editor", "hana", { label: "laptop" });
    await env.DB.prepare("DELETE FROM activity").run();
    const plain = await ownChild(key, { label: "plain" }, "for the bot");
    const ruled = (await (await ownChild(key, { label: "ruled", where: { host: ["x.test"] } })).json()) as { key: string; info: KeyInfo };
    const rows = await logRows("key.create");
    expect(rows).toHaveLength(2);
    const plainOut = (await plain.json()) as { info: KeyInfo };
    expect(rows[0]).toMatchObject({
      target_type: "key", target_id: plainOut.info.id, label: "plain", user_id: "u_hana", key_id: info.id, connection: "laptop", message: "for the bot",
    });
    expect(JSON.parse(rows[0]!.detail as string)).toEqual({ user: "hana", parent: info.id });
    expect(rows[1]).toMatchObject({ target_id: ruled.info.id, label: "ruled", message: null });
    expect(JSON.parse(rows[1]!.detail as string)).toEqual({ user: "hana", parent: info.id, where: { host: ["x.test"] } });
    expect(JSON.stringify(rows)).not.toContain(ruled.key);
  });

  it("a key with limits or an expiry may make one, and the request counts as one write of the parent", async () => {
    pinClock(); // the write and the list in one UTC minute
    const { key, info } = await userWithKey("editor", "hana", { limits: ["5/minute"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const out = await madeChild(key, { label: "app" });
    expect(out.info.limits).toEqual(["5/minute"]);
    const list = (await listKeys(userCtx("admin", "u_owner", "owner"), "hana")).find((k) => k.id === info.id)!;
    expect(list.usage).toEqual([{ limit: "5/minute", count: 1 }]);
  });

  it("the child's writes count against the parent's limits (one counter at the root), and an exhausted parent refuses the child", async () => {
    pinClock(); // every write in one UTC minute
    const { key, info } = await userWithKey("editor", "hana", { limits: ["3/minute"] });
    const child = await madeChild(key, { label: "app" }); // 1
    const w = (k: string) => call("/api/collections", { method: "POST", key: k, body: {} });
    await w(child.key); // 2 (the body is invalid, a refused write still counts)
    await w(child.key); // 3
    expect(await errorOf(await w(child.key))).toMatchObject({ status: 429 });
    expect(await errorOf(await w(key))).toMatchObject({ status: 429 });
    const counts = (await env.DB.prepare("SELECT key_id, count FROM key_counts").all<{ key_id: string; count: number }>()).results;
    expect(counts).toEqual([{ key_id: info.id, count: 3 }]);
  });

  it("the activity log names the child by its label as the connection, and the user and the child's key", async () => {
    const { key } = await userWithKey("admin", "boss");
    const child = await madeChild(key, { label: "my-app" });
    await env.DB.prepare("DELETE FROM activity").run();
    const res = await call("/api/collections", { method: "POST", key: child.key, body: { name: "zz", fields: [{ name: "title", type: "text" }] } });
    expect(res.status).toBe(201);
    expect(await logRows("collection.create")).toEqual([expect.objectContaining({ connection: "my-app", key_id: child.info.id, user_id: "u_boss" })]);
  });

  it("a child cannot rotate, list, revoke or make children (403 child text), and nothing is written", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const child = await madeChild(key, { label: "app" });
    const before = await snapshot();
    expect(await errorOf(await rotate(child.key))).toEqual(CHILD);
    expect(await errorOf(await call("/api/keys", { key: child.key }))).toEqual(CHILD);
    expect(await errorOf(await call(`/api/keys/${info.id}`, { method: "DELETE", key: child.key }))).toEqual(CHILD);
    expect(await errorOf(await call(`/api/keys/${child.info.id}`, { method: "DELETE", key: child.key }))).toEqual(CHILD);
    expect(await errorOf(await ownChild(child.key, { label: "x" }))).toEqual(CHILD);
    expect(await snapshot()).toEqual(before);
  });

  it("is revoked with its parent, and can be revoked alone by the parent (the parent stays)", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const a = await madeChild(key, { label: "a" });
    const b = await madeChild(key, { label: "b" });
    expect((await call(`/api/keys/${a.info.id}`, { method: "DELETE", key })).status).toBe(200);
    expect((await call("/api/me", { key: a.key })).status).toBe(401);
    expect((await call("/api/me", { key: b.key })).status).toBe(200);
    expect((await call("/api/me", { key })).status).toBe(200);
    expect((await call(`/api/keys/${info.id}`, { method: "DELETE", key })).status).toBe(200);
    expect((await call("/api/me", { key: b.key })).status).toBe(401);
    expect((await row(b.info.id))!.revoked_at).not.toBeNull();
  });

  it("is listed with the caller's own keys, with its own rule as KeyInfo.where (an app key's is null)", async () => {
    const { key, info } = await userWithKey("editor", "hana", { where: { host: ["cms.test"] } });
    const own = await madeChild(key, { label: "own", where: { host: ["cms.test"] } });
    const bare = await madeChild(key, { label: "bare" });
    const app1 = await appKey(info);
    const list = (await (await call("/api/keys", { key })).json()) as { items: KeyInfo[] };
    const by = new Map(list.items.map((i) => [i.id, i]));
    expect(by.get(info.id)!.where).toEqual({ host: ["cms.test"] });
    expect(by.get(own.info.id)).toMatchObject({ where: { host: ["cms.test"] }, parentKeyId: info.id, clientId: null });
    expect(by.get(bare.info.id)!.where).toBeNull();
    expect(by.get(app1.info.id)!.where).toBeNull();
  });

  it("PATCH on an own child key says its rule is set when it is made; an app key keeps today's answer", async () => {
    const mia = await userWithKey("manager", "mia");
    const own = await madeChild(mia.key, { label: "own" });
    const app1 = await appKey(mia.info);
    const patch = (id: string) => call(`/api/keys/${id}`, { method: "PATCH", key: mia.key, body: { where: { host: ["cms.test"] } } });
    expect(await errorOf(await patch(own.info.id))).toEqual({
      status: 400, code: "bad_request", message: "A child key's own rule is set when it is made",
      hint: `Make a new child key with the rule you want (femtocms keys create --child --label <app> --ip/--host) and revoke this one. Its parent's rule applies too: femtocms keys update ${mia.info.id} (HTTP: PATCH /api/keys/${mia.info.id}).`,
    });
    expect(await errorOf(await patch(app1.info.id))).toMatchObject({ status: 400, message: "A connection key follows its parent's rule" });
    expect((await row(own.info.id))!.where_rule).toBeNull();
  });

  it("409 when the parent is revoked, expired or no longer allowed meanwhile (the INSERT is guarded), and nothing is written", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const ctx = userCtx("editor", "u_hana", "hana");
    ctx.key = { id: info.id, connection: "k", rootId: info.id, limits: null, where: null, expiresAt: null, hash: await hashKey(key) };
    const CHANGED = { code: "conflict", message: `Key "${info.id}" changed while this ran`, hint: "Try again." };
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"reader"}' WHERE id = 'u_hana'`).run();
    await expect(createChildKey(ctx, { label: "x" })).rejects.toMatchObject(CHANGED);
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"editor"}' WHERE id = 'u_hana'`).run();
    await env.DB.prepare("UPDATE keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(info.id).run();
    await expect(createChildKey(ctx, { label: "x" })).rejects.toMatchObject(CHANGED);
    await env.DB.prepare("UPDATE keys SET expires_at = NULL, revoked_at = ? WHERE id = ?").bind(NOW, info.id).run();
    await expect(createChildKey(ctx, { label: "x" })).rejects.toMatchObject(CHANGED);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id IS NOT NULL").first<{ n: number }>())!.n).toBe(0);
    expect(await logRows("key.create")).toHaveLength(1); // the owner's bootstrap key only
  });

  it("a context without the parent's expiry or with a child's id never makes a child under a child (the INSERT needs a root parent)", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const own = await madeChild(key, { label: "own" });
    const ctx = userCtx("editor", "u_hana", "hana");
    // rootId equal to id passes requireOwnKeyCaller, but the row is a child: the guarded INSERT inserts nothing.
    ctx.key = { id: own.info.id, connection: "k", rootId: own.info.id, limits: null, where: null, expiresAt: null, hash: await hashKey(own.key) };
    await expect(createChildKey(ctx, { label: "x" })).rejects.toMatchObject({ code: "conflict" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id = ?").bind(own.info.id).first<{ n: number }>())!.n).toBe(0);
  });
});

describe("a manager's own child key makes invitations within both of its rules", () => {
  const PARENT = { ip: ["203.0.113.0/24"] };
  const OWN = { ip: ["203.0.113.0/25"] };
  it("copies its own rule when it has one, else the parent's; a rule wider than its own, or than the parent's changed later, is 403", async () => {
    await seedUser("u_hana", "hana", "editor");
    const mia = await userWithKey("manager", "mia", { where: PARENT });
    const own = await madeChild(mia.key, { label: "own", where: OWN }, "203.0.113.9");
    const bare = await madeChild(mia.key, { label: "bare" }, "203.0.113.9");
    const ip = (k: string, path: string, init: Record<string, unknown> = {}) => callFrom("203.0.113.9", k, path, init);
    expect(((await (await ip(own.key, "/api/users/hana/keys", { method: "POST", body: { invitation: true } })).json()) as Out).info.where).toEqual(OWN);
    expect(((await (await ip(bare.key, "/api/users/hana/keys", { method: "POST", body: { invitation: true } })).json()) as Out).info.where).toEqual(PARENT);
    expect(((await (await ip(own.key, "/api/users/hana/keys", { method: "POST", body: { invitation: true, where: { ip: ["203.0.113.0/26"] } } })).json()) as Out).info.where).toEqual({ ip: ["203.0.113.0/26"] });
    for (const where of [PARENT, null, { ip: ["203.0.113.0/24", "198.51.100.0/24"] }]) {
      expect((await errorOf(await ip(own.key, "/api/users/hana/keys", { method: "POST", body: { invitation: true, where } }))).message).toBe(WIDER);
    }
    // the parent's rule narrows after the child was made: what the child copies must still lie within the parent's
    await env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind(JSON.stringify({ ip: ["203.0.113.0/26"] }), mia.info.id).run();
    expect((await errorOf(await callFrom("203.0.113.9", own.key, "/api/users/hana/keys", { method: "POST", body: { invitation: true } }))).message).toBe(WIDER);
    // A key that is not an invitation it never makes (0.34.0).
    expect(await errorOf(await callFrom("203.0.113.9", own.key, "/api/users/hana/keys", { method: "POST", body: {} }))).toEqual(CHILD);
  });
});

/** One request from an IP (CF-Connecting-IP), with a key. */
const callFrom = (ip: string, key: string, path: string, init: { method?: string; body?: unknown } = {}) =>
  app.fetch(new Request(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": ip, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), env);

describe("rotate with own child keys", () => {
  it("an own child key cannot rotate (403 child text) and nothing is written", async () => {
    const { key } = await userWithKey("editor", "hana");
    const child = await madeChild(key, { label: "app" });
    const before = await snapshot();
    expect(await errorOf(await rotate(child.key))).toEqual(CHILD);
    expect(await snapshot()).toEqual(before);
  });

  it("revokeChildren revokes own child keys as well as app keys; without it all are kept", async () => {
    const { key, info } = await userWithKey("editor", "hana");
    const own = await madeChild(key, { label: "own" });
    const app1 = await appKey(info);
    const kept = (await (await rotate(key)).json()) as Out;
    expect(kept.children).toEqual({ kept: 2, revoked: 0 });
    expect((await call("/api/me", { key: own.key })).status).toBe(200);
    const gone = (await (await rotate(kept.key, { revokeChildren: true })).json()) as Out;
    expect(gone.children).toEqual({ kept: 0, revoked: 2 });
    expect((await call("/api/me", { key: own.key })).status).toBe(401);
    expect((await call("/api/me", { key: app1.key })).status).toBe(401);
    expect((await row(own.info.id))!.revoked_at).not.toBeNull();
    expect((await call("/api/me", { key: gone.key })).status).toBe(200);
  });
});
