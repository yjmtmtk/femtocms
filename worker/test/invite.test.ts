import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handoverMessage } from "../src/core/handover";
import { inviteUser } from "../src/core/invitations";
import { redeemInvitation } from "../src/core/invitations";
import { findActiveKey } from "../src/core/key-auth";
import { createKey } from "../src/core/keys";
import { createCtx } from "../src/core/context";
import { resolveCaller } from "./fixtures/caller";
import { addUser, findUser, removeUser } from "../src/core/users";
import { VERSION } from "../src/version";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

const admin = () => userCtx("admin", "u_owner", "owner");
const mgr = () => userCtx("manager", "u_mia", "mia");
const ticketOf = (m: string) => /^Invitation: +(\S+)$/m.exec(m)![1]!;
const untilOf = async (keyId: string) => (await env.DB.prepare("SELECT ticket_until FROM keys WHERE id = ?").bind(keyId).first<{ ticket_until: string }>())!.ticket_until;
/** Exchanges the ticket of a note for the key (from a public context), as the invited person would. */
const exchange = async (note: string) =>
  (await redeemInvitation({ ...createCtx(env, ORIGIN, "public"), from: { ip: null, host: "cms.test" } }, ticketOf(note))).key;

const ADMIN_TARGET = {
  code: "forbidden", message: "A manager cannot change an admin", hint: "Only an admin can change an admin. Ask the site's administrator.",
};
const READER_TARGET = {
  code: "forbidden", message: "A manager cannot change a reader",
  hint: "A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.",
};
const cannotGive = (role: string) => ({
  code: "forbidden", message: `A manager cannot give the ${role} role`,
  hint: "A manager can give the roles manager, editor and contributor. Ask the site's administrator for anything else.",
});
const isReader = (name: string) => ({
  code: "bad_request", message: `${name} is a reader, and readers cannot use MCP, so there is no handover message`,
  hint: "Use this key on a server and read through the HTTP API.",
});
const isSubmitter = (name: string) => ({
  code: "bad_request", message: `${name} is a submitter, and submitters cannot use MCP, so there is no handover message`,
  hint: "Use this key on a server and write through the HTTP API.",
});

