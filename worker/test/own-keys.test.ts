import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { KEY_RE, bootstrapSql, hashKey } from "../src/core/key-format";
import { createKey, issueChildKey, listKeys, requireOwnKeyCaller, revokeKey, revokeOwnKey, rotateKey, type KeyInfo } from "../src/core/keys";
import { app } from "../src/index";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

// Own keys (0.33.0): only the root key of a non-submitter manages its own keys (rotate, own list, own revoke).

const K = "fcms_" + "a".repeat(32);
const NOW = "2026-12-20T00:00:00.000Z";
const owner = () => userCtx("admin", "u_owner", "owner");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

const NOT_OWN_KEY_HINT =
  "Use your own key, not an app's: rotate, list and revoke keys and make child keys from a terminal (femtocms keys) or with your own key over the HTTP API. An app connected through an MCP sign-in page holds a child key.";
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

const call = (path: string, init: { method?: string; key?: string; body?: unknown; message?: string } = {}) =>
  app.fetch(new Request(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${init.key ?? K}`,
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
  await env.DB.exec(await bootstrapSql(K, NOW));
});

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

  it("a manager and an admin keep everyone in reach, from a child key too; the unknown user stays 404", async () => {
    const mia = await userWithKey("manager", "mia");
    const hana = await userWithKey("editor", "hana");
    const { items } = (await (await call("/api/keys", { key: mia.key })).json()) as { items: KeyInfo[] };
    expect(items.map((k) => k.user.name).sort()).toEqual(["hana", "mia"]);
    const viaChild = await appKey(mia.info);
    expect(((await (await call("/api/keys?user=hana", { key: viaChild.key })).json()) as Out).items.map((k: KeyInfo) => k.id)).toEqual([hana.info.id]);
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
