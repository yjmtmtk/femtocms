import { env } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCtx } from "../src/core/context";
import { FemtoError } from "../src/core/errors";
import { KEY_RE, bootstrapSql, checkUserName, checkedExpiry, generateKey, hashKey, parseDuration } from "../src/core/key-format";
import { callerFromKeyRow, findActiveKey, keyStatement } from "../src/core/key-auth";
import { createKey, issueChildKey, listKeys, revokeKey } from "../src/core/keys";
import { resolveCaller } from "./fixtures/caller";
import { inviteUser } from "../src/core/invitations";
import { consumeWrites } from "../src/core/limits";
import { addUser, removeUser } from "../src/core/users";
import { authMiddleware, ctxOf, type AuthEnv } from "../src/http/auth";
import { countingDb } from "./fixtures/count-db";
import { holdWrite } from "./fixtures/held-db";
import { ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";
import { pinClock } from "./fixtures/clock";

const admin = () => userCtx("admin", "u_owner", "owner");
const pub = () => createCtx(env, ORIGIN, "public");
const NOW = "2026-12-11T00:00:00.000Z";
const dbKey = (id: string) => env.DB.prepare("SELECT * FROM keys WHERE id = ?").bind(id).first<Record<string, unknown>>();
const activeKeys = async (userId: string) =>
  (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
    .results.map((r) => r.id);

async function withOwner() {
  await seedUser("u_owner", "owner", "admin");
}

afterEach(() => vi.useRealTimers());

describe("key-format", () => {
  it("generateKey gives fcms_ + 32 alphanumeric characters, which KEY_RE accepts", () => {
    const key = generateKey();
    expect(key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(KEY_RE.test(key)).toBe(true);
    expect(generateKey()).not.toBe(key);
    for (const old of ["fcms_admin_", "fcms_read_", "fcms_member_"]) expect(KEY_RE.test(old + "a".repeat(32))).toBe(false);
  });
  it("generateKey uses all 62 characters (unbiased sampling)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) for (const ch of generateKey().slice("fcms_".length)) seen.add(ch);
    expect(seen.size).toBe(62);
  });
  it("hashKey is the SHA-256 hex (known vector)", async () => {
    expect(await hashKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("checkUserName trims and rejects empty, too long and control characters", () => {
    expect(checkUserName("  hana ")).toEqual({ ok: true, name: "hana" });
    expect(checkUserName("x".repeat(100))).toMatchObject({ ok: true });
    for (const bad of ["", "   ", "x".repeat(101), "a\nb", "a\rb", "a\0b", "a\tb", "a\u2028b", 1, null]) {
      expect(checkUserName(bad)).toMatchObject({ ok: false, message: expect.any(String) });
    }
  });
});

describe("createKey / listKeys / revokeKey", () => {
  it("createKey returns a fcms_ key once and stores only hash and prefix", async () => {
    const { user } = await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    const { key, info } = await createKey(admin(), "Hana");
    expect(key).toMatch(KEY_RE);
    expect(info).toEqual({
      id: expect.stringMatching(/^k_[0-9a-z]{12}$/), user: { id: user.id, name: "hana" }, prefix: key.slice(0, 16),
      createdAt: expect.any(String), lastUsedAt: null, revokedAt: null, label: null, parentKeyId: null, clientId: null,
      expiresAt: null, expired: false, limits: null, usage: null, where: null, refusedAt: null, invitation: null, roles: null,
    });
    const row = await dbKey(info.id);
    expect(row).toMatchObject({ user_id: user.id, hash: await hashKey(key), prefix: key.slice(0, 16) });
    expect(JSON.stringify(row)).not.toContain(key);
    const listed = await listKeys(admin());
    expect(listed).toEqual([info]);
    expect(JSON.stringify(listed)).not.toContain(await hashKey(key));
  });

  it("createKey stores a trimmed label and listKeys returns it; an empty label is stored as null", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    const a = await createKey(admin(), "hana", { label: "  claude-code  " });
    expect(a.info.label).toBe("claude-code");
    expect((await dbKey(a.info.id))!.label).toBe("claude-code");
    const dup = await createKey(admin(), "hana", { label: "claude-code" }); // not unique
    expect(dup.info.label).toBe("claude-code");
    const blank = await createKey(admin(), "hana", { label: "   " });
    expect(blank.info.label).toBeNull();
    expect((await dbKey(blank.info.id))!.label).toBeNull();
    expect((await createKey(admin(), "hana", { label: "x".repeat(64) })).info.label).toBe("x".repeat(64));
    expect((await listKeys(admin())).map((k) => k.label)).toEqual(["x".repeat(64), null, "claude-code", "claude-code"]);
  });

  it("a label over 64 characters, with a control character or not a string is validation_failed and creates no key", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    for (const label of ["x".repeat(65), "a\nb", "tab\there", "nul\u0000", 5]) {
      await expect(createKey(admin(), "hana", { label: label as never })).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "label" })],
      });
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first())).toEqual({ n: 0 });
  });

  it("a null label means no label, as on import", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    const { info } = await createKey(admin(), "hana", { label: null });
    expect(info.label).toBeNull();
    expect((await dbKey(info.id))!.label).toBeNull();
  });

  it("a label never takes part in authentication", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    const { key } = await createKey(admin(), "hana", { label: "cursor" });
    await expect(resolveCaller(env, `Bearer ${key}`)).resolves.toMatchObject({ role: "editor", user: { name: "hana" } });
  });

  it("createKey for an unknown or removed user is not_found and creates no user", async () => {
    const err = await createKey(admin(), "ghost").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FemtoError);
    expect(err).toMatchObject({ code: "not_found", hint: "Run users add ghost --roles ... first." });

    await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    await removeUser(admin(), "hana");
    await expect(createKey(admin(), "hana")).rejects.toMatchObject({ code: "not_found", hint: "Run users add hana --roles ... first." });

    // An id-shaped ref is never echoed as a name; a removed user found by id is named; other names are quoted as needed.
    const { user: removed } = await addUser(admin(), { name: "Taro Ito", roles: { "*": "editor" } });
    await removeUser(admin(), removed.id);
    for (const [ref, hint] of [
      ["u_abcdefghijkl", "Run users add <name> --roles <table> first."],
      ["u_owner", "Run users add <name> --roles <table> first."],
      [removed.id, 'Run users add "Taro Ito" --roles ... first.'],
      ["Jiro Sato", 'Run users add "Jiro Sato" --roles ... first.'],
    ]) {
      await expect(createKey(admin(), ref)).rejects.toMatchObject({ code: "not_found", hint });
    }

    expect((await env.DB.prepare("SELECT name FROM users ORDER BY name").all()).results).toEqual([{ name: "hana" }, { name: "Taro Ito" }]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first())).toEqual({ n: 0 });
  });

  it("replace revokes the others in the same batch; replace on the owner leaves exactly the new key active", async () => {
    const { user } = await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    const a = await createKey(admin(), "hana");
    const b = await createKey(admin(), "hana");
    let batches = 0;
    const counting = { ...admin(), db: new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch") return (s: D1PreparedStatement[]) => { batches++; return t.batch(s); };
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) };
    const c = await createKey(counting, "hana", { replace: true });
    expect(batches).toBe(1);
    expect(await activeKeys(user.id)).toEqual([c.info.id]);
    for (const k of [a, b]) await expect(resolveCaller(env, `Bearer ${k.key}`)).rejects.toMatchObject({ code: "unauthorized" });

    await env.DB.exec(await bootstrapSql(generateKey(), NOW));
    await createKey(admin(), "owner");
    const fresh = await createKey(admin(), "owner", { replace: true });
    expect(await activeKeys("u_owner")).toEqual([fresh.info.id]);
    expect((await resolveCaller(env, `Bearer ${fresh.key}`)).user).toEqual({ id: "u_owner", name: "owner" });
    // Without replace the other keys stay.
    const extra = await createKey(admin(), "owner");
    expect(await activeKeys("u_owner")).toEqual([fresh.info.id, extra.info.id]);
  });

  it("the owner's last active key cannot be revoked; two concurrent revokes of its last two keys cannot both succeed", async () => {
    await withOwner();
    const only = await createKey(admin(), "owner");
    const err = await revokeKey(admin(), only.info.id).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "conflict", hint: "To rotate it, run keys create owner --replace." });
    expect((await dbKey(only.info.id))!.revoked_at).toBeNull();

    const second = await createKey(admin(), "owner");
    const results = await Promise.allSettled([revokeKey(admin(), only.info.id), revokeKey(admin(), second.info.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await activeKeys("u_owner")).toHaveLength(1);

    // The hint quotes a renamed owner's name.
    await env.DB.prepare("UPDATE users SET name = 'Big Boss' WHERE id = 'u_owner'").run();
    const [last] = await activeKeys("u_owner");
    await expect(revokeKey(admin(), last!)).rejects.toMatchObject({ code: "conflict", hint: 'To rotate it, run keys create "Big Boss" --replace.' });

    // Other users' keys, other admins' included, can all be revoked.
    await addUser(admin(), { name: "boss", roles: { "*": "admin" } });
    const boss = await createKey(admin(), "boss");
    expect((await revokeKey(admin(), boss.info.id)).revokedAt).not.toBeNull();
  });

  it("only the owner creates or revokes the owner's keys; another admin gets forbidden with a hint and nothing changes", async () => {
    await withOwner();
    const ownKey = await createKey(admin(), "owner");
    await addUser(admin(), { name: "boss", roles: { "*": "admin" } });
    const boss = userCtx("admin", "u_boss", "boss");
    for (const ref of ["owner", "u_owner", "OWNER"]) {
      for (const opts of [undefined, { replace: true }]) {
        await expect(createKey(boss, ref, opts)).rejects.toMatchObject({
          code: "forbidden", message: "Only the owner can create, change or revoke the owner's keys", hint: expect.stringContaining("femtocms deploy"),
        });
      }
    }
    await expect(revokeKey(boss, ownKey.info.id)).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("Only the owner") });
    expect(await activeKeys("u_owner")).toEqual([ownKey.info.id]);
    // A context without a user (internal) is not the owner either.
    await expect(createKey(createCtx(env, ORIGIN, "admin"), "owner")).rejects.toMatchObject({ code: "forbidden" });
    // The owner itself may; other admins still manage everyone else's keys, other admins' included.
    const second = await createKey(admin(), "owner");
    expect((await revokeKey(admin(), ownKey.info.id)).revokedAt).not.toBeNull();
    expect(await activeKeys("u_owner")).toEqual([second.info.id]);
    const other = await createKey(boss, "boss");
    expect((await revokeKey(boss, other.info.id)).revokedAt).not.toBeNull();
  });

  it("revoke is idempotent, and an unknown id is not_found", async () => {
    await addUser(admin(), { name: "site", roles: { "*": "reader" } });
    const { info } = await createKey(admin(), "site");
    const first = await revokeKey(admin(), info.id);
    expect(first.revokedAt).not.toBeNull();
    expect(await revokeKey(admin(), info.id)).toEqual(first);
    await expect(revokeKey(admin(), "k_nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("listKeys is newest first, includes revoked keys, and filters by user (id or name in any case)", async () => {
    await withOwner();
    const { user: hana } = await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    const o = await createKey(admin(), "owner");
    const h1 = await createKey(admin(), "hana");
    const h2 = await createKey(admin(), "hana");
    await revokeKey(admin(), h1.info.id);
    expect((await listKeys(admin())).map((k) => k.id)).toEqual([h2.info.id, h1.info.id, o.info.id]);
    const hanas = await listKeys(admin(), "HANA");
    expect(hanas.map((k) => [k.id, k.user.name, k.revokedAt !== null])).toEqual([[h2.info.id, "hana", false], [h1.info.id, "hana", true]]);
    expect(await listKeys(admin(), hana.id)).toEqual(hanas);
    await expect(listKeys(admin(), "ghost")).rejects.toMatchObject({ code: "not_found" });
  });

  it("key operations need a manager or admin", async () => {
    await withOwner();
    const { info } = await createKey(admin(), "owner");
    for (const ctx of [userCtx("editor", "u_e", "e"), userCtx("contributor", "u_c", "c"), userCtx("reader", "u_r", "r"), pub()]) {
      const expected = ctx.role === "public"
        ? { code: "unauthorized" }
        : { code: "forbidden", message: "This operation requires the manager or admin role", hint: "Ask a manager or admin to do this, or to give you the invite permission." };
      await expect(createKey(ctx, "owner")).rejects.toMatchObject(expected);
      // Listing and revoking are also their own (0.33.0): without a key of their own these callers are not authenticated.
      await expect(listKeys(ctx)).rejects.toMatchObject({ code: "unauthorized" });
      await expect(revokeKey(ctx, info.id)).rejects.toMatchObject({ code: "unauthorized" });
    }
  });
});

