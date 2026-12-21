import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { exportData } from "../src/core/transfer";
import { INVITATION_DAYS, KEY_RE, TICKET_RE, generateKey, generateTicket, hashKey } from "../src/core/key-format";
import { redeemInvitation } from "../src/core/invitations";
import { bearerHash, findActiveKey, keyStatement } from "../src/core/key-auth";
import { createKey, issueChildKey, listKeys, type KeyInfo } from "../src/core/keys";
import { inviteUser } from "../src/core/invitations";
import { addUser, removeUser } from "../src/core/users";
import { app } from "../src/index";
import { ACTIONS } from "../src/core/activity";
import { countingDb } from "./fixtures/count-db";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

// Invitation tickets (0.33.0): a pending row of `keys` that never authenticates, made by createKey with `invitation: true`.

const NOW = "2026-12-20T00:00:00.000Z";
const DAY = 86_400_000;
const owner = () => userCtx("admin", "u_owner", "owner");
const mgr = () => userCtx("manager", "u_mia", "mia");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

const NOT_A_KEY = {
  code: "unauthorized", message: "This is an invitation, not a key",
  hint: 'Exchange it for your own key first: npx femtocms login --url <site URL> --key <invitation>, paste it on an MCP connector\'s sign-in page, or POST /api/keys/redeem with {"invitation": "..."}.',
};
const CANNOT_INVITE_OWNER = {
  code: "bad_request", message: "The owner cannot be invited",
  hint: "The owner's keys come from femtocms deploy, or from keys create without --invite.",
};

