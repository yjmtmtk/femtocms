import { env } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listActivity } from "../src/core/activity";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { assertKeyPlace } from "../src/core/key-auth";
import { createKey, issueChildKey, listKeys } from "../src/core/keys";
import { uploadMedia } from "../src/core/media";
import { authMiddleware, ctxOf, type AuthEnv } from "../src/http/auth";
import { app } from "../src/index";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";
import { pinClock } from "./fixtures/clock";
import { PDF } from "./fixtures/private";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

// The place check on every use of a key (key_where): /api, /mcp, /media and the OAuth authorize page, and the refusal record.
// Rules are written straight into D1 here; making and changing them over the HTTP API is tested with the key routes.

const NOW = "2026-12-20T00:00:00.000Z";
const owner = () => userCtx("admin", "u_owner", "owner");
const IN = "203.0.113.7";
const OUT = "198.51.100.1";
const MESSAGE = "This API key cannot be used from here";
const hint = (ip: string, host: string, kinds: string) =>
  `Seen from IP ${ip} on host ${host}. This key may be used only from some ${kinds}: use it from there, or ask a manager or admin.`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

interface Call {
  key?: string | null; ip?: string | null; host?: string; method?: string; body?: unknown; message?: string;
  headers?: Record<string, string>; noExec?: boolean; form?: URLSearchParams;
}