describe("keys for managers", () => {
  const mgr = () => userCtx("manager", "u_mia", "mia");
  const ADMIN_TARGET = {
    code: "forbidden", message: "A manager cannot change an admin", hint: "Only an admin can change an admin. Ask the site's administrator.",
  };
  const READER_TARGET = {
    code: "forbidden", message: "A manager cannot change a reader",
    hint: "A table of readers only (a person who reads, such as an auditor, or a service such as a website's server) is invited and looked after only by an admin. Ask the site's administrator.",
  };
  const keyCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;

  beforeEach(async () => {
    await withOwner();
    await seedUser("u_mia", "mia", "manager");
    await seedUser("u_ed", "ed", "editor");
  });

  it("a manager creates, lists and revokes keys of managers, editors and contributors", async () => {
    await seedUser("u_m2", "m2", "manager");
    await seedUser("u_cc", "cc", "contributor");
    for (const ref of ["ed", "m2", "cc", "mia"]) {
      const { key, info } = await createKey(mgr(), ref, { label: "x" });
      expect((await resolveCaller(env, `Bearer ${key}`)).user?.name).toBe(ref);
      expect((await listKeys(mgr(), ref)).map((k) => k.id)).toEqual([info.id]);
      expect((await revokeKey(mgr(), info.id)).revokedAt).not.toBeNull();
      expect((await dbKey(info.id))!.revoked_at).not.toBeNull();
    }
    const kept = await createKey(mgr(), "ed");
    const fresh = await createKey(mgr(), "ed", { replace: true });
    expect(await activeKeys("u_ed")).toEqual([fresh.info.id]);
    expect((await dbKey(kept.info.id))!.revoked_at).not.toBeNull();
  });

  it("a manager cannot see or revoke an admin's or a reader's keys, OAuth children included", async () => {
    await seedUser("u_web", "web", "reader");
    const owner = await createKey(admin(), "owner");
    const child = (await issueChildKey(admin(), { parentKeyId: owner.info.id, clientId: "https://app.test/id.json", label: "Claude" }))!;
    const web = await createKey(admin(), "web");
    const ed = await createKey(admin(), "ed");
    const mine = await createKey(admin(), "mia");
    const mineChild = (await issueChildKey(admin(), { parentKeyId: mine.info.id, clientId: "https://app.test/id.json", label: "Claude" }))!;

    expect((await listKeys(mgr())).map((k) => k.id).sort()).toEqual([ed.info.id, mine.info.id, mineChild.info.id].sort());
    await expect(listKeys(mgr(), "owner")).rejects.toMatchObject(ADMIN_TARGET);
    await expect(listKeys(mgr(), "u_owner")).rejects.toMatchObject(ADMIN_TARGET);
    await expect(listKeys(mgr(), "web")).rejects.toMatchObject(READER_TARGET);

    for (const id of [owner.info.id, child.info.id]) await expect(revokeKey(mgr(), id)).rejects.toMatchObject(ADMIN_TARGET);
    await expect(revokeKey(mgr(), web.info.id)).rejects.toMatchObject(READER_TARGET);
    for (const k of [owner, child, web]) expect(await findActiveKey(env.DB, k.key)).not.toBeNull();

    const before = await keyCount();
    for (const opts of [undefined, { replace: true }]) {
      await expect(createKey(mgr(), "owner", opts)).rejects.toMatchObject(ADMIN_TARGET);
      await expect(createKey(mgr(), "web", opts)).rejects.toMatchObject(READER_TARGET);
    }
    expect(await keyCount()).toBe(before);
    for (const k of [owner, child, web]) expect(await findActiveKey(env.DB, k.key)).not.toBeNull();
  });

  it("replace never revokes an admin's keys when the manager's insert was refused", async () => {
    const old = await createKey(admin(), "ed");
    const h = holdWrite(mgr(), /^\s*INSERT INTO keys\b/i);
    const call = createKey(h.ctx, "ed", { replace: true });
    await h.reached;
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"admin"}' WHERE id = 'u_ed'`).run();
    h.release();
    await expect(call).rejects.toMatchObject(ADMIN_TARGET);
    expect(await activeKeys("u_ed")).toEqual([old.info.id]);
    expect(await keyCount()).toBe(1);
  });

  it("a promotion before a manager's revoke wins", async () => {
    const k = await createKey(admin(), "ed");
    const child = (await issueChildKey(admin(), { parentKeyId: k.info.id, clientId: "c", label: "app" }))!;
    const h = holdWrite(mgr(), /^\s*UPDATE keys\b/i);
    const call = revokeKey(h.ctx, k.info.id);
    await h.reached;
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"admin"}' WHERE id = 'u_ed'`).run();
    h.release();
    await expect(call).rejects.toMatchObject(ADMIN_TARGET);
    expect(await activeKeys("u_ed")).toEqual([k.info.id, child.info.id]);
  });
});