const row = (id: string) => env.DB.prepare("SELECT * FROM keys WHERE id = ?").bind(id).first<Record<string, string | null>>();
const logRows = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM activity WHERE action = ? ORDER BY id").bind(action).all<Record<string, unknown>>()).results;
/** Every user, key and activity row, to show that a refusal wrote nothing. */
const snapshot = async () => ({
  users: (await env.DB.prepare("SELECT * FROM users ORDER BY id").all()).results,
  keys: (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results,
  activity: (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all()).results,
});
const invite = (userRef: string, opts: Record<string, unknown> = {}) =>
  createKey(owner(), userRef, { invitation: true, ...opts }) as unknown as Promise<{ invitation: string; info: KeyInfo }>;
const refused = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    const e = err as { code: string; message: string; hint?: string; issues?: unknown[] };
    return { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}), ...(e.issues ? { issues: e.issues } : {}) };
  }
  throw new Error("expected a refusal");
};
const call = (path: string, init: { method?: string; key?: string; body?: unknown } = {}) =>
  app.fetch(new Request(`https://cms.test${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${init.key ?? K}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), env);

beforeEach(async () => {
  await withOwner(NOW);
  await seedUser("u_mia", "mia", "manager");
  await addUser(owner(), { name: "hana", roles: { "*": "editor" } });
});

describe("ticket format", () => {
  it("generateTicket gives fcmsi_ + 32 base62 characters, which TICKET_RE accepts and KEY_RE does not (and the other way round)", () => {
    const ticket = generateTicket();
    expect(ticket).toMatch(/^fcmsi_[0-9a-zA-Z]{32}$/);
    expect(TICKET_RE.test(ticket)).toBe(true);
    expect(KEY_RE.test(ticket)).toBe(false);
    expect(TICKET_RE.test(generateKey())).toBe(false);
    expect(generateTicket()).not.toBe(ticket);
    expect(TICKET_RE.test("fcmsi_" + "a".repeat(31))).toBe(false);
    expect(TICKET_RE.test("fcmsi_" + "a".repeat(33))).toBe(false);
    expect(TICKET_RE.test("fcmsi_" + "a".repeat(31) + "-")).toBe(false);
    expect(KEY_RE.test("fcms_" + "a".repeat(32))).toBe(true);
    expect(INVITATION_DAYS).toBe(7);
  });
  it("key.redeem, key.reuse and key.rotate are activity actions", () => {
    for (const action of ["key.redeem", "key.reuse", "key.rotate"]) expect(ACTIONS).toContain(action);
  });
});

describe("making an invitation", () => {
  it("answers { invitation, info } with no key, and stores a pending row", async () => {
    const r = await invite("hana", { label: "laptop" });
    expect(Object.keys(r).sort()).toEqual(["info", "invitation"]);
    expect(r.invitation).toMatch(TICKET_RE);
    expect(r.info).toMatchObject({ user: { name: "hana" }, label: "laptop", prefix: r.invitation.slice(0, 16), parentKeyId: null, clientId: null, revokedAt: null });
    const hash = await hashKey(r.invitation);
    expect(await row(r.info.id)).toMatchObject({ hash, ticket_hash: hash, prefix: r.invitation.slice(0, 16), ticket_until: r.info.invitation!.until });
    expect(JSON.stringify(r)).not.toMatch(/fcms_[0-9a-zA-Z]{32}/);
  });

  it("ticket_until is seven days from creation, or the key's own expiry when that is sooner", async () => {
    const a = await invite("hana");
    const createdAt = Date.parse((await row(a.info.id))!.created_at!);
    expect(Date.parse(a.info.invitation!.until!)).toBe(createdAt + INVITATION_DAYS * DAY);
    expect(a.info.expiresAt).toBeNull();

    const soon = new Date(Date.now() + 2 * DAY).toISOString();
    const b = await invite("hana", { expiresAt: soon });
    expect(b.info.invitation).toEqual({ until: soon, used: false });
    expect(b.info.expiresAt).toBe(soon);

    const later = new Date(Date.now() + 30 * DAY).toISOString();
    const c = await invite("hana", { expiresAt: later });
    expect(Date.parse(c.info.invitation!.until!)).toBe(Date.parse((await row(c.info.id))!.created_at!) + 7 * DAY);
    expect(c.info.expiresAt).toBe(later);
  });

  it("takes label, expiry, limits and where as a key does, and logs key.create with invitation: true (only for an invitation)", async () => {
    const r = await invite("hana", { label: "app", limits: ["5/minute"], where: { ip: ["203.0.113.0/24"] } });
    expect(r.info).toMatchObject({ label: "app", limits: ["5/minute"], where: { ip: ["203.0.113.0/24"] } });
    const plain = await createKey(owner(), "hana", { label: "plain" });
    const rows = await logRows("key.create");
    const detail = (id: string) => JSON.parse(rows.find((x) => x.target_id === id)!.detail as string);
    expect(detail(r.info.id)).toEqual({ user: "hana", where: { ip: ["203.0.113.0/24"] }, invitation: true });
    expect(detail(plain.info.id)).toEqual({ user: "hana" });
    expect(JSON.stringify(rows)).not.toContain(r.invitation);
  });

  it("replace revokes the user's other keys now", async () => {
    const before = await createKey(owner(), "hana");
    const r = await invite("hana", { replace: true });
    expect((await row(before.info.id))!.revoked_at).not.toBeNull();
    expect((await row(r.info.id))!.revoked_at).toBeNull();
  });

  it("a plain key has no invitation, and createKey without invitation still answers { key, info }", async () => {
    const plain = await createKey(owner(), "hana");
    expect(Object.keys(plain).sort()).toEqual(["info", "key"]);
    expect(plain.info.invitation).toBeNull();
    expect((await row(plain.info.id))!.ticket_hash).toBeNull();
    expect((await createKey(owner(), "hana", { invitation: false })).info.invitation).toBeNull();
  });

  it("the owner and a submitter are refused before anything is written; the owner first; a reader is invited", async () => {
    await seedUser("u_site", "site", "reader");
    await seedUser("u_form", "form", "submitter", { collections: ["inquiries"] });
    const before = await snapshot();
    expect(await refused(invite("owner"))).toEqual(CANNOT_INVITE_OWNER);
    expect(await refused(invite("form"))).toEqual({
      code: "bad_request", message: "form is a submitter, and submitters cannot use MCP, so there is no handover message",
      hint: "A submitter gets a key, not an invitation: femtocms keys create form makes one for the form's server.",
    });
    expect(await snapshot()).toEqual(before);
    expect((await invite("site")).invitation).toMatch(TICKET_RE);
  });

  it("invitation other than true or false is 422 validation_failed on invitation", async () => {
    const before = await snapshot();
    for (const bad of ["yes", 1, null, {}]) {
      expect(await refused(createKey(owner(), "hana", { invitation: bad as unknown as boolean }))).toEqual({
        code: "validation_failed", message: "Invalid input",
        issues: [{ path: "invitation", message: "invitation must be true or false", expected: "boolean", received: bad }],
      });
    }
    expect(await snapshot()).toEqual(before);
  });

  it("POST /api/users/:user/keys takes invitation: 201 with no key, 422 for a non-boolean, and the owner is refused", async () => {
    const res = await call("/api/users/hana/keys", { method: "POST", body: { invitation: true, label: "phone" } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Out;
    expect(Object.keys(body).sort()).toEqual(["info", "invitation"]);
    expect(body.invitation).toMatch(TICKET_RE);
    expect(body.info.invitation).toEqual({ until: expect.any(String), used: false });

    const bad = await call("/api/users/hana/keys", { method: "POST", body: { invitation: "yes" } });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as Out).error.issues[0]).toMatchObject({ path: "invitation", message: "invitation must be true or false", expected: "boolean" });

    const own = await call("/api/users/owner/keys", { method: "POST", body: { invitation: true } });
    expect(own.status).toBe(400);
    expect(((await own.json()) as Out).error).toMatchObject({ message: "The owner cannot be invited" });
  });

  it("inviteUser makes an invitation (a ticket, no key); a manager cannot give a reader's table, an admin invites it", async () => {
    const r = await inviteUser(mgr(), { user: "newbie" });
    expect(r.invitation).toMatch(/^Invitation: +fcmsi_/m);
    expect(r.invitation).not.toMatch(/fcms_[0-9a-zA-Z]{32}/);
    expect(await refused(inviteUser(mgr(), { user: "r", roles: { "*": "reader" } }))).toMatchObject({ code: "forbidden" });
    await seedUser("u_site", "site", "reader");
    expect((await inviteUser(owner(), { user: "site" })).invitation).toMatch(/^Invitation: +fcmsi_/m);
  });
});

describe("KeyInfo.invitation", () => {
  it("is null for a key, pending while unused, and { until: null, used: true } once exchanged", async () => {
    const plain = await createKey(owner(), "hana");
    const r = await invite("hana");
    const infoOf = async (id: string) => (await listKeys(owner())).find((k) => k.id === id)!;
    expect((await infoOf(plain.info.id)).invitation).toBeNull();
    expect((await infoOf(r.info.id)).invitation).toEqual({ until: r.info.invitation!.until, used: false });
    expect((await infoOf(r.info.id)).prefix).toBe(r.invitation.slice(0, 16));
    // What an exchange does (the exchange route is a later change): swap hash and prefix, clear ticket_until, keep ticket_hash.
    const key = generateKey();
    await env.DB.prepare("UPDATE keys SET hash = ?, prefix = ?, ticket_until = NULL WHERE id = ?").bind(await hashKey(key), key.slice(0, 16), r.info.id).run();
    expect(await infoOf(r.info.id)).toMatchObject({ invitation: { until: null, used: true }, prefix: key.slice(0, 16) });
    expect(Object.keys(await infoOf(r.info.id))).not.toContain("ticketHash");
    expect(JSON.stringify(await listKeys(owner()))).not.toContain("ticket_");
  });
});

describe("a ticket never authenticates", () => {
  it("bearerHash refuses a ticket, with the text and no D1 call", async () => {
    const ticket = generateTicket();
    for (const header of [`Bearer ${ticket}`, `bearer ${ticket}`]) {
      expect(await refused(bearerHash(header))).toEqual(NOT_A_KEY);
    }
    expect(await refused(bearerHash(`Bearer ${ticket}x`))).toMatchObject({ message: "Invalid API key" });
  });

  it("on /api, /mcp and /media a ticket is refused before any D1 call", async () => {
    const r = await invite("hana");
    const counter = countingDb(env.DB);
    const bound = { ...env, DB: counter.db };
    const headers = { Authorization: `Bearer ${r.invitation}` };

    const api = await app.fetch(new Request("https://cms.test/api/collections", { headers }), bound);
    expect(api.status).toBe(401);
    expect(((await api.json()) as Out).error).toEqual(NOT_A_KEY);

    const mcp = await app.fetch(new Request("https://cms.test/mcp", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}",
    }), bound);
    expect(mcp.status).toBe(401);
    expect(((await mcp.json()) as Out).error).toEqual(NOT_A_KEY);
    // /api and /mcp never touched D1 at all.
    expect(counter.calls).toEqual([]);

    const media = await app.fetch(new Request("https://cms.test/media/m_000000000001/a.png", { headers }), bound);
    expect(media.status).toBe(404);
    // The file lookup of a missing file is all /media does: no key is looked up.
    expect(counter.calls.filter((c) => /keys|key_id/i.test(c))).toEqual([]);
  });

  it("through the real worker too (SELF)", async () => {
    const r = await invite("hana");
    const res = await SELF.fetch("https://cms.test/api/me", { headers: { Authorization: `Bearer ${r.invitation}` } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as Out).error).toEqual(NOT_A_KEY);
  });

  it("the key lookup and the child-key parent skip a pending row, even when its hash is asked for directly", async () => {
    const r = await invite("hana");
    const hash = await hashKey(r.invitation);
    expect(await keyStatement(env.DB, hash).first()).toBeNull();
    expect(await findActiveKey(env.DB, r.invitation)).toBeNull();
    const ctx = createCtx(env, ORIGIN, "public");
    expect(await issueChildKey(ctx, { parentKeyId: r.info.id, clientId: "c", label: "app" })).toBeNull();
    expect((await row(r.info.id))!.revoked_at).toBeNull();
    // Once used (ticket_until cleared) the same row is an ordinary key again.
    await env.DB.prepare("UPDATE keys SET ticket_until = NULL WHERE id = ?").bind(r.info.id).run();
    expect(await keyStatement(env.DB, hash).first()).toMatchObject({ key_id: r.info.id });
    expect(await issueChildKey(ctx, { parentKeyId: r.info.id, clientId: "c", label: "app" })).not.toBeNull();
  });
});

describe("export and removal", () => {
  it("export leaves pending rows out and never has ticket columns", async () => {
    const pending = await invite("hana");
    const used = await invite("hana", { label: "used" });
    const key = generateKey();
    await env.DB.prepare("UPDATE keys SET hash = ?, prefix = ?, ticket_until = NULL WHERE id = ?").bind(await hashKey(key), key.slice(0, 16), used.info.id).run();
    const plain = await createKey(owner(), "hana", { label: "plain" });

    const data = await exportData(owner());
    const ids = data.keys.map((k) => k.id);
    expect(ids).toContain(plain.info.id);
    expect(ids).toContain(used.info.id);
    expect(ids).not.toContain(pending.info.id);
    const text = JSON.stringify(data);
    expect(text).not.toContain(pending.invitation);
    expect(text).not.toContain(await hashKey(pending.invitation));
    expect(text).not.toMatch(/ticket/i);
    for (const k of data.keys) expect(Object.keys(k).sort()).toEqual(["createdAt", "expiresAt", "hash", "id", "label", "limits", "prefix", "revokedAt", "userId", "where"].sort());
  });

  it("users remove revokes a pending row with the rest", async () => {
    const r = await invite("hana");
    await removeUser(owner(), "hana");
    expect((await row(r.info.id))!.revoked_at).not.toBeNull();
  });
});

// --- exchanging an invitation (POST /api/keys/redeem, redeemInvitation) ---------------------------------------------

const redeemReq = (body: unknown, headers: Record<string, string> = {}, ip?: string) =>
  new Request("https://cms.test/api/keys/redeem", {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}), ...headers },
  });
const redeem = (ticket: string, headers: Record<string, string> = {}, ip?: string) =>
  app.fetch(redeemReq({ invitation: ticket }, headers, ip), env);
const errorOf = async (res: Response) => ((await res.json()) as Out).error;
const publicCtx = (ip: string | null = "198.51.100.7") => ({ ...createCtx(env, ORIGIN, "public"), from: { ip, host: "cms.test" } });
const reuseRows = () => logRows("key.reuse");

describe("exchanging an invitation", () => {
  it("201 { key, info } with no-store: the same row, label, expiry, limits and where; the key works and the ticket no longer does", async () => {
    const expiresAt = new Date(Date.now() + 30 * DAY).toISOString();
    const r = await invite("hana", { label: "laptop", expiresAt, limits: ["5/minute"], where: { ip: ["198.51.100.0/24"] } });
    const res = await redeem(r.invitation, {}, "198.51.100.7");
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as Out;
    expect(Object.keys(body).sort()).toEqual(["info", "key"]);
    expect(body.key).toMatch(KEY_RE);
    expect(body.info).toMatchObject({
      id: r.info.id, label: "laptop", expiresAt, limits: ["5/minute"], where: { ip: ["198.51.100.0/24"] }, prefix: body.key.slice(0, 16),
      invitation: { until: null, used: true }, user: { name: "hana" }, revokedAt: null,
    });
    const stored = (await row(r.info.id))!;
    expect(stored).toMatchObject({ hash: await hashKey(body.key), ticket_until: null, ticket_hash: await hashKey(r.invitation) });

    const me = await app.fetch(new Request("https://cms.test/api/me", { headers: { Authorization: `Bearer ${body.key}`, "CF-Connecting-IP": "198.51.100.7" } }), env);
    expect(me.status).toBe(200);
    const again = await app.fetch(new Request("https://cms.test/api/me", { headers: { Authorization: `Bearer ${r.invitation}` } }), env);
    expect(again.status).toBe(401);
    expect((await errorOf(again))).toEqual(NOT_A_KEY);
  });

  it("logs key.redeem as the key's user and key, with the key's label, detail { user } and no message", async () => {
    const r = await invite("hana", { label: "laptop" });
    const body = (await (await redeem(r.invitation)).json()) as Out;
    const rows = await logRows("key.redeem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: r.info.user.id, user_name: "hana", key_id: r.info.id, connection: "laptop", message: null, action: "key.redeem",
      target_type: "key", target_id: r.info.id, label: "laptop",
    });
    expect(JSON.parse(rows[0]!.detail as string)).toEqual({ user: "hana" });
    const noLabel = await invite("hana");
    const second = (await (await redeem(noLabel.invitation)).json()) as Out;
    expect((await logRows("key.redeem")).at(-1)!.label).toBe(second.key.slice(0, 16));
    expect(JSON.stringify(await logRows("key.redeem"))).not.toContain(body.key);
  });

  it("a second exchange is 409 with the key id in the hint, one key.reuse row, and none more within the hour; nothing is revoked", async () => {
    const r = await invite("hana");
    const first = (await (await redeem(r.invitation)).json()) as Out;
    const res = await redeem(r.invitation);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: "conflict", message: "This invitation has already been used",
      hint: `If you exchanged it yourself, use that key (femtocms login saved it in your profile). If not, someone else did: tell whoever invited you now, so they revoke key ${r.info.id} and invite you again.`,
    });
    const rows = await reuseRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_name: "hana", key_id: r.info.id, action: "key.reuse", target_type: "key", target_id: r.info.id, message: null });
    expect(JSON.parse(rows[0]!.detail as string)).toEqual({ user: "hana" });
    expect((await redeem(r.invitation)).status).toBe(409);
    expect(await reuseRows()).toHaveLength(1);
    // An hour later a new row is allowed.
    await env.DB.prepare("UPDATE activity SET at = ? WHERE action = 'key.reuse'").bind(new Date(Date.now() - 2 * 3_600_000).toISOString()).run();
    expect((await redeem(r.invitation)).status).toBe(409);
    expect(await reuseRows()).toHaveLength(2);
    expect((await row(r.info.id))!.revoked_at).toBeNull();
    expect((await call("/api/me", { key: first.key })).status).toBe(200);
  });

  it("an expired ticket is 401 key_expired; revoked, unknown and removed-user tickets are 401 Invalid invitation", async () => {
    const expired = await invite("hana");
    await env.DB.prepare("UPDATE keys SET ticket_until = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), expired.info.id).run();
    const e = await redeem(expired.invitation);
    expect(e.status).toBe(401);
    expect(await errorOf(e)).toEqual({ code: "key_expired", message: "This invitation has expired", hint: "Ask whoever invited you for a new one." });
    expect((await row(expired.info.id))!.ticket_until).not.toBeNull();

    const INVALID = {
      code: "unauthorized", message: "Invalid invitation",
      hint: "Check that you copied the whole fcmsi_… text. A revoked invitation cannot be used: ask whoever invited you for a new one.",
    };
    const revoked = await invite("hana");
    await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ?").bind(NOW, revoked.info.id).run();
    expect(await errorOf(await redeem(revoked.invitation))).toEqual(INVALID);
    expect(await errorOf(await redeem(generateTicket()))).toEqual(INVALID);
    const gone = await invite("hana");
    await addUser(owner(), { name: "ivy", roles: { "*": "editor" } });
    const ivy = await invite("ivy");
    await removeUser(owner(), "ivy");
    await env.DB.prepare("UPDATE keys SET revoked_at = NULL WHERE id = ?").bind(ivy.info.id).run(); // revoked by the removal: reopen to prove the user check too
    const res = await redeem(ivy.invitation);
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toEqual(INVALID);
    expect((await row(ivy.info.id))!.ticket_until).not.toBeNull();
    expect(gone.info.id).toBeTruthy();
  });

  it("outside the where rule it is 403 key_where, records the refusal, and leaves the ticket usable from inside", async () => {
    const r = await invite("hana", { where: { ip: ["198.51.100.0/24"] } });
    const out = await redeem(r.invitation, {}, "203.0.113.9");
    expect(out.status).toBe(403);
    const refused = await errorOf(out);
    expect(refused.code).toBe("key_where");
    expect(refused.message).toBe("This invitation cannot be used from here");
    expect((await row(r.info.id))!.ticket_until).not.toBeNull();
    expect((await row(r.info.id))!.hash).toBe(await hashKey(r.invitation));
    expect(await logRows("key.redeem")).toHaveLength(0);
    const inside = await redeem(r.invitation, {}, "198.51.100.7");
    expect(inside.status).toBe(201);
  });

  it("two concurrent exchanges: exactly one 201 and one 409", async () => {
    const r = await invite("hana");
    const results = await Promise.all([redeem(r.invitation), redeem(r.invitation)]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await logRows("key.redeem")).toHaveLength(1);
    expect(await reuseRows()).toHaveLength(1);
  });

  it("an Authorization header is 400 (a ticket as the bearer is the 401 first); Femtocms-Message is 400 and records nothing", async () => {
    const r = await invite("hana");
    const withKey = await redeem(r.invitation, { Authorization: `Bearer ${K}` });
    expect(withKey.status).toBe(400);
    expect(await errorOf(withKey)).toEqual({
      code: "bad_request", message: "Send the invitation without an Authorization header",
      hint: 'POST /api/keys/redeem takes only {"invitation": "fcmsi_..."} and answers a new key.',
    });
    const asBearer = await redeem(r.invitation, { Authorization: `Bearer ${r.invitation}` });
    expect(asBearer.status).toBe(401);
    expect((await errorOf(asBearer))).toEqual(NOT_A_KEY);
    const msg = await redeem(r.invitation, { "Femtocms-Message": "hello" });
    expect(msg.status).toBe(400);
    expect(await errorOf(msg)).toEqual({
      code: "bad_request", message: "This request records nothing, so it takes no message", hint: "An exchanged invitation records no message; leave it out.",
    });
    expect((await row(r.info.id))!.ticket_until).not.toBeNull();
  });

  it("another property or a malformed ticket is 422 validation_failed", async () => {
    const r = await invite("hana");
    const extra = await app.fetch(redeemReq({ invitation: r.invitation, label: "x" }), env);
    expect(extra.status).toBe(422);
    for (const bad of [undefined, "fcmsi_short", K, 42]) {
      const res = await app.fetch(redeemReq(bad === undefined ? {} : { invitation: bad }), env);
      expect(res.status).toBe(422);
      expect((await errorOf(res)).issues[0]).toMatchObject({
        path: "invitation", message: "invitation must be the fcmsi_… text of an invitation note", expected: "fcmsi_ and 32 letters and digits",
      });
    }
    expect((await row(r.info.id))!.ticket_until).not.toBeNull();
  });

  it("it counts no write for any key (it has none), and POST /api/keys/redeem is not caught by /keys/:id routes", async () => {
    const r = await invite("hana");
    const res = await redeem(r.invitation);
    expect(res.status).toBe(201);
    expect((await app.fetch(new Request("https://cms.test/api/keys/redeem", { method: "DELETE", headers: { Authorization: `Bearer ${K}` } }), env)).status).toBe(404);
  });
});

/** A public context whose first `batch` (the guarded exchange) is preceded by `before`: the race, made deterministic. */
function racingCtx(before: () => Promise<unknown>) {
  const base = publicCtx();
  let fired = false;
  const db = new Proxy(base.db, {
    get(t, p) {
      if (p === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await before();
          }
          return t.batch(stmts);
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...base, db };
}

describe("redeemInvitation when the guarded UPDATE changes nothing", () => {
  it("the ticket was used between the read and the UPDATE: 409 and exactly one key.reuse row, no second key", async () => {
    const r = await invite("hana");
    const before = await row(r.info.id);
    const ctx = racingCtx(async () => {
      await env.DB.prepare("UPDATE keys SET ticket_until = NULL, hash = ? WHERE id = ?").bind(await hashKey("fcms_" + "w".repeat(32)), r.info.id).run();
    });
    await expect(redeemInvitation(ctx, r.invitation)).rejects.toMatchObject({ code: "conflict", message: "This invitation has already been used" });
    const rows = await reuseRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "key.reuse", target_id: r.info.id });
    expect(await logRows("key.redeem")).toHaveLength(0);
    expect((await row(r.info.id))!.hash).not.toBe(before!.hash); // only the racer's secret is there
    expect((await row(r.info.id))!.hash).toBe(await hashKey("fcms_" + "w".repeat(32)));
  });

  it("the ticket was revoked between the read and the UPDATE: 401 Invalid invitation, no key.redeem and no key.reuse row", async () => {
    const r = await invite("hana");
    const ctx = racingCtx(async () => {
      await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ?").bind(NOW, r.info.id).run();
    });
    await expect(redeemInvitation(ctx, r.invitation)).rejects.toMatchObject({ code: "unauthorized", message: "Invalid invitation" });
    expect(await logRows("key.redeem")).toHaveLength(0);
    expect(await reuseRows()).toHaveLength(0);
    expect((await row(r.info.id))!.ticket_until).not.toBeNull(); // still pending, and revoked
  });

  it("a second fallback within the hour adds no second key.reuse row", async () => {
    const r = await invite("hana");
    const used = racingCtx(async () => {
      await env.DB.prepare("UPDATE keys SET ticket_until = NULL WHERE id = ?").bind(r.info.id).run();
    });
    await expect(redeemInvitation(used, r.invitation)).rejects.toMatchObject({ code: "conflict" });
    await expect(redeemInvitation(publicCtx(), r.invitation)).rejects.toMatchObject({ code: "conflict" });
    expect(await reuseRows()).toHaveLength(1);
  });
});

describe("redeemInvitation (core)", () => {
  it("needs ctx.from: without it, it throws and uses nothing", async () => {
    const r = await invite("hana");
    await expect(redeemInvitation(createCtx(env, ORIGIN, "public"), r.invitation)).rejects.toThrow(/from/);
    expect((await row(r.info.id))!.ticket_until).not.toBeNull();
  });

  it("returns { key, info } and exchanges once", async () => {
    const r = await invite("hana");
    const out = await redeemInvitation(publicCtx(), r.invitation);
    expect(out.key).toMatch(KEY_RE);
    expect(out.info).toMatchObject({ id: r.info.id, invitation: { until: null, used: true } });
    await expect(redeemInvitation(publicCtx(), r.invitation)).rejects.toMatchObject({ code: "conflict" });
  });

  it("with mcp: a reader or submitter whose role changed since is refused before the ticket is used", async () => {
    const r = await invite("hana");
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"reader"}' WHERE name = 'hana'`).run();
    await expect(redeemInvitation(publicCtx(), r.invitation, undefined, { mcp: true })).rejects.toMatchObject({
      code: "forbidden", message: "A read key cannot use MCP; use a contributor, editor, manager or admin key.",
      hint: `Exchange it in a terminal (npx femtocms login --url ${ORIGIN} --key <invitation>) or with POST /api/keys/redeem.`,
    });
    await env.DB.prepare(`UPDATE users SET roles = '{"inquiries":"submitter"}' WHERE name = 'hana'`).run();
    const submitterRefusal = await redeemInvitation(publicCtx(), r.invitation, undefined, { mcp: true }).catch((e: unknown) => e);
    expect(submitterRefusal).toMatchObject({
      code: "forbidden", message: "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.",
    });
    expect((submitterRefusal as { hint?: string }).hint).toBeUndefined();
    expect((await row(r.info.id))!.ticket_until).not.toBeNull();
    // Without mcp the same row can be exchanged.
    expect((await redeemInvitation(publicCtx(), r.invitation)).key).toMatch(KEY_RE);
  });
});