/** One request through the whole Worker, with an execution context whose waitUntil promises are awaited before it returns. */
async function call(path: string, o: Call = {}): Promise<{ res: Response; waits: number }> {
  const pending: Promise<unknown>[] = [];
  const exec = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const headers: Record<string, string> = { ...o.headers };
  if (o.key !== null) headers.Authorization = `Bearer ${o.key ?? K}`;
  if (o.ip !== null) headers["CF-Connecting-IP"] = o.ip ?? IN;
  if (o.message !== undefined) headers["Femtocms-Message"] = o.message;
  let body: string | undefined;
  if (o.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = o.form.toString();
  } else if (o.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(o.body);
  }
  const req = new Request(`https://${o.host ?? "cms.test"}${path}`, { method: o.method ?? "GET", headers, body, redirect: "manual" });
  const res = o.noExec ? await app.fetch(req, env) : await app.fetch(req, env, exec);
  await Promise.all(pending);
  return { res, waits: pending.length };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const errorOf = async (res: Response): Promise<any> => ({ status: res.status, ...((await res.json()) as Out).error });
const setWhere = (keyId: string, rule: unknown) =>
  env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind(rule === null ? null : JSON.stringify(rule), keyId).run();
const keyRow = (id: string) =>
  env.DB.prepare("SELECT last_used_at, refused_at, where_rule FROM keys WHERE id = ?").bind(id).first<{ last_used_at: string | null; refused_at: string | null; where_rule: string | null }>();
const refuseRows = async () =>
  (await env.DB.prepare("SELECT * FROM activity WHERE action = 'key.refuse' ORDER BY id").all<Record<string, unknown>>()).results;
const ownerKeyId = async () => (await env.DB.prepare("SELECT id FROM keys WHERE user_id = 'u_owner'").first<{ id: string }>())!.id;

let ed: { key: string; id: string; prefix: string };

beforeEach(async () => {
  await withOwner(NOW);
  await seedUser("u_ed", "ed", "editor");
  await seedUser("u_mgr", "mgr", "manager");
  const made = await createKey(owner(), "ed", { label: "site-server" });
  ed = { key: made.key, id: made.info.id, prefix: made.info.prefix };
  await createCollection(owner(), { name: "news", public: true, fields: [{ name: "title", type: "text" }] });
  await env.DB.prepare("DELETE FROM activity").run();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the place check on /api", () => {
  it("an ip rule allows an address inside a range and refuses one outside it with 403 key_where", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect((await call("/api/me", { key: ed.key, ip: IN })).res.status).toBe(200);
    const refused = await call("/api/me", { key: ed.key, ip: OUT });
    expect(await errorOf(refused.res)).toEqual({ status: 403, code: "key_where", message: MESSAGE, hint: hint(OUT, "cms.test", "IP ranges") });
  });

  it("a host rule matches the request URL's host; both kinds must match when both are given", async () => {
    await setWhere(ed.id, { host: ["admin.example.com"] });
    expect((await call("/api/me", { key: ed.key, host: "admin.example.com" })).res.status).toBe(200);
    expect(await errorOf((await call("/api/me", { key: ed.key, host: "cms.test" })).res))
      .toMatchObject({ status: 403, code: "key_where", hint: hint(IN, "cms.test", "host names") });

    await setWhere(ed.id, { ip: ["203.0.113.0/24"], host: ["admin.example.com"] });
    expect((await call("/api/me", { key: ed.key, ip: IN, host: "admin.example.com" })).res.status).toBe(200);
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: OUT, host: "admin.example.com" })).res))
      .toMatchObject({ code: "key_where", hint: hint(OUT, "admin.example.com", "IP ranges and host names") });
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: IN, host: "cms.test" })).res))
      .toMatchObject({ code: "key_where", hint: hint(IN, "cms.test", "IP ranges and host names") });
  });

  it("the hint shows the caller's own IP and host and the kinds, never an allowed value", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24", "2001:db8::/32"], host: ["admin.example.com", "ops.example.com"] });
    const e = await errorOf((await call("/api/me", { key: ed.key, ip: OUT })).res);
    expect(e.code).toBe("key_where");
    for (const allowed of ["203.0.113", "2001:db8", "admin.example.com", "ops.example.com"]) {
      expect(e.hint).not.toContain(allowed);
      expect(e.message).not.toContain(allowed);
    }
  });

  it("without a usable CF-Connecting-IP an ip rule refuses (fail closed) and a host-only rule allows", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: null })).res))
      .toMatchObject({ code: "key_where", hint: hint("(unknown)", "cms.test", "IP ranges") });
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: "not an address" })).res))
      .toMatchObject({ code: "key_where", hint: hint("(unknown)", "cms.test", "IP ranges") });
    await setWhere(ed.id, { host: ["cms.test"] });
    expect((await call("/api/me", { key: ed.key, ip: null })).res.status).toBe(200);
  });

  it("CF-Connecting-IPv6 is never read", async () => {
    await setWhere(ed.id, { ip: ["2001:db8::/32"] });
    const res = (await call("/api/me", { key: ed.key, ip: OUT, headers: { "CF-Connecting-IPv6": "2001:db8::1" } })).res;
    expect(await errorOf(res)).toMatchObject({ code: "key_where", hint: hint(OUT, "cms.test", "IP ranges") });
    expect((await call("/api/me", { key: ed.key, ip: "2001:db8::1" })).res.status).toBe(200);
  });

  it("an unknown key is 401 and an expired key key_expired before the place is checked", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect(await errorOf((await call("/api/me", { key: "fcms_" + "z".repeat(32), ip: OUT })).res)).toMatchObject({ status: 401, code: "unauthorized" });
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE id = ?").bind("2020-01-01T00:00:00.000Z", ed.id).run();
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: OUT })).res)).toMatchObject({ status: 401, code: "key_expired" });
    await env.DB.prepare("UPDATE keys SET expires_at = NULL, revoked_at = ? WHERE id = ?").bind(NOW, ed.id).run();
    expect(await errorOf((await call("/api/me", { key: ed.key, ip: OUT })).res)).toMatchObject({ status: 401, code: "unauthorized" });
    expect(await refuseRows()).toEqual([]);
  });

  it("a refusal touches nothing and uses no write limit: a 1/minute key still writes after refusals", async () => {
    pinClock(); // the two writes at the end in one UTC minute
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE id = ?").bind('[{"count":1,"per":"minute"}]', ed.id).run();
    for (let i = 0; i < 3; i++) {
      const r = await call("/api/news", { key: ed.key, ip: OUT, method: "POST", body: { data: { title: "x" } } });
      expect(r.res.status).toBe(403);
    }
    expect((await keyRow(ed.id))!.last_used_at).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entries").first<{ n: number }>())!.n).toBe(0);
    expect((await call("/api/news", { key: ed.key, ip: IN, method: "POST", body: { data: { title: "a" } } })).res.status).toBe(201);
    expect((await call("/api/news", { key: ed.key, ip: IN, method: "POST", body: { data: { title: "b" } } })).res.status).toBe(429);
  });

  it("a refused request with a bad Femtocms-Message still answers key_where", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    const r = await call("/api/news", { key: ed.key, ip: OUT, method: "POST", body: { data: { title: "x" } }, message: "%ZZ" });
    expect(await errorOf(r.res)).toMatchObject({ status: 403, code: "key_where" });
    const allowed = await call("/api/news", { key: ed.key, ip: IN, method: "POST", body: { data: { title: "x" } }, message: "%ZZ" });
    expect(await errorOf(allowed.res)).toMatchObject({ status: 400, code: "bad_request" });
  });

  it("a key without a rule works from anywhere, and a public request is never checked", async () => {
    for (const ip of [IN, OUT, null]) expect((await call("/api/me", { key: ed.key, ip })).res.status).toBe(200);
    expect((await call("/api/news", { key: null, ip: OUT })).res.status).toBe(200);
  });

  it("an owner key may have a rule", async () => {
    await setWhere(await ownerKeyId(), { host: ["admin.example.com"] });
    expect((await call("/api/me", { host: "admin.example.com" })).res.status).toBe(200);
    expect(await errorOf((await call("/api/me")).res)).toMatchObject({ status: 403, code: "key_where" });
  });
});