describe("child keys", () => {
  const parentOf = async (userName = "owner") => {
    await withOwner();
    await seedUser("u_ann", "ann", "editor");
    return createKey(admin(), userName);
  };

  it("issueChildKey makes a child of the parent's user with client_id and label", async () => {
    await withOwner();
    await seedUser("u_ann", "ann", "editor");
    const parent = await createKey(admin(), "ann");
    const child = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "https://app.test/id.json", label: "Claude" }))!;
    expect(child.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(child.info).toMatchObject({
      user: { id: "u_ann", name: "ann" }, label: "Claude", parentKeyId: parent.info.id, clientId: "https://app.test/id.json", revokedAt: null,
    });
    expect(await findActiveKey(env.DB, child.key)).toMatchObject({ keyId: child.info.id, parentKeyId: parent.info.id, user: { id: "u_ann", role: "editor" } });
    expect(await findActiveKey(env.DB, parent.key)).toMatchObject({ parentKeyId: null });
    expect(await resolveCaller(env, `Bearer ${child.key}`)).toEqual({ role: "editor", user: { id: "u_ann", name: "ann" } });
    expect((await listKeys(admin(), "ann")).find((k) => k.id === child.info.id)).toMatchObject({ parentKeyId: parent.info.id, clientId: "https://app.test/id.json" });
    expect(parent.info).toMatchObject({ parentKeyId: null, clientId: null });
  });

  it("a child key copies its parent's expiry and limits; an expired parent issues nothing", async () => {
    const parent = await parentOf();
    const limits = '[{"count":5,"per":"minute"}]';
    await env.DB.prepare("UPDATE keys SET expires_at = ?, limits = ? WHERE id = ?").bind("2999-01-01T00:00:00.000Z", limits, parent.info.id).run();
    const child = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c", label: "Claude" }))!;
    expect(await dbKey(child.info.id)).toMatchObject({ expires_at: "2999-01-01T00:00:00.000Z", limits });

    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE id = ?").bind("2020-01-01T00:00:00.000Z", parent.info.id).run();
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
    expect(await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c2", label: "app" })).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n).toBe(before);
    expect((await dbKey(child.info.id))!.revoked_at).toBeNull(); // nothing was revoked either
  });

  it("a bad app name never throws: control characters and length are cleaned, or the label is dropped", async () => {
    const parent = await parentOf();
    const a = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c1", label: "x".repeat(200) }))!;
    expect(a.info.label).toBe("x".repeat(64));
    const b = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c2", label: "My\nApp" }))!;
    expect(b.info.label).toBe("My App");
    const c = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c3", label: "  " }))!;
    expect(c.info.label).toBeNull();
  });

  it("issuing again for the same parent and client revokes the earlier child; another client keeps its own", async () => {
    const parent = await parentOf();
    const issue = (clientId: string) => issueChildKey(admin(), { parentKeyId: parent.info.id, clientId, label: "app" });
    const a1 = (await issue("client-a"))!;
    const b1 = (await issue("client-b"))!;
    const a2 = (await issue("client-a"))!;
    expect(await findActiveKey(env.DB, a1.key)).toBeNull();
    expect(await findActiveKey(env.DB, a2.key)).not.toBeNull();
    expect(await findActiveKey(env.DB, b1.key)).not.toBeNull();
    expect(await findActiveKey(env.DB, parent.key)).not.toBeNull();
    // Another parent's child of the same client is untouched.
    const other = await createKey(admin(), "ann");
    const o1 = (await issueChildKey(admin(), { parentKeyId: other.info.id, clientId: "client-a", label: "app" }))!;
    await issue("client-a");
    expect(await findActiveKey(env.DB, o1.key)).not.toBeNull();
  });

  it("issueChildKey returns null when the parent is revoked or its user removed (and creates nothing)", async () => {
    await withOwner();
    await addUser(admin(), { name: "ann", roles: { "*": "editor" } });
    await addUser(admin(), { name: "bob", roles: { "*": "editor" } });
    const annKey = await createKey(admin(), "ann");
    const bobKey = await createKey(admin(), "bob");
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
    const before = await count();

    await removeUser(admin(), "ann");
    expect(await issueChildKey(admin(), { parentKeyId: annKey.info.id, clientId: "c", label: "app" })).toBeNull();

    await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ?").bind(NOW, bobKey.info.id).run();
    expect(await issueChildKey(admin(), { parentKeyId: bobKey.info.id, clientId: "c", label: "app" })).toBeNull();
    expect(await issueChildKey(admin(), { parentKeyId: "k_nope", clientId: "c", label: "app" })).toBeNull();
    expect(await count()).toBe(before);
  });

  it("issueChildKey with a child as parent returns null (one level only)", async () => {
    const parent = await parentOf();
    const child = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "a", label: "app" }))!;
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
    const before = await count();
    expect(await issueChildKey(admin(), { parentKeyId: child.info.id, clientId: "b", label: "app" })).toBeNull();
    expect(await count()).toBe(before);
    expect(await findActiveKey(env.DB, child.key)).not.toBeNull();
  });

  it("revoking a key revokes its children (the child then fails findActiveKey)", async () => {
    await withOwner();
    await seedUser("u_ann", "ann", "editor");
    const parent = await createKey(admin(), "ann");
    const sibling = await createKey(admin(), "ann");
    const c1 = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "a", label: "app" }))!;
    const c2 = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "b", label: "app" }))!;
    const sc = (await issueChildKey(admin(), { parentKeyId: sibling.info.id, clientId: "a", label: "app" }))!;
    await revokeKey(admin(), parent.info.id);
    for (const k of [parent.key, c1.key, c2.key]) expect(await findActiveKey(env.DB, k)).toBeNull();
    expect(await findActiveKey(env.DB, sibling.key)).not.toBeNull();
    expect(await findActiveKey(env.DB, sc.key)).not.toBeNull();
    expect((await dbKey(c1.info.id))!.revoked_at).not.toBeNull();
    // Revoking only a child leaves the parent alone.
    await revokeKey(admin(), sc.info.id);
    expect(await findActiveKey(env.DB, sibling.key)).not.toBeNull();
  });

  it("the owner cannot revoke their key when only its children remain active (conflict, nothing revoked)", async () => {
    await withOwner();
    const parent = await createKey(admin(), "owner");
    const child = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "a", label: "app" }))!;
    await expect(revokeKey(admin(), parent.info.id)).rejects.toMatchObject({ code: "conflict" });
    expect(await findActiveKey(env.DB, parent.key)).not.toBeNull();
    expect(await findActiveKey(env.DB, child.key)).not.toBeNull();

    // With another independent owner key, the parent and its child both go.
    const other = await createKey(admin(), "owner");
    await revokeKey(admin(), parent.info.id);
    expect(await findActiveKey(env.DB, parent.key)).toBeNull();
    expect(await findActiveKey(env.DB, child.key)).toBeNull();
    expect(await activeKeys("u_owner")).toEqual([other.info.id]);
    // The remaining one is now protected.
    await expect(revokeKey(admin(), other.info.id)).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("resolveCaller", () => {
  it("resolveCaller: valid → role and user; revoked, removed user, malformed or unknown → unauthorized", async () => {
    await env.DB.exec(await bootstrapSql("fcms_" + "a".repeat(32), NOW));
    expect(await resolveCaller(env, `Bearer fcms_${"a".repeat(32)}`)).toEqual({ role: "admin", user: { id: "u_owner", name: "owner" } });
    expect(await resolveCaller(env, null)).toEqual({ role: "public", user: null });

    const { user } = await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    const live = await createKey(admin(), "hana");
    const revoked = await createKey(admin(), "hana");
    await revokeKey(admin(), revoked.info.id);
    expect(await resolveCaller(env, `bearer ${live.key}`)).toEqual({ role: "contributor", user: { id: user.id, name: "hana" } });

    const errors: unknown[] = [];
    const reject = async (h: string) => {
      const err = await resolveCaller(env, h).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "unauthorized" });
      errors.push(err);
    };
    for (const h of [
      `Bearer ${revoked.key}`, "", live.key, `Basic ${live.key}`, "Bearer", "Bearer ", `Bearer ${live.key} extra`,
      "Bearer garbage", `Bearer ${live.key.slice(0, -1)}`, `Bearer ${live.key}x`, `Bearer fcms_admin_${"a".repeat(32)}`,
      `Bearer ${generateKey()}`,
    ]) {
      await reject(h);
    }
    // A key of a removed user is rejected even if its row was not revoked (the two checks back each other up).
    await env.DB.prepare("UPDATE users SET removed_at = ? WHERE id = ?").bind(NOW, user.id).run();
    expect((await dbKey(live.info.id))!.revoked_at).toBeNull();
    await reject(`Bearer ${live.key}`);

    // Same message every time, and never the token.
    const shapes = new Set(errors.map((e) => JSON.stringify({ m: (e as FemtoError).message, h: (e as FemtoError).hint })));
    expect(shapes.size).toBe(1);
    expect([...shapes][0]).not.toContain(live.key);
  });

  it("a role change applies to every key of the user at once", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    const a = await createKey(admin(), "hana");
    const b = await createKey(admin(), "hana");
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"editor"}' WHERE name = 'hana'`).run();
    for (const k of [a, b]) expect((await resolveCaller(env, `Bearer ${k.key}`)).role).toBe("editor");
  });

  it("with waitUntil, last_used_at is updated (not awaited) at most once a minute; without it, never", async () => {
    await addUser(admin(), { name: "site", roles: { "*": "reader" } });
    const { key, info } = await createKey(admin(), "site");
    await resolveCaller(env, `Bearer ${key}`);
    expect((await dbKey(info.id))!.last_used_at).toBeNull();

    const pending: Promise<unknown>[] = [];
    await resolveCaller(env, `Bearer ${key}`, (p) => pending.push(p));
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const used = (await dbKey(info.id))!.last_used_at as string;
    expect(used).toMatch(/^\d{4}-\d\d-\d\dT/);
    const pending2: Promise<unknown>[] = [];
    await resolveCaller(env, `Bearer ${key}`, (p) => pending2.push(p));
    expect(pending2).toHaveLength(0);
  });
});