const activeKeys = async (userId: string) =>
  (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
    .results.map((r) => r.id);
/** Every user and key row, to show that a refused invite wrote nothing. */
const snapshot = async () => ({
  users: (await env.DB.prepare("SELECT * FROM users ORDER BY id").all()).results,
  keys: (await env.DB.prepare("SELECT * FROM keys ORDER BY id").all()).results,
});

describe("inviteUser", () => {
  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("inviteUser creates an editor by default and returns the invitation note: a ticket, never a key, which only an exchange turns into one", async () => {
    const r = await inviteUser(mgr(), { user: "Tanaka" });
    expect(r.user).toMatchObject({ name: "Tanaka", role: "editor", removedAt: null });
    const ticket = ticketOf(r.invitation);
    expect(ticket).toMatch(/^fcmsi_[0-9a-zA-Z]{32}$/);
    expect(r.invitation).toBe(handoverMessage({
      siteName: env.SITE_NAME, url: ORIGIN, invitation: ticket, until: await untilOf(r.keyId), userName: "Tanaka", role: "editor", version: VERSION,
    }));
    expect(r.invitation).not.toMatch(/fcms_[0-9a-zA-Z]{32}/);
    await expect(resolveCaller(env, `Bearer ${ticket}`)).rejects.toMatchObject({ code: "unauthorized", message: "This is an invitation, not a key" });
    expect(await findActiveKey(env.DB, ticket)).toBeNull();
    expect(await activeKeys(r.user.id)).toEqual([r.keyId]);
    const key = await exchange(r.invitation);
    expect(await resolveCaller(env, `Bearer ${key}`)).toEqual({ role: "editor", user: { id: r.user.id, name: "Tanaka" } });
    expect((await findActiveKey(env.DB, key))!.keyId).toBe(r.keyId);
  });

  it("website adds the Website line; a bad website writes nothing", async () => {
    const r = await inviteUser(mgr(), { user: "x1", website: "https://cafe.example.com", label: "claude.ai" });
    expect(r.invitation.split("\n")).toContain("Website:    https://cafe.example.com   (its pages show the CMS content)");
    expect(r.invitation).toBe(handoverMessage({
      siteName: env.SITE_NAME, url: ORIGIN, invitation: ticketOf(r.invitation), until: await untilOf(r.keyId), userName: "x1", role: "editor", version: VERSION,
      website: "https://cafe.example.com",
    }));
    const before = await snapshot();
    for (const website of ["ftp://x", "cafe.example.com", "", 42]) {
      await expect(inviteUser(mgr(), { user: "x2", website }), String(website)).rejects.toMatchObject({
        code: "bad_request", message: "website must be an absolute http:// or https:// URL",
      });
    }
    expect(await findUser(admin(), "x2")).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it("re-inviting never changes a role", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", role: "editor" });
    await createKey(admin(), "ed");

    const a = await inviteUser(mgr(), { user: "ed" });
    expect(a.user).toMatchObject({ id: ed.id, role: "editor" });
    expect(await activeKeys(ed.id)).toHaveLength(2);
    expect(a.invitation).toContain("as ed (editor)");

    const b = await inviteUser(mgr(), { user: "ED", role: "editor" });
    expect(b.user).toMatchObject({ id: ed.id, role: "editor" });
    expect(await activeKeys(ed.id)).toHaveLength(3);

    const before = await snapshot();
    await expect(inviteUser(mgr(), { user: "ed", role: "manager" })).rejects.toMatchObject({
      code: "conflict", message: 'User "ed" is already an editor',
      hint: "Re-inviting never changes a role: change it with update_user (CLI: femtocms users set-role ed manager).",
    });
    await addUser(admin(), { name: "Cam Sato", role: "contributor" });
    await expect(inviteUser(mgr(), { user: "Cam Sato", role: "editor" })).rejects.toMatchObject({
      code: "conflict", message: 'User "Cam Sato" is already a contributor',
      hint: 'Re-inviting never changes a role: change it with update_user (CLI: femtocms users set-role "Cam Sato" editor).',
    });
    expect(await activeKeys(ed.id)).toHaveLength(3);
    expect((await snapshot()).keys).toEqual(before.keys);
    expect(await findUser(admin(), "ed")).toMatchObject({ role: "editor" });

    const c = await inviteUser(mgr(), { user: ed.id, replace: true });
    expect(await activeKeys(ed.id)).toEqual([c.keyId]);
    await expect(inviteUser(mgr(), { user: "ed", replace: "yes" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "replace" })],
    });
    expect(await activeKeys(ed.id)).toEqual([c.keyId]);
  });

  it("inviting a removed user restores them with a new invitation", async () => {
    const { user: cc } = await addUser(admin(), { name: "cc", role: "contributor" });
    const old = await createKey(admin(), "cc");
    await removeUser(admin(), "cc");

    const r = await inviteUser(mgr(), { user: "cc" });
    expect(r.user).toEqual({ ...cc, role: "editor", removedAt: null });
    expect(await activeKeys(cc.id)).toEqual([r.keyId]);
    expect(r.invitation).toContain("as cc (editor)");
    await expect(resolveCaller(env, `Bearer ${old.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    expect(await resolveCaller(env, `Bearer ${await exchange(r.invitation)}`)).toMatchObject({ role: "editor" });
  });

  it("inviting with collections, an expiry and limits scopes the user and limits the new key", async () => {
    const r = await inviteUser(mgr(), { user: "hana", role: "contributor", collections: ["news", "news", "events"], expiresAt: "2999-01-01", limits: ["5/minute", "100/day"] });
    expect(r.user).toMatchObject({ role: "contributor", collections: ["news", "events"] });
    expect(await env.DB.prepare("SELECT limits, expires_at FROM keys WHERE id = ?").bind(r.keyId).first()).toEqual({
      limits: '[{"count":5,"per":"minute"},{"count":100,"per":"day"}]', expires_at: "2999-01-02T00:00:00.000Z",
    });
    // A ticket lasts seven days, or until the key's expiry when that is sooner: here seven days.
    expect(Date.parse(await untilOf(r.keyId)) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    // The same scope again is fine; another one is not (update_user changes it), and nothing is written.
    const again = await inviteUser(mgr(), { user: "hana", collections: ["events", "news"] }).catch((e: unknown) => e);
    expect(again).toMatchObject({ code: "conflict", hint: expect.stringContaining("update_user") });
    expect((await inviteUser(mgr(), { user: "hana", collections: ["news", "events"] })).user.collections).toEqual(["news", "events"]);
    expect(await activeKeys(r.user.id)).toHaveLength(2);
    // A removed user comes back with the scope given, or the stored one.
    await removeUser(admin(), "hana");
    expect((await inviteUser(mgr(), { user: "hana" })).user.collections).toEqual(["news", "events"]);
  });

  it("an invite with a bad scope, expiry or limits, or a scope on a manager, writes nothing", async () => {
    const before = await snapshot();
    for (const input of [
      { user: "newbie", collections: [] },
      { user: "newbie", collections: ["Bad Name"] },
      { user: "newbie", role: "manager", collections: ["news"] },
      { user: "newbie", expiresAt: "yesterday" },
      { user: "newbie", expiresAt: "2020-01-01" },
      { user: "newbie", limits: ["lots"] },
      { user: "newbie", limits: ["0/day"] },
    ]) {
      await expect(inviteUser(mgr(), input), JSON.stringify(input)).rejects.toMatchObject({ code: "validation_failed" });
      expect(await snapshot(), JSON.stringify(input)).toEqual(before);
    }
  });

  it("a refused invite writes nothing", async () => {
    await addUser(admin(), { name: "oldadm", role: "admin" });
    await removeUser(admin(), "oldadm");
    await seedUser("u_web", "web", "reader");
    await createKey(admin(), "web");
    await createKey(admin(), "owner");
    const before = await snapshot();

    for (const [ctx, input, refusal] of [
      [mgr(), { user: "newbie", role: "admin" }, cannotGive("admin")],
      [mgr(), { user: "newbie", role: "reader" }, cannotGive("reader")],
      [mgr(), { user: "owner" }, ADMIN_TARGET],
      [mgr(), { user: "u_owner", role: "editor" }, ADMIN_TARGET],
      [mgr(), { user: "oldadm" }, ADMIN_TARGET],
      [mgr(), { user: "web" }, READER_TARGET],
      [mgr(), { user: "web", role: "editor", replace: true }, READER_TARGET],
      [admin(), { user: "svc", role: "reader" }, isReader("svc")],
      [admin(), { user: "web" }, isReader("web")],
      [admin(), { user: "form", role: "submitter" }, isSubmitter("form")],
      [mgr(), { user: "newbie", label: "x".repeat(65) }, { code: "validation_failed" }],
      [mgr(), { user: 7 }, { code: "validation_failed" }],
      [userCtx("editor", "u_ed", "ed"), { user: "newbie" }, { code: "forbidden", hint: "Ask a manager or admin to do this." }],
    ] as const) {
      await expect(inviteUser(ctx, input), JSON.stringify(input)).rejects.toMatchObject(refusal);
      expect(await snapshot(), JSON.stringify(input)).toEqual(before);
    }
    expect(await findUser(admin(), "oldadm")).toMatchObject({ role: "admin", removedAt: expect.any(String) });
  });
});