describe("ctx.from", () => {
  it("is where the request comes from, for a key caller and a public caller alike", async () => {
    const probe = new Hono<AuthEnv>().use(authMiddleware).get("/", async (c) => c.json((await ctxOf(c)).from ?? "none"));
    const fromOf = async (headers: Record<string, string>, url = "https://admin.example.com:8443/") => (await probe.request(url, { headers }, env)).json();
    expect(await fromOf({ Authorization: `Bearer ${ed.key}`, "CF-Connecting-IP": "::ffff:203.0.113.7" })).toEqual({ ip: IN, host: "admin.example.com" });
    expect(await fromOf({ "CF-Connecting-IP": OUT })).toEqual({ ip: OUT, host: "admin.example.com" });
    expect(await fromOf({})).toEqual({ ip: null, host: "admin.example.com" });
  });
});

describe("a connection key follows its parent's rule", () => {
  it("is refused by the parent's rule (the record names the child) and freed when the parent's rule is removed", async () => {
    const child = (await issueChildKey(owner(), { parentKeyId: ed.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    await env.DB.prepare("DELETE FROM activity").run();
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect((await keyRow(child.info.id))!.where_rule).toBeNull();
    expect((await call("/api/me", { key: child.key, ip: IN })).res.status).toBe(200);
    expect(await errorOf((await call("/api/me", { key: child.key, ip: OUT })).res)).toMatchObject({ status: 403, code: "key_where" });
    expect((await keyRow(child.info.id))!.refused_at).not.toBeNull();
    expect((await keyRow(ed.id))!.refused_at).toBeNull();
    expect(await refuseRows()).toEqual([
      expect.objectContaining({ key_id: child.info.id, connection: "Claude", target_type: "key", target_id: child.info.id, label: "Claude", user_id: "u_ed" }),
    ]);
    await setWhere(ed.id, null);
    expect((await call("/api/me", { key: child.key, ip: OUT })).res.status).toBe(200);
  });
});

describe("the place check on /mcp", () => {
  const mcp = (key: string, ip: string) =>
    call("/mcp", {
      key, ip, method: "POST", headers: { Accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
  it("allows from inside the rule and answers 403 key_where from outside it", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect((await mcp(ed.key, IN)).res.status).toBe(200);
    const refused = (await mcp(ed.key, OUT)).res;
    expect(refused.headers.get("WWW-Authenticate")).toBeNull();
    expect(await errorOf(refused)).toEqual({ status: 403, code: "key_where", message: MESSAGE, hint: hint(OUT, "cms.test", "IP ranges") });
    expect(await refuseRows()).toHaveLength(1);
  });
});

describe("the place check on /media", () => {
  it("a private file opens from inside the rule; from outside it is the 404 of a missing file, and the refusal is recorded", async () => {
    await createCollection(createCtx(env, ORIGIN, "admin"), { name: "files", public: false, fields: [{ name: "file", type: "file" }] });
    const m = await uploadMedia(createCtx(env, ORIGIN, "admin"), { bytes: PDF, filename: "cv.pdf" }, { private: "files" });
    const ownerId = await ownerKeyId();
    await setWhere(ownerId, { ip: ["203.0.113.0/24"] });
    expect((await call(`/media/${m.id}/cv.pdf`, { ip: IN })).res.status).toBe(200);
    const missing = (await call("/media/m_000000000000/x.pdf", { key: null, ip: OUT })).res;
    const refused = (await call(`/media/${m.id}/cv.pdf`, { ip: OUT })).res;
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe(await missing.text());
    expect((await keyRow(ownerId))!.refused_at).not.toBeNull();
    expect(await refuseRows()).toEqual([expect.objectContaining({ key_id: ownerId, target_id: ownerId, user_id: "u_owner" })]);
  });
});

describe("the place check on the OAuth authorize page", () => {
  const CIMD = "https://app.example/client.json";
  const CB = "https://app.example/cb";
  const form = (key: string) =>
    new URLSearchParams({
      response_type: "code", client_id: CIMD, redirect_uri: CB, code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256", state: "st", key, action: "connect",
    });
  it("refuses a key used from outside its rule on the consent page, issues no code and records the refusal", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input instanceof Request ? input.url : input) === CIMD) {
        return Response.json({ client_id: CIMD, client_name: "Example App", redirect_uris: [CB] });
      }
      throw new Error(`unexpected fetch ${String(input)}`);
    });
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    const refused = (await call("/oauth/authorize", { key: null, ip: OUT, method: "POST", form: form(ed.key) })).res;
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("This key cannot be used from here.");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
    expect((await keyRow(ed.id))!.refused_at).not.toBeNull();
    expect(await refuseRows()).toEqual([expect.objectContaining({ key_id: ed.id, target_id: ed.id, detail: JSON.stringify({ ip: OUT, host: "cms.test" }) })]);

    const allowed = (await call("/oauth/authorize", { key: null, ip: IN, method: "POST", form: form(ed.key) })).res;
    expect(allowed.status).toBe(302);
    expect(new URL(allowed.headers.get("Location")!).searchParams.get("code")).toBeTruthy();
  });
});