describe("authMiddleware", () => {
  const build = () => {
    const app = new Hono<AuthEnv>();
    app.onError((e, c) => (e instanceof FemtoError ? c.json({ error: { code: e.code } }, e.status as 401) : c.json({ error: "boom" }, 500)));
    app.use("*", authMiddleware);
    app.get("/who", async (c) => {
      const ctx = await ctxOf(c);
      return c.json({ role: ctx.role, user: ctx.user, origin: ctx.origin, site: ctx.siteName });
    });
    return app;
  };
  it("no header means public with no user, and the origin is taken from the URL (works without executionCtx)", async () => {
    const res = await build().request("https://cms.test/who", {}, env);
    expect(await res.json()).toEqual({ role: "public", user: null, origin: "https://cms.test", site: env.SITE_NAME });
  });
  it("a valid key gives ctx.user with the user's role; an invalid key gives 401", async () => {
    const { user } = await addUser(admin(), { name: "hana", roles: { "*": "editor" } });
    const { key } = await createKey(admin(), "hana");
    const app = build();
    const res = await app.request("https://cms.test/who", { headers: { Authorization: `Bearer ${key}` } }, env);
    expect(await res.json()).toMatchObject({ role: "editor", user: { id: user.id, name: "hana", role: "editor" } });
    expect((await app.request("https://cms.test/who", { headers: { Authorization: "Bearer nope" } }, env)).status).toBe(401);
  });
  it("with executionCtx, last_used_at is updated through waitUntil", async () => {
    await addUser(admin(), { name: "site", roles: { "*": "reader" } });
    const { key, info } = await createKey(admin(), "site");
    const pending: Promise<unknown>[] = [];
    const exec = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    await build().fetch(new Request("https://cms.test/who", { headers: { Authorization: `Bearer ${key}` } }), env, exec);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect((await dbKey(info.id))!.last_used_at).not.toBeNull();
  });
  it("a malformed bearer header is rejected without a D1 call", async () => {
    const counter = countingDb(env.DB);
    for (const h of ["Bearer garbage", "Basic x", "Bearer", `Bearer fcms_admin_${"a".repeat(32)}`]) {
      const res = await build().request("https://cms.test/who", { headers: { Authorization: h } }, { ...env, DB: counter.db });
      expect(res.status).toBe(401);
    }
    expect(counter.calls).toHaveLength(0);
  });
  it("contexts carry no user for public callers and internal contexts", () => {
    expect(createCtx(env, ORIGIN, "admin").user).toBeNull();
    expect(createCtx(env, ORIGIN, "public", { id: "u_x", name: "x" }).user).toBeNull();
    const none = { keyRoles: null, hidden: [], restricted: [], canInvite: false };
    expect(userCtx("reader", "u_x", "x").user).toEqual({ id: "u_x", name: "x", role: "reader", roles: { "*": "reader" }, storedRoles: { "*": "reader" }, ...none });
    expect(userCtx("editor", "u_x", "x", ["news"]).user).toEqual({ id: "u_x", name: "x", role: "editor", roles: { news: "editor" }, storedRoles: { news: "editor" }, ...none });
    // Without a table, the role stands for "*", stored and effective alike.
    expect(createCtx(env, ORIGIN, "editor", { id: "u_x", name: "x" }).user).toEqual({
      id: "u_x", name: "x", role: "editor", roles: { "*": "editor" }, storedRoles: { "*": "editor" }, ...none,
    });
    expect(userCtx({ "*": "reader", news: "editor" }, "u_x", "x").user).toMatchObject({ role: "editor", roles: { "*": "reader", news: "editor" } });
  });
  it("a key's caller carries the user's role table, and the key's root id and limits", async () => {
    await withOwner();
    await seedUser("u_ann", "ann", "editor", { collections: ["news", "docs"] });
    const parent = await createKey(admin(), "ann");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE id = ?").bind('[{"count":5,"per":"minute"}]', parent.info.id).run();
    const child = (await issueChildKey(admin(), { parentKeyId: parent.info.id, clientId: "c", label: "app" }))!;
    const plain = await createKey(admin(), "owner");
    const callerOf = async (key: string) => {
      const row = await keyStatement(env.DB, await hashKey(key)).first();
      return callerFromKeyRow(row, new Date(NOW));
    };
    expect(await callerOf(parent.key)).toEqual({
      role: "editor",
      user: {
        id: "u_ann", name: "ann", roles: { news: "editor", docs: "editor" }, storedRoles: { news: "editor", docs: "editor" }, keyRoles: null,
        hidden: [], restricted: [], canInvite: false,
      },
      keyId: parent.info.id, rootKeyId: parent.info.id,
      limits: [{ count: 5, per: "minute" }], expiresAt: null, connection: parent.info.prefix, lastUsedAt: null, where: null, ownWhere: null, refusedAt: null,
    });
    expect(await callerOf(child.key)).toMatchObject({ keyId: child.info.id, rootKeyId: parent.info.id, limits: [{ count: 5, per: "minute" }], where: null, ownWhere: null });
    // A child key's rule is its own (`ownWhere`); `where` stays the root's, read live. A root key's rule is never its `ownWhere`.
    await env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind('{"host":["a.test"]}', parent.info.id).run();
    await env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind('{"ip":["203.0.113.0/24"]}', child.info.id).run();
    expect(await callerOf(parent.key)).toMatchObject({ where: { host: ["a.test"] }, ownWhere: null });
    expect(await callerOf(child.key)).toMatchObject({ where: { host: ["a.test"] }, ownWhere: { ip: ["203.0.113.0/24"] } });
    expect(await callerOf(plain.key)).toMatchObject({ role: "admin", user: { roles: { "*": "admin" } }, limits: null });
    expect(callerFromKeyRow(undefined, new Date(NOW))).toBeNull();
  });
});

