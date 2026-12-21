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
  hint: "A table of readers only (a person who reads, such as an auditor, or a service such as a website's server) is invited and looked after only by an admin. Ask the site's administrator.",
};
const cannotGive = (role: string) => ({
  code: "forbidden", message: `A manager cannot give the ${role} role`,
  hint: "A manager gives the manager role, or tables with at least one contributor or editor entry and otherwise reader or visitor entries. Ask the site's administrator for anything else.",
});
const isSubmitter = (name: string) => ({
  code: "bad_request", message: `${name} is a submitter, and submitters cannot use MCP, so there is no handover message`,
  hint: `A submitter gets a key, not an invitation: femtocms keys create ${name} makes one for the form's server.`,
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
    expect(r.user).toMatchObject({ name: "Tanaka", roles: { "*": "editor" }, removedAt: null });
    const ticket = ticketOf(r.invitation);
    expect(ticket).toMatch(/^fcmsi_[0-9a-zA-Z]{32}$/);
    expect(r.invitation).toBe(handoverMessage({
      siteName: env.SITE_NAME, url: ORIGIN, invitation: ticket, until: await untilOf(r.keyId), userName: "Tanaka", roles: { "*": "editor" }, version: VERSION,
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
      siteName: env.SITE_NAME, url: ORIGIN, invitation: ticketOf(r.invitation), until: await untilOf(r.keyId), userName: "x1", roles: { "*": "editor" }, version: VERSION,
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

  it("re-inviting never changes roles", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", roles: { "*": "editor" } });
    await createKey(admin(), "ed");

    const a = await inviteUser(mgr(), { user: "ed" });
    expect(a.user).toMatchObject({ id: ed.id, roles: { "*": "editor" } });
    expect(await activeKeys(ed.id)).toHaveLength(2);
    expect(a.invitation).toContain("as ed (editor)");

    const b = await inviteUser(mgr(), { user: "ED", roles: { "*": "editor" } });
    expect(b.user).toMatchObject({ id: ed.id, roles: { "*": "editor" } });
    expect(await activeKeys(ed.id)).toHaveLength(3);

    const c = await inviteUser(mgr(), { user: ed.id, replace: true });
    expect(await activeKeys(ed.id)).toEqual([c.keyId]);
    await expect(inviteUser(mgr(), { user: "ed", replace: "yes" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "replace" })],
    });
    expect(await activeKeys(ed.id)).toEqual([c.keyId]);
  });

  it("re-inviting with other roles is a conflict", async () => {
    await addUser(admin(), { name: "ed", roles: { "*": "editor" } });
    await addUser(admin(), { name: "Cam Sato", roles: { news: "contributor" } });
    const before = await snapshot();
    await expect(inviteUser(mgr(), { user: "ed", roles: { "*": "manager" } })).rejects.toMatchObject({
      code: "conflict", message: 'User "ed" already has other roles',
      hint: "Re-inviting never changes roles: change them with update_user (CLI: femtocms users update ed --roles <table>).",
    });
    await expect(inviteUser(mgr(), { user: "Cam Sato", roles: { news: "contributor", column: "contributor" } })).rejects.toMatchObject({
      code: "conflict", message: 'User "Cam Sato" already has other roles',
      hint: 'Re-inviting never changes roles: change them with update_user (CLI: femtocms users update "Cam Sato" --roles <table>).',
    });
    expect(await snapshot()).toEqual(before);
    // The same table in another key order is the same roles.
    await addUser(admin(), { name: "mixed", roles: { "*": "reader", news: "editor" } });
    expect((await inviteUser(mgr(), { user: "mixed", roles: { news: "editor", "*": "reader" } })).user.roles).toEqual({ "*": "reader", news: "editor" });
  });

  it("invite_user restores a removed user with their stored table when roles is left out", async () => {
    const { user: cc } = await addUser(admin(), { name: "cc", roles: { news: "contributor", column: "editor" } });
    const old = await createKey(admin(), "cc");
    await removeUser(admin(), "cc");

    const r = await inviteUser(mgr(), { user: "cc" });
    expect(r.user).toEqual({ ...cc, removedAt: null });
    expect(await activeKeys(cc.id)).toEqual([r.keyId]);
    expect(r.invitation).toContain("as cc (editor in column; contributor in news)");
    await expect(resolveCaller(env, `Bearer ${old.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    expect(await resolveCaller(env, `Bearer ${await exchange(r.invitation)}`)).toMatchObject({ role: "editor" });

    // roles given replaces the stored table.
    await removeUser(admin(), "cc");
    expect((await inviteUser(mgr(), { user: "cc", roles: { news: "editor" } })).user.roles).toEqual({ news: "editor" });
    // A stored table the caller may not give is refused like a given one, and nothing is written.
    await addUser(admin(), { name: "svc", roles: { "*": "reader", news: "editor" } });
    await removeUser(admin(), "svc");
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"admin"}' WHERE name = 'svc'`).run();
    const before = await snapshot();
    await expect(inviteUser(mgr(), { user: "svc" })).rejects.toMatchObject(ADMIN_TARGET);
    expect(await snapshot()).toEqual(before);
  });

  it("the note names the table and keeps the line of the strongest role", async () => {
    const r = await inviteUser(mgr(), { user: "hanako", roles: { news: "editor" } });
    expect(r.invitation.split("\n")[0]).toBe(`You are invited to the femtocms CMS "${env.SITE_NAME}", as hanako (editor in news).`);
    expect(r.invitation).toContain("Editors write, publish and unpublish entries.");
  });

  it("inviting with roles, an expiry and limits sets the table and limits the new key", async () => {
    const r = await inviteUser(mgr(), { user: "hana", roles: { news: "contributor", events: "contributor" }, expiresAt: "2999-01-01", limits: ["5/minute", "100/day"] });
    expect(r.user).toMatchObject({ roles: { events: "contributor", news: "contributor" } });
    expect(await env.DB.prepare("SELECT limits, expires_at FROM keys WHERE id = ?").bind(r.keyId).first()).toEqual({
      limits: '[{"count":5,"per":"minute"},{"count":100,"per":"day"}]', expires_at: "2999-01-02T00:00:00.000Z",
    });
    // A ticket lasts seven days, or until the key's expiry when that is sooner: here seven days.
    expect(Date.parse(await untilOf(r.keyId)) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(await activeKeys(r.user.id)).toHaveLength(1);
  });

  it("an invite with bad roles, expiry or limits writes nothing", async () => {
    const before = await snapshot();
    for (const input of [
      { user: "newbie", roles: {} },
      { user: "newbie", roles: { "Bad Name": "editor" } },
      { user: "newbie", roles: { "*": "manager", news: "editor" } },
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
    await addUser(admin(), { name: "oldadm", roles: { "*": "admin" } });
    await removeUser(admin(), "oldadm");
    await seedUser("u_web", "web", "reader");
    await createKey(admin(), "web");
    await createKey(admin(), "owner");
    const before = await snapshot();

    for (const [ctx, input, refusal] of [
      [mgr(), { user: "newbie", roles: { "*": "admin" } }, cannotGive("admin")],
      [mgr(), { user: "newbie", roles: { "*": "reader" } }, cannotGive("reader")],
      [mgr(), { user: "owner" }, ADMIN_TARGET],
      [mgr(), { user: "u_owner", roles: { "*": "editor" } }, ADMIN_TARGET],
      [mgr(), { user: "oldadm" }, ADMIN_TARGET],
      [mgr(), { user: "web" }, READER_TARGET],
      [mgr(), { user: "web", roles: { "*": "editor" }, replace: true }, READER_TARGET],
      [admin(), { user: "svc", roles: { news: "reader", "*": "visitor" } }, { code: "validation_failed" }],
      [admin(), { user: "form", roles: { inquiries: "submitter" } }, isSubmitter("form")],
      [mgr(), { user: "newbie", label: "x".repeat(65) }, { code: "validation_failed" }],
      [mgr(), { user: 7 }, { code: "validation_failed" }],
      [userCtx("editor", "u_ed", "ed"), { user: "newbie" }, { code: "forbidden", hint: "Ask a manager or admin to do this, or to give you the invite permission." }],
    ] as const) {
      await expect(inviteUser(ctx, input), JSON.stringify(input)).rejects.toMatchObject(refusal);
      expect(await snapshot(), JSON.stringify(input)).toEqual(before);
    }
    expect(await findUser(admin(), "oldadm")).toMatchObject({ roles: { "*": "admin" }, removedAt: expect.any(String) });
  });
});

describe("reader invitations (0.37.0)", () => {
  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("an admin invites a table of readers only: the note has no MCP line and the reader line, and the ticket is exchanged", async () => {
    const r = await inviteUser(admin(), { user: "audit", roles: { "*": "reader" } });
    expect(r.user).toMatchObject({ name: "audit", roles: { "*": "reader" } });
    const lines = r.invitation.split("\n");
    expect(lines.some((l) => l.includes("MCP connector") || l.includes("/mcp"))).toBe(false);
    expect(lines).toContain("Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.");
    expect(lines.some((l) => l.startsWith("  - a terminal: npx femtocms login"))).toBe(true);
    expect(lines.some((l) => l.startsWith("  - an app or a script: POST"))).toBe(true);
    expect(r.invitation).toBe(handoverMessage({
      siteName: env.SITE_NAME, url: ORIGIN, invitation: ticketOf(r.invitation), until: await untilOf(r.keyId), userName: "audit", roles: { "*": "reader" }, version: VERSION,
    }));
    const key = await exchange(r.invitation);
    expect(await resolveCaller(env, `Bearer ${key}`)).toMatchObject({ role: "reader", user: { id: r.user.id, name: "audit" } });
  });

  it("createKey with invitation makes a ticket for an existing reader user, and re-inviting keeps the table", async () => {
    await seedUser("u_web", "web", "reader");
    const made = await createKey(admin(), "web", { invitation: true });
    expect(made.invitation).toMatch(/^fcmsi_/);
    const again = await inviteUser(admin(), { user: "web" });
    expect(again.user.roles).toEqual({ "*": "reader" });
    expect(again.invitation).not.toContain("MCP connector");
  });

  it("a manager and a delegate are still refused by reach", async () => {
    await seedUser("u_web", "web", "reader");
    await createKey(admin(), "web");
    await expect(inviteUser(mgr(), { user: "newbie", roles: { "*": "reader" } })).rejects.toMatchObject(cannotGive("reader"));
    await expect(inviteUser(mgr(), { user: "web" })).rejects.toMatchObject(READER_TARGET);
    const delegate = userCtx("editor", "u_del", "del", null, { canInvite: true });
    await seedUser("u_del", "del", "editor", { canInvite: true });
    await expect(inviteUser(delegate, { user: "newbie", roles: { "*": "reader" } })).rejects.toMatchObject({
      code: "forbidden", message: "You can give only reader, contributor and editor, with at least one contributor or editor",
    });
    await expect(inviteUser(delegate, { user: "web" })).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("You manage only the users") });
  });

  it("a submitter is refused with the new hint, naming the user as the CLI would write it", async () => {
    await seedUser("u_form", "form", "submitter", { collections: ["inquiries"] });
    await seedUser("u_site", "Site form", { inquiries: "submitter" });
    await expect(inviteUser(admin(), { user: "form" })).rejects.toMatchObject(isSubmitter("form"));
    await expect(inviteUser(admin(), { user: "Site form" })).rejects.toMatchObject({
      code: "bad_request", hint: `A submitter gets a key, not an invitation: femtocms keys create "Site form" makes one for the form's server.`,
    });
  });
});