describe("the refusal record", () => {
  beforeEach(async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
  });

  it("sets refused_at and writes one key.refuse row as the key's user and key, with the ip and host it was seen from", async () => {
    const before = Date.now();
    const r = await call("/api/me", { key: ed.key, ip: OUT });
    expect(r.res.status).toBe(403);
    expect(r.waits).toBe(1);
    const refusedAt = (await keyRow(ed.id))!.refused_at!;
    expect(Date.parse(refusedAt)).toBeGreaterThanOrEqual(before - 1000);
    const rows = await refuseRows();
    expect(rows).toEqual([{
      id: expect.any(Number), at: refusedAt, user_id: "u_ed", user_name: "ed", key_id: ed.id, connection: "site-server", message: null,
      action: "key.refuse", target_type: "key", target_id: ed.id, collection: null, label: "site-server",
      detail: JSON.stringify({ ip: OUT, host: "cms.test" }),
    }]);
  });

  it("a key without a label is named by its prefix; a missing IP is null in the detail", async () => {
    await env.DB.prepare("UPDATE keys SET label = NULL WHERE id = ?").bind(ed.id).run();
    await call("/api/me", { key: ed.key, ip: null, host: "admin.example.com" });
    expect(await refuseRows()).toEqual([
      expect.objectContaining({ connection: ed.prefix, label: ed.prefix, detail: JSON.stringify({ ip: null, host: "admin.example.com" }) }),
    ]);
  });

  it("at most one a key an hour: a refusal within the hour sends no statement at all; after an hour, one more", async () => {
    await call("/api/me", { key: ed.key, ip: OUT });
    const first = (await keyRow(ed.id))!.refused_at;
    for (let i = 0; i < 3; i++) {
      const again = await call("/api/me", { key: ed.key, ip: OUT });
      expect(again.res.status).toBe(403);
      expect(again.waits).toBe(0);
    }
    expect((await keyRow(ed.id))!.refused_at).toBe(first);
    expect(await refuseRows()).toHaveLength(1);

    const hourAgo = new Date(Date.now() - 3_601_000).toISOString();
    await env.DB.prepare("UPDATE keys SET refused_at = ? WHERE id = ?").bind(hourAgo, ed.id).run();
    expect((await call("/api/me", { key: ed.key, ip: OUT })).waits).toBe(1);
    expect((await keyRow(ed.id))!.refused_at).not.toBe(hourAgo);
    expect(await refuseRows()).toHaveLength(2);
  });

  it("without waitUntil nothing is recorded, and the request is still refused", async () => {
    const r = await call("/api/me", { key: ed.key, ip: OUT, noExec: true });
    expect(await errorOf(r.res)).toMatchObject({ status: 403, code: "key_where" });
    expect((await keyRow(ed.id))!.refused_at).toBeNull();
    expect(await refuseRows()).toEqual([]);
  });

  it("the row is written only when this refusal set refused_at (a concurrent one that won writes it)", async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare("UPDATE keys SET refused_at = ? WHERE id = ?").bind(recent, ed.id).run();
    const pending: Promise<unknown>[] = [];
    // A row read before the other refusal landed: refusedAt still null.
    expect(() => assertKeyPlace(env.DB, { keyId: ed.id, where: { ip: ["203.0.113.0/24"] }, refusedAt: null }, { ip: OUT, host: "cms.test" }, (p) => pending.push(p)))
      .toThrow(expect.objectContaining({ code: "key_where" }));
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect((await keyRow(ed.id))!.refused_at).toBe(recent);
    expect(await refuseRows()).toEqual([]);
  });

  it("assertKeyPlace returns quietly when the rule allows the place, and schedules nothing", () => {
    const pending: Promise<unknown>[] = [];
    assertKeyPlace(env.DB, { keyId: ed.id, where: { ip: ["203.0.113.0/24"] }, refusedAt: null }, { ip: IN, host: "cms.test" }, (p) => pending.push(p));
    assertKeyPlace(env.DB, { keyId: ed.id, where: null, refusedAt: null }, { ip: null, host: "cms.test" }, (p) => pending.push(p));
    expect(pending).toHaveLength(0);
  });

  it("key.refuse rows are key rows: a manager sees them (the key's user in reach), the key's user too, another editor never", async () => {
    await call("/api/me", { key: ed.key, ip: OUT });
    const mgr = userCtx("manager", "u_mgr", "mgr");
    expect((await listActivity(mgr, { action: "key.refuse" })).items).toEqual([
      expect.objectContaining({ action: "key.refuse", targetId: ed.id, detail: { ip: OUT, host: "cms.test" } }),
    ]);
    expect((await listActivity(mgr, { action: "key." })).items.map((i) => i.action)).toEqual(["key.refuse"]);
    // A row about its own key (0.37.0), naming the key it was refused on.
    expect((await listActivity(userCtx("editor", "u_ed", "ed"), { action: "key.refuse" })).items).toEqual([
      expect.objectContaining({ action: "key.refuse", targetId: ed.id, keyId: ed.id }),
    ]);
    expect((await listActivity(userCtx("editor", "u_other", "other"), {})).items).toEqual([]);
  });
});