describe("checkedExpiry and parseDuration", () => {
  const now = new Date("2026-12-18T00:00:00Z");
  const refused = (input: unknown) => expect(() => checkedExpiry(input, now)).toThrow(expect.objectContaining({
    code: "validation_failed", issues: [expect.objectContaining({ path: "expiresAt" })],
  }));
  it("a bare date ends that UTC day; past times are refused", () => {
    expect(checkedExpiry("2027-01-31", now)).toBe("2027-02-01T00:00:00.000Z");
    expect(checkedExpiry("2027-12-31", now)).toBe("2028-01-01T00:00:00.000Z");
    expect(checkedExpiry("2026-12-18", now)).toBe("2026-12-19T00:00:00.000Z");
    expect(checkedExpiry("2027-01-31T09:00:00+09:00", now)).toBe("2027-01-31T00:00:00.000Z");
    expect(checkedExpiry("2027-01-31T09:00:00.5Z", now)).toBe("2027-01-31T09:00:00.500Z");
    expect(checkedExpiry("2027-01-31T09:00Z", now)).toBe("2027-01-31T09:00:00.000Z");
    expect(() => checkedExpiry("2026-12-17", now)).toThrow(expect.objectContaining({ code: "validation_failed" }));
    refused("2026-12-18T00:00:00Z"); // not after now
    refused("2026-12-17T23:59:59Z");
  });
  it("none is null; anything that is not a date or a date-time with a zone is refused", () => {
    expect(checkedExpiry(undefined, now)).toBeNull();
    expect(checkedExpiry(null, now)).toBeNull();
    for (const bad of ["", "tomorrow", "2027-02-30", "2027-13-01", "2027-01-31T09:00:00", "2027-01-31 09:00:00Z", "7d", 20271231, true, {}, ["2027-01-31"]]) refused(bad);
  });
  it("a date-time that is not a real moment is refused like a bare date (no rolling over)", () => {
    for (const bad of ["2027-02-30T00:00:00Z", "2027-04-31T10:00:00+09:00", "2027-02-29T00:00:00Z", "2027-01-31T24:00:00Z", "2027-01-31T09:60:00Z", "2027-01-31T09:00:60Z", "2027-01-31T09:00:00+24:00"]) refused(bad);
    expect(checkedExpiry("2028-02-29T00:00:00Z", now)).toBe("2028-02-29T00:00:00.000Z"); // a leap day is real
  });
  it("years after 9999 are refused, so stored text is always the 24-character ISO form", () => {
    refused("9999-12-31"); // would end on 10000-01-01
    refused("10000-01-01T00:00:00Z");
    refused("9999-12-31T23:59:59.999-01:00"); // 10000-01-01T00:59:59.999Z
    expect(checkedExpiry("9999-12-31T23:59:59.999Z", now)).toBe("9999-12-31T23:59:59.999Z");
    expect(checkedExpiry("9999-12-30", now)).toBe("9999-12-31T00:00:00.000Z");
  });
  it("parseDuration reads <n>d and <n>h", () => {
    expect(parseDuration("7d", now)).toBe("2026-12-25T00:00:00.000Z");
    expect(parseDuration("12h", now)).toBe("2026-12-18T12:00:00.000Z");
    for (const bad of ["0d", "0h", "-1d", "1.5d", "7", "d", "7w", "7D", " 7d", "2027-01-31", "", "99999999999999999999d", "99999999d"]) expect(parseDuration(bad, now), bad).toBeNull();
  });
});

