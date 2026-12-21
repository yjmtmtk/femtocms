import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { listActivity } from "../src/core/activity";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { inviteUser, redeemInvitation } from "../src/core/invitations";
import { hashKey } from "../src/core/key-format";
import { createKey, issueChildKey, revokeKey } from "../src/core/keys";
import { uploadMedia } from "../src/core/media";
import type { RoleTable } from "../src/core/roles";
import { exportData, importData } from "../src/core/transfer";
import { resetSite } from "../src/core/trash";
import { emptyTrash } from "../src/core/trash";
import { addUser, removeUser, updateUser } from "../src/core/users";
import { clearWebhook, setWebhook } from "../src/core/webhook";
import { holdWrite } from "./fixtures/held-db";
import { fixtures } from "./fixtures/images";
import { ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

// People, keys, the webhook, import and reset are logged in their own batch.

const KEY = testKey("k_owner", "cli");
const admin = (): Ctx => ({ ...createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" }), key: KEY });
const mia = (): Ctx => ({ ...userCtx("manager", "u_mia", "mia"), key: testKey("k_mia", "claude.ai") });

interface Row {
  id: number; at: string; user_id: string | null; user_name: string | null; key_id: string | null; connection: string | null;
  action: string; target_type: string; target_id: string | null; collection: string | null; label: string | null; detail: string | null;
}
const activity = async () => (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all<Row>()).results;
const clear = () => env.DB.exec("DELETE FROM activity");
const detailOf = (r: Row | undefined) => (r?.detail ? JSON.parse(r.detail) : null);
const ADMIN_TARGET = { code: "forbidden", message: "A manager cannot change an admin" };

beforeEach(async () => {
  await seedUser("u_owner", "owner", "admin");
  await seedUser("u_mia", "mia", "manager");
});

describe("users", () => {
  it("users add, restore, update and remove", async () => {
    const { user: ed } = await addUser(mia(), { name: "ed", roles: { "*": "editor" } });
    await updateUser(mia(), "ed", { name: "ed2" });
    await updateUser(mia(), "ed2", { roles: { "*": "manager" } });
    await createKey(admin(), ed.id);
    await createKey(admin(), ed.id);
    await clear();
    await removeUser(mia(), ed.id);
    let rows = await activity();
    expect(rows).toEqual([
      expect.objectContaining({ action: "user.remove", target_type: "user", target_id: ed.id, label: "ed2", user_id: "u_mia", key_id: "k_mia", connection: "claude.ai" }),
    ]);
    expect(detailOf(rows[0])).toEqual({ keys: 2 });
    await clear();
    await addUser(mia(), { name: "ED2", roles: { "*": "contributor" } });
    rows = await activity();
    expect(rows).toEqual([expect.objectContaining({ action: "user.add", target_type: "user", target_id: ed.id, label: "ed2" })]);
    expect(detailOf(rows[0])).toEqual({ roles: { "*": "contributor" }, restored: true });
  });

  it("add, rename and role change rows", async () => {
    const { user: ed } = await addUser(mia(), { name: "ed", roles: { "*": "editor" } });
    await updateUser(mia(), "ed", { name: "ed2" });
    await updateUser(mia(), "ed2", { roles: { "*": "manager" } });
    await updateUser(admin(), "ed2", { name: "ed3", roles: { "*": "editor" } });
    const rows = await activity();
    expect(rows.map((r) => [r.action, r.target_type, r.target_id, r.label, detailOf(r)])).toEqual([
      ["user.add", "user", ed.id, "ed", { roles: { "*": "editor" } }],
      ["user.update", "user", ed.id, "ed2", { name: { from: "ed", to: "ed2" } }],
      ["user.update", "user", ed.id, "ed2", { roles: { from: { "*": "editor" }, to: { "*": "manager" } } }],
      ["user.update", "user", ed.id, "ed3", { name: { from: "ed2", to: "ed3" }, roles: { from: { "*": "manager" }, to: { "*": "editor" } } }],
    ]);
    expect(rows[0]).toMatchObject({ user_id: "u_mia", user_name: "mia", key_id: "k_mia", connection: "claude.ai", collection: null });
  });

  it("inviting a new name logs user.add then key.create (an invitation says so)", async () => {
    const { user, keyId } = await inviteUser(mia(), { user: "hana", label: "claude" });
    const rows = await activity();
    expect(rows.map((r) => [r.action, r.target_id, r.label, detailOf(r)])).toEqual([
      ["user.add", user.id, "hana", { roles: { "*": "editor" } }],
      ["key.create", keyId, "claude", { user: "hana", invitation: true }],
    ]);
  });
});

describe("keys", () => {
  beforeEach(() => seedUser("u_ed", "ed", "editor"));

  it("keys create, replace and revoke", async () => {
    const laptop = await createKey(admin(), "ed", { label: "laptop" });
    let rows = await activity();
    expect(rows).toEqual([
      expect.objectContaining({
        action: "key.create", target_type: "key", target_id: laptop.info.id, label: "laptop",
        user_id: "u_owner", user_name: "owner", key_id: "k_owner", connection: "cli",
      }),
    ]);
    expect(detailOf(rows[0])).toEqual({ user: "ed" });

    await createKey(admin(), "ed");
    await clear();
    const fresh = await createKey(mia(), "ed", { replace: true });
    rows = await activity();
    expect(rows).toEqual([expect.objectContaining({ action: "key.create", target_id: fresh.info.id, label: fresh.info.prefix, user_id: "u_mia" })]);
    expect(detailOf(rows[0])).toEqual({ user: "ed", revoked: 2 });

    await issueChildKey(admin(), { parentKeyId: fresh.info.id, clientId: "c", label: "app" });
    await clear();
    await revokeKey(mia(), fresh.info.id);
    rows = await activity();
    expect(rows).toEqual([expect.objectContaining({ action: "key.revoke", target_type: "key", target_id: fresh.info.id, label: fresh.info.prefix })]);
    expect(detailOf(rows[0])).toEqual({ user: "ed", children: 1 });

    await clear();
    await revokeKey(mia(), fresh.info.id); // idempotent
    expect(await activity()).toEqual([]);
  });

  it("key rows never hold the key or its hash", async () => {
    const { key, info } = await createKey(admin(), "ed");
    const { key: child } = (await issueChildKey(admin(), { parentKeyId: info.id, clientId: "c", label: "app" }))!;
    await revokeKey(admin(), info.id);
    const rows = await activity();
    expect(rows.map((r) => r.action)).toEqual(["key.create", "key.connect", "key.revoke"]);
    const secrets = [key, await hashKey(key), child, await hashKey(child)];
    for (const row of rows) {
      for (const value of Object.values(row)) {
        for (const secret of secrets) expect(String(value)).not.toContain(secret);
      }
    }
  });

  it("key.connect stores the cleaned client name, as the key's label", async () => {
    const { info } = await createKey(admin(), "ed");
    await clear();
    const child = (await issueChildKey(admin(), { parentKeyId: info.id, clientId: "c", label: "Evil\u001b[31mApp" }))!;
    const [row] = await activity();
    expect(child.info.label).toBe("Evil [31mApp");
    expect(row).toMatchObject({ action: "key.connect", target_id: child.info.id, label: "Evil [31mApp" });
    expect(detailOf(row)).toEqual({ user: "ed", client: "Evil [31mApp", replaced: 0 });
  });

  it("a promotion before a manager's revoke logs nothing", async () => {
    const k = await createKey(admin(), "ed");
    await clear();
    const h = holdWrite(mia(), /^\s*UPDATE keys\b/i);
    const call = revokeKey(h.ctx, k.info.id);
    await h.reached;
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"admin"}' WHERE id = 'u_ed'`).run();
    h.release();
    await expect(call).rejects.toMatchObject(ADMIN_TARGET);
    expect(await activity()).toEqual([]);
  });

  it("a promotion before a manager's user update logs nothing", async () => {
    const h = holdWrite(mia(), /^\s*UPDATE users\b/i);
    const call = updateUser(h.ctx, "ed", { name: "x" });
    await h.reached;
    await env.DB.prepare(`UPDATE users SET roles = '{"*":"admin"}' WHERE id = 'u_ed'`).run();
    h.release();
    await expect(call).rejects.toMatchObject(ADMIN_TARGET);
    expect(await activity()).toEqual([]);
  });
});

describe("no-op calls", () => {
  it("no-op people and webhook calls log nothing", async () => {
    await seedUser("u_ed", "ed", "editor");
    await updateUser(mia(), "ed", { name: "ed", roles: { "*": "editor" } });
    await updateUser(mia(), "ed", { roles: { "*": "editor" } });
    await removeUser(mia(), "ed");
    await clear();
    await removeUser(mia(), "ed");
    await clearWebhook(admin());
    expect(await activity()).toEqual([]);
  });
});

describe("site", () => {
  it("webhook rows hold only the origin", async () => {
    await setWebhook(admin(), "https://api.netlify.com/build_hooks/SECRET123");
    await clearWebhook(admin());
    const rows = await activity();
    expect(rows).toEqual([
      expect.objectContaining({
        action: "webhook.set", target_type: "site", target_id: null, label: "https://api.netlify.com", detail: null,
        user_id: "u_owner", key_id: "k_owner", connection: "cli",
      }),
      expect.objectContaining({ action: "webhook.clear", target_type: "site", target_id: null, detail: null }),
    ]);
    for (const row of rows) for (const value of Object.values(row)) expect(String(value)).not.toContain("SECRET123");
  });

  it("import and reset", async () => {
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    await createCollection(admin(), { name: "pages", fields: [{ name: "title", type: "text" }] });
    await createEntry(admin(), "news", { data: { title: "Hello" } });
    await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png", mimeType: "image/png" });
    const dump = await exportData(admin());
    await clear();

    await resetSite(admin());
    let rows = await activity();
    expect(rows).toEqual([expect.objectContaining({ action: "site.reset", target_type: "site", target_id: null, label: null, user_id: "u_owner" })]);
    expect(detailOf(rows[0])).toEqual({ collections: 2, media: 1 });
    await clear();
    await resetSite(admin());
    expect(await activity()).toEqual([]);

    await emptyTrash(admin());
    await clear();
    // Collections and entries only: the dump's media would need their files in R2.
    await importData(admin(), { data: { ...dump, media: [] } });
    rows = await activity();
    expect(rows).toEqual([expect.objectContaining({ action: "site.import", target_type: "site", target_id: null, label: null, user_id: "u_owner" })]);
    expect(detailOf(rows[0])).toEqual({ collections: 2, entries: 1, media: 0, users: dump.users.length, keys: dump.keys.length });
  });
});

describe("a delegate's log", () => {
  const delegate = (roles: RoleTable, id: string, name: string, canInvite = true): Ctx =>
    ({ ...userCtx(roles, id, name, null, { canInvite }), key: testKey(`k_${name}`, "cli") });
  const dee = (canInvite = true) => delegate({ news: "editor" }, "u_dee", "dee", canInvite);
  const visitor = () => ({ ...createCtx(env, ORIGIN, "public"), from: { ip: "198.51.100.7", host: "cms.test" } });
  const pairs = (items: { action: string; targetId: string | null }[]) => items.map((i) => [i.action, i.targetId]);

  beforeEach(async () => {
    await seedUser("u_dee", "dee", { news: "editor" }, { canInvite: true });
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    await clear();
  });

  it("a delegate sees their invitees' user and key rows, a key.reuse row included, without keyId or connection", async () => {
    const { user: hana } = await addUser(dee(), { name: "hana", roles: { news: "editor" } });
    const { invitation, info } = await createKey(dee(), "hana", { invitation: true });
    await redeemInvitation(visitor(), invitation);
    await expect(redeemInvitation(visitor(), invitation)).rejects.toMatchObject({ code: "conflict" });
    const keys = (await listActivity(dee(), { action: "key." })).items;
    expect(keys.map((i) => [i.action, i.targetId, i.keyId, i.connection])).toEqual([
      ["key.reuse", info.id, null, null], ["key.redeem", info.id, null, null], ["key.create", info.id, null, null],
    ]);
    expect(pairs((await listActivity(dee(), { action: "user." })).items)).toEqual([["user.add", hana.id]]);
    // The rows themselves hold the connection; only the delegate's view leaves it out.
    expect((await activity()).find((r) => r.action === "key.create")).toMatchObject({ key_id: "k_dee", connection: "cli" });
  });

  it("a delegate sees no rows of users they did not invite, and none once canInvite is taken", async () => {
    const { user: hana } = await addUser(dee(), { name: "hana", roles: { news: "editor" } });
    const { user: ed } = await addUser(mia(), { name: "ed", roles: { news: "editor" } });
    await createKey(admin(), ed.id);
    const deeKey = (await createKey(admin(), "dee")).info;
    await updateUser(mia(), "dee", { roles: { news: "editor", column: "reader" } });
    // Besides hana's rows, only the rows about dee herself (her key, her table).
    const own = [["user.update", "u_dee"], ["key.create", deeKey.id]];
    const seen = await listActivity(delegate({ news: "editor", column: "reader" }, "u_dee", "dee"), {});
    expect(pairs(seen.items)).toEqual([...own, ["user.add", hana.id]]);
    expect(pairs((await listActivity(delegate({ news: "editor", column: "reader" }, "u_dee", "dee", false), {})).items)).toEqual(own);
    // Once an admin makes hana independent, her rows leave the view, past ones too.
    await updateUser(admin(), "hana", { invitedBy: null });
    expect(pairs((await listActivity(delegate({ news: "editor", column: "reader" }, "u_dee", "dee"), {})).items)).toEqual(own);
    // A manager's view (its reach binds nothing) still reads them.
    expect((await listActivity(mia(), { target: hana.id })).items.map((i) => i.action)).toEqual(["user.update", "user.add"]);
  });

  it("a delegate without '*' (union) and with '*' (walk) both get the invitee rows", async () => {
    await seedUser("u_wide", "wide", { "*": "contributor" }, { canInvite: true });
    const wide = () => delegate({ "*": "contributor" }, "u_wide", "wide");
    const { user: hana } = await addUser(dee(), { name: "hana", roles: { news: "editor" } });
    const { info } = await createKey(dee(), "hana", { invitation: true });
    const { user: kim } = await addUser(wide(), { name: "kim", roles: { news: "contributor" } });
    const entry = await createEntry(admin(), "news", { data: { title: "a" }, status: "published" }); // a contributor reads it too
    expect(pairs((await listActivity(dee(), {})).items)).toEqual([["entry.create", entry.id], ["key.create", info.id], ["user.add", hana.id]]);
    expect(pairs((await listActivity(wide(), {})).items)).toEqual([["entry.create", entry.id], ["user.add", kim.id]]);
    // A target filter and a page: the same rows.
    expect(pairs((await listActivity(dee(), { target: hana.id })).items)).toEqual([["user.add", hana.id]]);
    expect(pairs((await listActivity(wide(), { target: kim.id })).items)).toEqual([["user.add", kim.id]]);
    const page = await listActivity(dee(), { limit: 2 });
    expect(page).toMatchObject({ hasMore: true, nextOffset: 2 });
    expect(pairs((await listActivity(dee(), { limit: 2, offset: 2 })).items)).toEqual([["user.add", hana.id]]);
    // A collection filter finds no person or key rows.
    expect(pairs((await listActivity(dee(), { collection: "news" })).items)).toEqual([["entry.create", entry.id]]);
    expect(pairs((await listActivity(wide(), { collection: "news" })).items)).toEqual([["entry.create", entry.id]]);
  });
});