describe("KeyInfo shows where and refusedAt", () => {
  it("a root key shows its own rule, a connection key its own (none: it follows its parent's); refusedAt is the last refusal", async () => {
    const child = (await issueChildKey(owner(), { parentKeyId: ed.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    expect(child.info).toMatchObject({ where: null, refusedAt: null });
    await setWhere(ed.id, { ip: ["203.0.113.0/24"], host: ["admin.example.com"] });
    await call("/api/me", { key: child.key, ip: OUT });
    const infos = await listKeys(owner(), "ed");
    const byId = new Map(infos.map((i) => [i.id, i]));
    expect(byId.get(ed.id)).toMatchObject({ where: { ip: ["203.0.113.0/24"], host: ["admin.example.com"] }, refusedAt: null });
    expect(byId.get(child.info.id)).toMatchObject({ where: null, refusedAt: expect.stringMatching(/^\d{4}-/) });
    const fresh = await createKey(owner(), "ed");
    expect(fresh.info).toMatchObject({ where: null, refusedAt: null });
  });
});

// An own child key (POST /api/keys) has a rule of its own, checked together with its parent's live rule.
describe("an own child key's rule and its parent's", () => {
  const PARENT_IPS = { ip: ["203.0.113.0/24"] };
  const OWN_IPS = { ip: ["203.0.113.0/25"] };
  const NEAR = "203.0.113.7"; // in both
  const FAR = "203.0.113.200"; // in the parent's, not in the child's
  let child: { key: string; id: string };
  const own = async (rule: unknown) => {
    const res = await call("/api/keys", { key: ed.key, method: "POST", body: { label: "bot", where: rule } });
    expect(res.res.status).toBe(201);
    const out = (await res.res.json()) as Out;
    return { key: out.key as string, id: out.info.id as string };
  };

  it("is refused outside its own rule though the parent's rule allows it, and the record names the child only", async () => {
    await setWhere(ed.id, PARENT_IPS);
    child = await own(OWN_IPS);
    await env.DB.prepare("DELETE FROM activity").run();
    expect((await call("/api/me", { key: child.key, ip: NEAR })).res.status).toBe(200);
    expect((await call("/api/me", { key: ed.key, ip: FAR })).res.status).toBe(200);
    expect(await errorOf((await call("/api/me", { key: child.key, ip: FAR })).res)).toEqual({
      status: 403, code: "key_where", message: MESSAGE, hint: hint(FAR, "cms.test", "IP ranges"),
    });
    expect((await keyRow(child.id))!.refused_at).not.toBeNull();
    expect((await keyRow(ed.id))!.refused_at).toBeNull();
    expect(await refuseRows()).toEqual([expect.objectContaining({ key_id: child.id, connection: "bot", target_id: child.id, user_id: "u_ed" })]);
  });

  it("is refused outside its parent's live rule though its own allows it, and follows a later change of the parent's rule", async () => {
    await setWhere(ed.id, PARENT_IPS);
    child = await own(OWN_IPS);
    expect((await call("/api/me", { key: child.key, ip: NEAR })).res.status).toBe(200);
    await setWhere(ed.id, { ip: ["198.51.100.0/24"] });
    expect(await errorOf((await call("/api/me", { key: child.key, ip: NEAR })).res)).toMatchObject({ status: 403, code: "key_where" });
    await setWhere(ed.id, null);
    expect((await call("/api/me", { key: child.key, ip: NEAR })).res.status).toBe(200);
    // no parent's rule: the child's own still holds
    expect(await errorOf((await call("/api/me", { key: child.key, ip: FAR })).res)).toMatchObject({ status: 403, code: "key_where" });
  });

  it("names the kinds of the rule that refused, the parent's first when both do", async () => {
    await setWhere(ed.id, { host: ["cms.test"] });
    child = await own({ host: ["cms.test"], ip: ["203.0.113.0/25"] });
    // the parent's rule allows (host cms.test), the child's own refuses by address
    expect((await errorOf((await call("/api/me", { key: child.key, ip: FAR })).res)).hint).toBe(hint(FAR, "cms.test", "IP ranges and host names"));
    // both refuse: the parent's (host names)
    expect((await errorOf((await call("/api/me", { key: child.key, ip: FAR, host: "other.test" })).res)).hint).toBe(hint(FAR, "other.test", "host names"));
  });

  it("a child without a rule of its own follows the parent's alone", async () => {
    await setWhere(ed.id, PARENT_IPS);
    child = await own(null);
    expect((await call("/api/me", { key: child.key, ip: FAR })).res.status).toBe(200);
    expect((await call("/api/me", { key: child.key, ip: OUT })).res.status).toBe(403);
  });

  it("is checked on /mcp too, and the refusal is the same", async () => {
    await setWhere(ed.id, PARENT_IPS);
    child = await own(OWN_IPS);
    const mcp = (ip: string) =>
      call("/mcp", { key: child.key, ip, method: "POST", headers: { Accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect((await mcp(NEAR)).res.status).toBe(200);
    expect(await errorOf((await mcp(FAR)).res)).toMatchObject({ status: 403, code: "key_where" });
  });

  it("the OAuth authorize page checks both rules too", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ client_id: "https://app.example/client.json", client_name: "Example App", redirect_uris: ["https://app.example/cb"] }));
    await setWhere(ed.id, PARENT_IPS);
    child = await own(OWN_IPS);
    const form = new URLSearchParams({
      response_type: "code", client_id: "https://app.example/client.json", redirect_uri: "https://app.example/cb",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "st", key: child.key, action: "connect",
    });
    const refused = (await call("/oauth/authorize", { key: null, ip: FAR, method: "POST", form })).res;
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("This key cannot be used from here.");
    expect((await keyRow(child.id))!.refused_at).not.toBeNull();
  });

  it("assertKeyPlace takes ownWhere: an own rule alone refuses, with its kinds; a missing ownWhere is none", () => {
    const pending: Promise<unknown>[] = [];
    const from = { ip: OUT, host: "cms.test" };
    expect(() => assertKeyPlace(env.DB, { keyId: ed.id, where: null, ownWhere: { ip: ["203.0.113.0/24"] }, refusedAt: null }, from, (p) => pending.push(p)))
      .toThrow(expect.objectContaining({ code: "key_where", hint: hint(OUT, "cms.test", "IP ranges") }));
    expect(pending).toHaveLength(1); // one record per refusal, whichever rule refused
    assertKeyPlace(env.DB, { keyId: ed.id, where: null, ownWhere: null, refusedAt: null }, from);
    assertKeyPlace(env.DB, { keyId: ed.id, where: null, refusedAt: null }, from);
  });
});