describe("createKey with an expiry and limits", () => {
  const FUTURE = "2999-01-01T00:00:00.000Z";
  it("stores the expiry as ISO and the limits as JSON, and returns them formatted", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    const { info } = await createKey(admin(), "hana", { expiresAt: "2999-01-01", limits: ["5/minute", "100/day"] });
    expect(info).toMatchObject({
      expiresAt: "2999-01-02T00:00:00.000Z", expired: false, limits: ["5/minute", "100/day"],
      usage: [{ limit: "5/minute", count: 0 }, { limit: "100/day", count: 0 }],
    });
    expect(await dbKey(info.id)).toMatchObject({ expires_at: "2999-01-02T00:00:00.000Z", limits: '[{"count":5,"per":"minute"},{"count":100,"per":"day"}]' });
    const plain = await createKey(admin(), "hana");
    expect(await dbKey(plain.info.id)).toMatchObject({ expires_at: null, limits: null });
  });
  it("refuses a bad expiry or bad limits before writing anything", async () => {
    await addUser(admin(), { name: "hana", roles: { "*": "contributor" } });
    await expect(createKey(admin(), "hana", { expiresAt: "2020-01-01" })).rejects.toMatchObject({ code: "validation_failed" });
    await expect(createKey(admin(), "hana", { expiresAt: "soon" })).rejects.toMatchObject({ code: "validation_failed" });
    await expect(createKey(admin(), "hana", { limits: ["5/week"] })).rejects.toMatchObject({ code: "validation_failed" });
    await expect(createKey(admin(), "hana", { limits: "5/day" })).rejects.toMatchObject({ code: "validation_failed" });
    expect(await activeKeys("u_hana")).toEqual([]);
  });
  it("a submitter key without limits gets 5/minute and 100/day; given limits are kept", async () => {
    await withOwner();
    await seedUser("u_form", "form", "submitter", { collections: ["inquiries"] });
    const plain = await createKey(admin(), "form");
    expect(plain.info.limits).toEqual(["5/minute", "100/day"]);
    expect(await dbKey(plain.info.id)).toMatchObject({ limits: '[{"count":5,"per":"minute"},{"count":100,"per":"day"}]' });
    expect((await createKey(admin(), "form", { limits: [] })).info.limits).toEqual(["5/minute", "100/day"]);
    expect((await createKey(admin(), "form", { limits: ["2/hour"] })).info.limits).toEqual(["2/hour"]);
  });
  it("the owner's keys cannot have limits, and the owner keeps a key with no expiry", async () => {
    await withOwner();
    await expect(createKey(admin(), "owner", { limits: ["5/minute"] })).rejects.toMatchObject({
      code: "bad_request", message: "The owner's keys cannot have write limits",
    });
    expect(await activeKeys("u_owner")).toEqual([]);

    // No other key with no expiry: an expiring key is refused, with or without replace.
    await expect(createKey(admin(), "owner", { expiresAt: FUTURE })).rejects.toMatchObject({ code: "conflict" });
    expect(await activeKeys("u_owner")).toEqual([]);
    const first = await createKey(admin(), "owner");
    await expect(createKey(admin(), "owner", { expiresAt: FUTURE, replace: true })).rejects.toMatchObject({ code: "conflict" });
    expect(await activeKeys("u_owner")).toEqual([first.info.id]);
    // The owner has a key with no expiry: another with an expiry is fine.
    const timed = await createKey(admin(), "owner", { expiresAt: FUTURE });
    expect(timed.info.expiresAt).toBe(FUTURE);
    expect(await activeKeys("u_owner")).toEqual([first.info.id, timed.info.id]);
    // An expiring key does not count as the owner's key with no expiry.
    await revokeKey(admin(), timed.info.id);
    await expect(revokeKey(admin(), first.info.id)).rejects.toMatchObject({ code: "conflict" });
    expect(await activeKeys("u_owner")).toEqual([first.info.id]);
  });
  it("revokeKey counts only active keys with no expiry as the owner's other keys", async () => {
    await withOwner();
    const a = await createKey(admin(), "owner");
    const b = await createKey(admin(), "owner");
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE id = ?").bind(FUTURE, b.info.id).run();
    await expect(revokeKey(admin(), a.info.id)).rejects.toMatchObject({ code: "conflict" });
    expect((await revokeKey(admin(), b.info.id)).revokedAt).not.toBeNull();
    expect(await activeKeys("u_owner")).toEqual([a.info.id]);
  });
  it("other users' keys may have an expiry and limits freely, with replace too", async () => {
    await withOwner();
    await addUser(admin(), { name: "boss", roles: { "*": "admin" } }); // user ids are generated: look the keys up by name
    const old = await createKey(admin(), "boss");
    const next = await createKey(admin(), "boss", { expiresAt: FUTURE, limits: ["9/day"], replace: true });
    const rows = await env.DB.prepare("SELECT id FROM keys WHERE user_id = (SELECT id FROM users WHERE name = 'boss') AND revoked_at IS NULL").all<{ id: string }>();
    expect(rows.results.map((r) => r.id)).toEqual([next.info.id]);
    expect((await dbKey(old.info.id))!.revoked_at).not.toBeNull();
  });
});

describe("a key with write limits or an expiry cannot create keys", () => {
  const FUTURE = "2999-01-01T00:00:00.000Z";
  const refusal = {
    code: "forbidden", message: "This key cannot create or change keys",
    hint: "Keys with write limits or an expiry cannot create or change keys; use a key without them.",
  };
  const limitedKey = { ...testKey("k_limited", "limited"), limits: [{ count: 5, per: "minute" as const }] };
  const expiringKey = { ...testKey("k_expiring", "expiring"), expiresAt: FUTURE };
  const asManager = (key: ReturnType<typeof testKey>, id: string) => createCtx(env, ORIGIN, "manager", { id, name: "mgr" }, key);

  for (const [name, key] of [["limits", limitedKey], ["an expiry", expiringKey]] as const) {
    it(`a manager key with ${name} cannot createKey (self with replace, or another user) or inviteUser; nothing is written`, async () => {
      await withOwner();
      const mgr = (await addUser(admin(), { name: "mgr", roles: { "*": "manager" } })).user;
      await addUser(admin(), { name: "ed", roles: { "*": "editor" } });
      const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>();
      const ctx = asManager(key, mgr.id);
      await expect(createKey(ctx, "mgr", { replace: true })).rejects.toMatchObject(refusal);
      await expect(createKey(ctx, "mgr")).rejects.toMatchObject(refusal);
      await expect(createKey(ctx, "ed")).rejects.toMatchObject(refusal);
      await expect(createKey(ctx, "ed", { limits: ["1/day"], expiresAt: FUTURE })).rejects.toMatchObject(refusal);
      await expect(inviteUser(ctx, { user: "ed" })).rejects.toMatchObject(refusal);
      await expect(inviteUser(ctx, { user: "newbie" })).rejects.toMatchObject(refusal);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first()).toEqual(before);
      expect(await env.DB.prepare("SELECT name FROM users WHERE name = 'newbie'").first()).toBeNull();
    });
  }
  it("an admin key with limits is refused too; a key without limits or expiry still creates keys", async () => {
    await withOwner();
    const boss = (await addUser(admin(), { name: "boss", roles: { "*": "admin" } })).user;
    await addUser(admin(), { name: "ed", roles: { "*": "editor" } });
    const limitedAdmin = createCtx(env, ORIGIN, "admin", { id: boss.id, name: "boss" }, limitedKey);
    await expect(createKey(limitedAdmin, "ed")).rejects.toMatchObject(refusal);
    const plain = asManager(testKey("k_plain", "plain"), "u_mgr");
    expect((await createKey(plain, "ed")).info.user.name).toBe("ed");
    expect((await inviteUser(plain, { user: "ed" })).user.name).toBe("ed");
  });
  it("OAuth child key issuing is unaffected", async () => {
    await withOwner();
    const parent = await createKey(admin(), "owner");
    const ctx = createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" }, limitedKey);
    expect(await issueChildKey(ctx, { parentKeyId: parent.info.id, clientId: "c", label: "app" })).not.toBeNull();
  });
});

describe("listKeys shows expiry, limits and usage", () => {
  it("shows expiresAt, expired, the formatted limits and the current window's count of each", async () => {
    pinClock(); // the write and the list in one UTC minute and day
    await withOwner();
    await seedUser("u_form", "form", "submitter", { collections: ["inquiries"] });
    const form = await createKey(admin(), "form");
    const past = await createKey(admin(), "owner", {});
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE id = ?").bind("2020-01-01T00:00:00.000Z", past.info.id).run();
    const child = (await issueChildKey(admin(), { parentKeyId: form.info.id, clientId: "c", label: "app" }))!;

    // One counted write on the form key, one more through its OAuth child (counted on the root).
    const caller = (id: string) => createCtx(env, ORIGIN, "submitter", { id: "u_form", name: "form" }, { ...testKey(id, "form"), rootId: form.info.id, limits: [{ count: 5, per: "minute" }, { count: 100, per: "day" }] });
    await consumeWrites(caller(form.info.id), 1);
    const listed = await listKeys(admin());
    const byId = (id: string) => listed.find((k) => k.id === id)!;
    expect(byId(form.info.id)).toMatchObject({
      expiresAt: null, expired: false, limits: ["5/minute", "100/day"],
      usage: [{ limit: "5/minute", count: 1 }, { limit: "100/day", count: 1 }],
    });
    expect(byId(child.info.id)).toMatchObject({ limits: ["5/minute", "100/day"], usage: [{ limit: "5/minute", count: 1 }, { limit: "100/day", count: 1 }] });
    expect(byId(past.info.id)).toMatchObject({ expiresAt: "2020-01-01T00:00:00.000Z", expired: true, limits: null, usage: null });
    // Counts of an earlier window do not show.
    await env.DB.prepare("UPDATE key_counts SET window_start = '2020-01-01T00:00:00.000Z' WHERE key_id = ? AND per = 'minute'").bind(form.info.id).run();
    expect((await listKeys(admin(), "form")).find((k) => k.id === form.info.id)!.usage).toEqual([{ limit: "5/minute", count: 0 }, { limit: "100/day", count: 1 }]);
  });
});

describe("key expiry", () => {
  const expire = (id: string, at: string | null) => env.DB.prepare("UPDATE keys SET expires_at = ? WHERE id = ?").bind(at, id).run();

  it("callerFromKeyRow throws key_expired at or after expires_at; a later expiry works", async () => {
    await withOwner();
    const k = await createKey(admin(), "owner");
    const callerAt = async (now: string) => callerFromKeyRow(await keyStatement(env.DB, await hashKey(k.key)).first(), new Date(now));
    await expire(k.info.id, "2026-12-11T00:00:00.000Z");
    expect(await callerAt("2026-12-10T23:59:59.999Z")).toMatchObject({ keyId: k.info.id });
    for (const at of ["2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z"]) {
      await expect(callerAt(at)).rejects.toMatchObject({
        code: "key_expired", status: 401, message: "This API key has expired", hint: "Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin.",
      });
    }
  });

  it("an expiry that cannot be read counts as expired (fails closed)", async () => {
    await withOwner();
    const k = await createKey(admin(), "owner");
    await expire(k.info.id, "not a date");
    const row = await keyStatement(env.DB, await hashKey(k.key)).first();
    expect(() => callerFromKeyRow(row, new Date(NOW))).toThrow(expect.objectContaining({ code: "key_expired" }));
    expect((await findActiveKey(env.DB, k.key))).toMatchObject({ expiresAt: "not a date", expired: true });
    expect((await listKeys(admin())).find((i) => i.id === k.info.id)).toMatchObject({ expired: true });
  });

  it("resolveCaller refuses an expired key with key_expired; findActiveKey reports expiresAt", async () => {
    await withOwner();
    const k = await createKey(admin(), "owner");
    expect((await findActiveKey(env.DB, k.key))!.expiresAt).toBeNull();
    await expire(k.info.id, "2020-01-01T00:00:00.000Z");
    await expect(resolveCaller(env, `Bearer ${k.key}`)).rejects.toMatchObject({ code: "key_expired" });
    expect((await findActiveKey(env.DB, k.key))!.expiresAt).toBe("2020-01-01T00:00:00.000Z");
    await expire(k.info.id, "2999-01-01T00:00:00.000Z");
    expect(await resolveCaller(env, `Bearer ${k.key}`)).toMatchObject({ role: "admin" });
  });
});
