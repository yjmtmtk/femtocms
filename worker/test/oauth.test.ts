import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findActiveKey } from "../src/core/key-auth";
import { createKey, issueChildKey, listKeys, revokeKey } from "../src/core/keys";
import { removeUser } from "../src/core/users";
import { loadClientMetadata } from "../src/oauth/cimd";
import { seedUser, userCtx, userKey } from "./fixtures/users";
import { OWNER_KEY as K, withOwner } from "./fixtures/http";

const ORIGIN = "https://cms.test";
const CIMD = "https://app.example/client.json";
const CB = "https://app.example/cb";
const CB_Q = "https://app.example/cb?a=1";
const DOC = { client_id: CIMD, client_name: "Example App", redirect_uris: [CB, "http://127.0.0.1/callback", CB_Q] };

const owner = () => userCtx("admin", "u_owner", "owner");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

/** Serves `doc` (or a custom response) at the CIMD URL; every other outbound fetch is refused. */
function mockCimd(respond: () => Response = () => Response.json(DOC)) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input instanceof Request ? input.url : input) === CIMD) return respond();
    throw new Error(`unexpected fetch ${String(input)}`);
  });
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

const request = (challenge: string, over: Record<string, string | undefined> = {}) => {
  const all: Record<string, string | undefined> = {
    response_type: "code", client_id: CIMD, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st", ...over,
  };
  return new URLSearchParams(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
};

const authorizeGet = (params: URLSearchParams) =>
  SELF.fetch(`${ORIGIN}/oauth/authorize?${params}`, { redirect: "manual" });

const authorizePost = (params: URLSearchParams, fields: Record<string, string>, headers: Record<string, string> = {}) => {
  const body = new URLSearchParams(params);
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return SELF.fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: body.toString(),
  });
};

const token = (fields: Record<string, string | undefined>) =>
  SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined)).toString(),
  });

const mcp = (key: string) =>
  SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

/** Approves with `key` and returns the code from the redirect. */
async function codeFor(key: string, challenge: string, over: Record<string, string | undefined> = {}) {
  const res = await authorizePost(request(challenge, over), { key, action: "connect" });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("Location")!).searchParams.get("code")!;
}

/** A whole flow: approve with `key`, exchange the code, return the access token. */
async function connect(key: string): Promise<string> {
  const { verifier, challenge } = await pkce();
  const code = await codeFor(key, challenge);
  const res = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier });
  expect(res.status).toBe(200);
  return ((await res.json()) as Out).access_token;
}

beforeEach(async () => {
  await withOwner();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discovery", () => {
  it("discovery documents", async () => {
    const pr = { resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] };
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await SELF.fetch(`${ORIGIN}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await res.json()).toEqual(pr);
    }
    const as = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(as.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await as.json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // The issuer follows the request's origin (dev runs on http://127.0.0.1:<port>).
    const dev = await SELF.fetch("http://127.0.0.1:8787/.well-known/oauth-authorization-server");
    expect(((await dev.json()) as Out).issuer).toBe("http://127.0.0.1:8787");
  });

  it("mcp without a key is 401 with resource_metadata; a reader key is 403", async () => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await mcp("fcms_" + "z".repeat(32));
    expect(bad.status).toBe(401);
    expect(bad.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    const reader = await mcp(await userKey("reader", "web"));
    expect(reader.status).toBe(403);
    expect(reader.headers.get("WWW-Authenticate")).toBeNull();
  });
});

describe("authorize GET", () => {
  it("shows the page", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const res = await authorizeGet(request(challenge));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain("Example App wants to use this femtocms site with your key");
    expect(html).toContain("app.example");
    expect(html).toContain("App: <strong>app.example</strong>"); // the client_id's host, which the app cannot choose
    expect(html).toContain('type="password"');
    expect(html).toContain('name="key"');
    expect(html).toContain('name="action" value="connect">Connect<');
    expect(html).toContain('name="action" value="cancel">Cancel<');
    expect(html).toContain(`name="code_challenge" value="${challenge}"`);
    expect(html).not.toContain("localhost)");
  });

  it("shows the client_id's host even when the app names itself after another app", async () => {
    mockCimd(() => Response.json({ ...DOC, client_name: "ChatGPT" }));
    const { challenge } = await pkce();
    const html = await (await authorizeGet(request(challenge))).text();
    expect(html).toContain("ChatGPT wants to use this femtocms site with your key");
    expect(html).toContain("App: <strong>app.example</strong>");
  });

  it("escapes what the app sends", async () => {
    mockCimd(() => Response.json({ ...DOC, client_name: "<script>x</script>" }));
    const { challenge } = await pkce();
    const html = await (await authorizeGet(request(challenge, { state: '"><b>' }))).text();
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;script&gt;x");
    expect(html).toContain('value="&quot;&gt;&lt;b&gt;"');
  });

  it("rejects bad clients on the page", async () => {
    const { challenge } = await pkce();
    const cases: [Record<string, string>, (() => Response) | null, string][] = [
      [{ client_id: "http://app.example/client.json" }, null, "https URL"],
      [{ client_id: "https://app.example" }, null, "https URL"],
      [{ client_id: "https://127.0.0.1/c.json" }, null, "IP address or localhost"],
      [{ client_id: "https://localhost/c.json" }, null, "IP address or localhost"],
      [{}, () => Response.json({ ...DOC, client_id: "https://other.example/client.json" }), "different client_id"],
      [{}, () => Response.json({ ...DOC, client_name: "" }), "no client_name"],
      [{ redirect_uri: "https://evil.example/cb" }, null, "does not list"],
      [{}, () => new Response("nope", { status: 404 }), "HTTP 404"],
      [{}, () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/c.json" } }), "HTTP 302"],
      [{}, () => new Response("<html>", { headers: { "Content-Type": "text/html" } }), "not JSON"],
      [{}, () => new Response(JSON.stringify({ ...DOC, pad: "x".repeat(70_000) })), "larger than 64 KB"],
      [{}, () => { throw new DOMException("timed out", "TimeoutError"); }, "could not be loaded"],
    ];
    for (const [over, respond, message] of cases) {
      vi.restoreAllMocks();
      const spy = mockCimd(respond ?? undefined);
      for (const res of [
        await authorizeGet(request(challenge, over)),
        await authorizePost(request(challenge, over), { key: K, action: "connect" }),
      ]) {
        expect(res.status, message).toBe(400);
        expect(res.headers.get("Location")).toBeNull();
        expect(res.headers.get("X-Frame-Options")).toBe("DENY");
        const html = await res.text();
        expect(html, message).toContain(message);
        expect(html).not.toContain('name="key"');
      }
      if (over.client_id && !over.client_id.startsWith("https://app.example/")) expect(spy).not.toHaveBeenCalled();
    }
    // No code was made for any of them.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
  });

  it("refuses a non-loopback http redirect_uri on the page, even when the client lists it; https, loopback http and private-use schemes pass the check", async () => {
    const { challenge } = await pkce();
    const listed = ["http://app.example/cb", "https://app.example/cb", "http://localhost:3000/cb", "com.example.app:/cb"];
    mockCimd(() => Response.json({ ...DOC, redirect_uris: listed }));
    const res = await authorizeGet(request(challenge, { redirect_uri: "http://app.example/cb" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
    expect(await res.text()).toContain("must use https");
    for (const redirect_uri of listed.slice(1)) expect((await authorizeGet(request(challenge, { redirect_uri }))).status, redirect_uri).toBe(200);
  });

  it("redirects request errors with iss", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const state = "a b&c=d";
    const cases: [Record<string, string | undefined>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const res = await authorizeGet(request(challenge, { ...over, state }));
      expect(res.status).toBe(302);
      const loc = res.headers.get("Location")!;
      expect(loc.startsWith(`${CB}?error=${error}&error_description=`)).toBe(true);
      const q = new URL(loc).searchParams;
      expect(q.get("error")).toBe(error);
      expect(q.get("state")).toBe(state);
      expect(q.get("iss")).toBe(ORIGIN);
      expect(q.get("code")).toBeNull();
    }
    // Accepted resources: the MCP endpoint (with or without a trailing slash) and the origin (ChatGPT).
    for (const resource of [`${ORIGIN}/mcp`, `${ORIGIN}/mcp/`, ORIGIN, `${ORIGIN}/`]) {
      expect((await authorizeGet(request(challenge, { resource }))).status).toBe(200);
    }
  });

  it("loopback redirect with any port", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const res = await authorizeGet(request(challenge, { redirect_uri: "http://127.0.0.1:53111/callback" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("localhost");
    // Only the port may differ.
    for (const redirect_uri of ["http://127.0.0.1:53111/other", "http://localhost:53111/callback", "https://127.0.0.1:53111/callback"]) {
      expect((await authorizeGet(request(challenge, { redirect_uri }))).status).toBe(400);
    }
  });
});

describe("loadClientMetadata", () => {
  it("fetches without following redirects, with a timeout signal; a failure is a message, never a throw", async () => {
    let init: RequestInit | undefined;
    const ok = await loadClientMetadata(CIMD, CB, async (_input, i) => {
      init = i;
      return Response.json(DOC);
    });
    expect(ok).toEqual({ ok: true, clientName: "Example App" });
    expect(init!.redirect).toBe("manual");
    expect(init!.signal).toBeInstanceOf(AbortSignal);

    const timedOut = await loadClientMetadata(CIMD, CB, async () => { throw new DOMException("timed out", "TimeoutError"); });
    expect(timedOut.ok).toBe(false);
    const big = await loadClientMetadata(CIMD, CB, async () =>
      new Response("{}", { headers: { "Content-Length": "70000" } }));
    expect(big).toEqual({ ok: false, message: expect.stringContaining("64 KB") });
  });
});

describe("authorize POST", () => {
  it("wrong, revoked and removed users' keys show the page again; a reader key gets the read-key message", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const revoked = await userKey("editor", "rev");
    const revokedId = (await findActiveKey(env.DB, revoked))!.keyId;
    await revokeKey(owner(), revokedId);
    const gone = await userKey("editor", "gone");
    await removeUser(owner(), "gone");
    for (const key of ["fcms_" + "z".repeat(32), "not a key", "", revoked, gone]) {
      const res = await authorizePost(request(challenge), { key, action: "connect" });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain("That key is not valid.");
      expect(html).toContain('name="key"');
      if (key) expect(html).not.toContain(key); // never echoed
    }
    const reader = await userKey("reader", "web");
    const res = await authorizePost(request(challenge), { key: reader, action: "connect" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("A read key cannot use MCP; use a contributor, editor, manager or admin key.");
    expect(html).not.toContain(reader);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
  });

  it("a submitter key and an expired key are refused: no code is issued", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const submitter = await userKey("submitter", "form");
    const expired = await userKey("editor", "old");
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE user_id = 'u_old'").bind("2020-01-01T00:00:00.000Z").run();
    for (const [key, text] of [
      [submitter, "A submitter key cannot use MCP; use a contributor, editor, manager or admin key."],
      [expired, "This API key has expired"],
    ] as const) {
      const res = await authorizePost(request(challenge), { key, action: "connect" });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain(text);
      expect(html).not.toContain(key);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
  });

  it("Cancel redirects with access_denied and iss", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const res = await authorizePost(request(challenge), { key: "", action: "cancel" });
    expect(res.status).toBe(302);
    const q = new URL(res.headers.get("Location")!).searchParams;
    expect(q.get("error")).toBe("access_denied");
    expect(q.get("state")).toBe("st");
    expect(q.get("iss")).toBe(ORIGIN);
  });

  it("a good key redirects with code, the exact state and iss (appended to an existing query)", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { challenge } = await pkce();
    const state = "a b&c=d";
    const res = await authorizePost(request(challenge, { redirect_uri: CB_Q, state }), { key, action: "connect" });
    expect(res.status).toBe(302);
    const loc = res.headers.get("Location")!;
    expect(loc.startsWith(`${CB_Q}&code=`)).toBe(true);
    expect(loc).not.toContain(key);
    const q = new URL(loc).searchParams;
    expect(q.get("a")).toBe("1");
    expect(q.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("state")).toBe(state);
    expect(q.get("iss")).toBe(ORIGIN);
    // Only the hash of the code is kept, and nothing of the pasted key.
    const rows = (await env.DB.prepare("SELECT * FROM oauth_codes").all<Record<string, string>>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ client_id: CIMD, client_name: "Example App", redirect_uri: CB_Q, code_challenge: challenge });
    expect(JSON.stringify(rows)).not.toContain(q.get("code")!);
    expect(JSON.stringify(rows)).not.toContain(key);
  });
});

const KEY_IN_PAGE = /id="newkey" readonly value="(fcms_[0-9a-zA-Z]{32})"/;
const logRows = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM activity WHERE action = ? ORDER BY id").bind(action).all<Record<string, unknown>>()).results;
const codeRows = async () => (await env.DB.prepare("SELECT * FROM oauth_codes").all<Record<string, string>>()).results;
/** A user and a pending invitation for it (made by the owner). */
async function invitation(role: "reader" | "submitter" | "contributor" | "editor", name: string, opts: Record<string, unknown> = {}) {
  await seedUser(`u_${name}`, name, role);
  return (await createKey(owner(), `u_${name}`, { invitation: true, ...opts })) as unknown as { invitation: string; info: { id: string } };
}

describe("authorize POST: a pasted invitation", () => {
  it("shows the key once on a no-store page; Continue is the key path, and the code is tied to that key", async () => {
    mockCimd();
    const { challenge, verifier } = await pkce();
    const inv = await invitation("contributor", "cam", { label: "laptop" });
    const res = await authorizePost(request(challenge), { key: inv.invitation, action: "connect" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    const html = await res.text();
    const key = KEY_IN_PAGE.exec(html)![1]!;
    expect(html.split(key)).toHaveLength(3); // once in the readonly field, once in the hidden field of Continue
    expect(html).not.toContain(inv.invitation);
    expect(html).toContain("<h1>Your femtocms key</h1>");
    expect(html).toContain("Your invitation is now your own key for ");
    expect(html).toContain(", as cam. It is shown only this once: save it now in a password manager or the OS keychain, never in a chat or an AI&#39;s memory.");
    expect(html).toContain('<label for="newkey">Your key</label>');
    expect(html).toContain('type="text" id="newkey" readonly');
    expect(html).toContain("Example App does not get this key: when you continue, it gets a key of its own.");
    expect(html).toContain("Continue to Example App");
    expect(html).toContain('name="code_challenge"');
    // No code yet, and key.connect not yet logged; key.redeem is.
    expect(await codeRows()).toHaveLength(0);
    expect(await logRows("key.connect")).toHaveLength(0);
    expect(await logRows("key.redeem")).toHaveLength(1);
    // The ticket is spent; the new key is the same row.
    expect((await findActiveKey(env.DB, key))!.keyId).toBe(inv.info.id);

    const cont = await authorizePost(request(challenge), { key, action: "connect" });
    expect(cont.status).toBe(302);
    const code = new URL(cont.headers.get("Location")!).searchParams.get("code")!;
    expect(await codeRows()).toHaveLength(1);
    expect((await env.DB.prepare("SELECT parent_key_id FROM oauth_codes").first<{ parent_key_id: string }>())!.parent_key_id).toBe(inv.info.id);
    const tok = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier });
    expect(tok.status).toBe(200);
    expect(await logRows("key.connect")).toHaveLength(1);
  });

  it("escapes the user and client names on the show-once page", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ...DOC, client_name: "<b>App</b>" }));
    const { challenge } = await pkce();
    const inv = await invitation("editor", "x<i>y");
    const html = await (await authorizePost(request(challenge), { key: inv.invitation, action: "connect" })).text();
    expect(html).toContain("x&lt;i&gt;y");
    expect(html).toContain("&lt;b&gt;App&lt;/b&gt;");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("<b>App");
  });

  it("a reader's or a submitter's ticket is refused before the exchange: the ticket stays pending; a reader's gets the hint", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const readerHint =
      "Exchange it in a terminal (npx femtocms login --url https://cms.test --key &lt;invitation&gt;) or with POST /api/keys/redeem.";
    for (const [role, text, hint] of [
      ["reader", "A read key cannot use MCP; use a contributor, editor, manager or admin key.", readerHint],
      ["submitter", "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.", null],
    ] as const) {
      // A reader can be invited since 0.37.0; a submitter cannot, but a role can change after the invitation was made.
      const inv = await invitation("editor", `w_${role}`);
      const roles = role === "submitter" ? { inquiries: "submitter" } : { "*": role };
      await env.DB.prepare("UPDATE users SET roles = ? WHERE id = ?").bind(JSON.stringify(roles), `u_w_${role}`).run();
      const res = await authorizePost(request(challenge), { key: inv.invitation, action: "connect" });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(hint === null ? text : `${text} ${hint}`);
      if (hint === null) expect(html).not.toContain("Exchange it in a terminal");
      expect(html).not.toContain(inv.invitation);
      expect((await env.DB.prepare("SELECT ticket_until FROM keys WHERE id = ?").bind(inv.info.id).first<{ ticket_until: string | null }>())!.ticket_until).not.toBeNull();
    }
    expect(await logRows("key.redeem")).toHaveLength(0);
  });

  it("a used ticket shows its text and adds one key.reuse row (not a second within the hour)", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const inv = await invitation("editor", "ed");
    expect((await authorizePost(request(challenge), { key: inv.invitation, action: "connect" })).status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const res = await authorizePost(request(challenge), { key: inv.invitation, action: "connect" });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain("This invitation has already been used. If you exchanged it yourself, paste the key you got instead. If not, tell whoever invited you now.");
      expect(html).not.toContain(inv.invitation);
    }
    expect(await logRows("key.reuse")).toHaveLength(1);
  });

  it("an expired, an unknown, a revoked and a fenced ticket show their texts", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const expired = await invitation("editor", "old");
    await env.DB.prepare("UPDATE keys SET ticket_until = ? WHERE id = ?").bind("2020-01-01T00:00:00.000Z", expired.info.id).run();
    const revoked = await invitation("editor", "rv");
    await revokeKey(owner(), revoked.info.id);
    const fenced = await invitation("editor", "fe", { where: { ip: ["203.0.113.0/24"] } });
    const unknown = "fcmsi_" + "z".repeat(32);
    const cases: [string, string, Record<string, string>][] = [
      [expired.invitation, "This invitation has expired. Ask whoever invited you for a new one.", {}],
      [unknown, "That invitation is not valid.", {}],
      [revoked.invitation, "That invitation is not valid.", {}],
      [fenced.invitation, "This invitation cannot be used from here.", { "CF-Connecting-IP": "198.51.100.7" }],
    ];
    for (const [key, text, headers] of cases) {
      const res = await authorizePost(request(challenge), { key, action: "connect" }, headers);
      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain(text);
      expect(html).not.toContain(key);
    }
    expect(await codeRows()).toHaveLength(0);
    // The fenced ticket still works from inside.
    const ok = await authorizePost(request(challenge), { key: fenced.invitation, action: "connect" }, { "CF-Connecting-IP": "203.0.113.9" });
    expect(ok.status).toBe(200);
    expect(KEY_IN_PAGE.test(await ok.text())).toBe(true);
  });

  it("text that is not a ticket is not a key either; the label says key or invitation", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const res = await authorizePost(request(challenge), { key: "fcmsi_short", action: "connect" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("That key is not valid.");
    const get = await (await authorizeGet(request(challenge))).text();
    expect(get).toContain('<label for="key">femtocms key or invitation</label>');
  });

  it("Cancel on the show-once page is access_denied; the key was already exchanged", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const inv = await invitation("editor", "ca");
    const html = await (await authorizePost(request(challenge), { key: inv.invitation, action: "connect" })).text();
    const key = KEY_IN_PAGE.exec(html)![1]!;
    const res = await authorizePost(request(challenge), { key, action: "cancel" });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
    expect((await findActiveKey(env.DB, key))!.keyId).toBe(inv.info.id);
  });
});

describe("authorize POST: a child key is refused", () => {
  it("an app's key shows the refusal and no code is made", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const key = await userKey("contributor", "kid");
    const parent = (await findActiveKey(env.DB, key))!;
    const child = (await issueChildKey(owner(), { parentKeyId: parent.keyId, clientId: "c1", label: "App" }))!;
    const res = await authorizePost(request(challenge), { key: child.key, action: "connect" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Paste your own key, not an app&#39;s key.");
    expect(html).not.toContain(child.key);
    expect(await codeRows()).toHaveLength(0);
  });

  it("the place check comes before the child refusal; a root key's code has the key's own id", async () => {
    mockCimd();
    const { challenge } = await pkce();
    const key = await userKey("contributor", "pl");
    const parent = (await findActiveKey(env.DB, key))!;
    await env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind(JSON.stringify({ ip: ["203.0.113.0/24"] }), parent.keyId).run();
    const child = (await issueChildKey(owner(), { parentKeyId: parent.keyId, clientId: "c1", label: "App" }))!;
    const out = await authorizePost(request(challenge), { key: child.key, action: "connect" }, { "CF-Connecting-IP": "198.51.100.7" });
    expect(await out.text()).toContain("This key cannot be used from here.");
    const inn = await authorizePost(request(challenge), { key, action: "connect" }, { "CF-Connecting-IP": "203.0.113.9" });
    expect(inn.status).toBe(302);
    expect((await env.DB.prepare("SELECT parent_key_id FROM oauth_codes").first<{ parent_key_id: string }>())!.parent_key_id).toBe(parent.keyId);
  });
});

describe("token exchange", () => {
  it("the code and verifier give a working child key", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const parentId = (await findActiveKey(env.DB, key))!.keyId;
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    const res = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier, resource: `${ORIGIN}/mcp` });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = (await res.json()) as Out;
    expect(Object.keys(body).sort()).toEqual(["access_token", "token_type"]);
    expect(body.token_type).toBe("Bearer");
    expect(body.access_token).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);

    const listed = await mcp(body.access_token);
    expect(listed.status).toBe(200);
    const names = ((await listed.json()) as Out).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("create_entry");
    expect(names).not.toContain("empty_trash"); // contributor, not admin
    expect((await findActiveKey(env.DB, body.access_token))!.user).toEqual({ id: "u_cam", name: "cam", role: "contributor" });

    const child = (await listKeys(owner(), "cam")).find((k) => k.parentKeyId !== null)!;
    expect(child).toMatchObject({ label: "Example App", parentKeyId: parentId, clientId: CIMD, user: { id: "u_cam" } });
    expect(body.access_token.startsWith(child.prefix)).toBe(true);

    // Pasting the child key is refused (0.33.0): an app's key never makes a sibling key.
    const refused = await authorizePost(request(challenge), { key: body.access_token, action: "connect" });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Paste your own key, not an app&#39;s key.");
  });

  it("every bad exchange is invalid_grant, and a code works once", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const exchange = async (over: Record<string, string>) => {
      const { verifier, challenge } = await pkce();
      const code = await codeFor(key, challenge);
      return token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier, ...over });
    };
    for (const over of <Record<string, string>[]>[
      { code_verifier: "x".repeat(43) },
      { redirect_uri: CB_Q },
      { client_id: "https://other.example/client.json" },
      { code: "nope" },
    ]) {
      const res = await exchange(over);
      expect(res.status).toBe(400);
      expect(((await res.json()) as Out).error).toBe("invalid_grant");
    }

    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    const form = { grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier };
    expect((await token(form)).status).toBe(200);
    const again = await token(form);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: "invalid_grant" });
  });

  it("a code made with a key before it was rotated is invalid_grant (the old secret's sign-in stops with it)", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    const rotated = await SELF.fetch(`${ORIGIN}/api/keys/rotate`, { method: "POST", headers: { Authorization: `Bearer ${key}` } });
    expect(rotated.status).toBe(200);
    const res = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant" });
  });

  it("a key rotated between the check and the code insert makes no code (the insert is tied to the checked secret)", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const keyId = (await findActiveKey(env.DB, key))!.keyId;
    // The route's batch first deletes expired codes; an expired row plus a trigger rotates the key at exactly that moment.
    await env.DB.prepare("INSERT INTO oauth_codes VALUES ('old', ?, ?, 'x', ?, 'c', '2000-01-01T00:00:00.000Z')").bind(keyId, CIMD, CB).run();
    await env.DB.exec(
      `CREATE TRIGGER rotate_now AFTER DELETE ON oauth_codes BEGIN UPDATE keys SET hash = 'rotated' WHERE id = '${keyId}'; END`,
    );
    try {
      const { challenge } = await pkce();
      const res = await authorizePost(request(challenge), { key, action: "connect" });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("That key is not valid.");
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
    } finally {
      await env.DB.exec("DROP TRIGGER rotate_now");
    }
  });

  it("a wrong verifier burns the code", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    const form = { grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD };
    expect((await token({ ...form, code_verifier: "y".repeat(43) })).status).toBe(400);
    expect(((await (await token({ ...form, code_verifier: verifier })).json()) as Out).error).toBe("invalid_grant");
  });

  it("an expired code (clock moved 61 s) is invalid_grant", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    const res = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Out).error).toBe("invalid_grant");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_codes").first<{ n: number }>())!.n).toBe(0);
  });

  it("request errors: grant type, missing parameters, resource, body type", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    const form = { grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier };
    const errorOf = async (res: Response) => {
      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      return ((await res.json()) as Out).error;
    };
    expect(await errorOf(await token({ grant_type: "refresh_token", refresh_token: "x" }))).toBe("unsupported_grant_type");
    expect(await errorOf(await token({ ...form, grant_type: undefined }))).toBe("invalid_request");
    expect(await errorOf(await token({ ...form, code_verifier: undefined }))).toBe("invalid_request");
    expect(await errorOf(await token({ ...form, redirect_uri: undefined }))).toBe("invalid_request");
    expect(await errorOf(await token({ ...form, resource: "https://other.example/mcp" }))).toBe("invalid_target");
    expect(await errorOf(await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form),
    }))).toBe("invalid_request");
    // None of those used the code up.
    expect((await token({ ...form, resource: ORIGIN })).status).toBe(200);
  });

  it("parent revoked between authorize and token is invalid_grant", async () => {
    mockCimd();
    const key = await userKey("contributor", "cam");
    const { verifier, challenge } = await pkce();
    const code = await codeFor(key, challenge);
    await revokeKey(owner(), (await findActiveKey(env.DB, key))!.keyId);
    const res = await token({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: CIMD, code_verifier: verifier });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Out).error).toBe("invalid_grant");
    expect((await listKeys(owner(), "cam")).filter((k) => k.parentKeyId !== null)).toEqual([]);
  });

  it("a manager connected by OAuth gets the manager's tools", async () => {
    mockCimd();
    const child = await connect(await userKey("manager", "mia"));
    const listed = await mcp(child);
    expect(listed.status).toBe(200);
    const names = ((await listed.json()) as Out).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("invite_user");
    expect(names).toContain("empty_trash");
    expect(names).not.toContain("create_collection");
    expect((await findActiveKey(env.DB, child))!.user).toEqual({ id: "u_mia", name: "mia", role: "manager" });
  });

  it("reconnecting replaces", async () => {
    mockCimd();
    const key = await userKey("editor", "ed");
    const first = await connect(key);
    expect((await mcp(first)).status).toBe(200);
    const second = await connect(key);
    expect((await mcp(first)).status).toBe(401);
    expect((await mcp(second)).status).toBe(200);
    // Revoking the pasted key stops the app too.
    await revokeKey(owner(), (await findActiveKey(env.DB, key))!.keyId);
    expect((await mcp(second)).status).toBe(401);
  });

  it("the token exchange logs key.connect for the approving user", async () => {
    mockCimd();
    const { key, info } = await createKey(owner(), "owner", { label: "cli" });
    await env.DB.exec("DELETE FROM activity");
    const rows = async () =>
      (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all<Record<string, string | null>>()).results;
    const first = await connect(key);
    const firstId = (await findActiveKey(env.DB, first))!.keyId;
    expect(await rows()).toEqual([
      expect.objectContaining({
        user_id: "u_owner", user_name: "owner", key_id: info.id, connection: "cli",
        action: "key.connect", target_type: "key", target_id: firstId, collection: null, label: "Example App",
      }),
    ]);
    expect(JSON.parse((await rows())[0]!.detail!)).toEqual({ user: "owner", client: "Example App", replaced: 0 });

    const second = await connect(key);
    const secondId = (await findActiveKey(env.DB, second))!.keyId;
    const [, again] = await rows();
    expect(again).toMatchObject({ action: "key.connect", target_id: secondId, key_id: info.id, connection: "cli" });
    expect(JSON.parse(again!.detail!)).toEqual({ user: "owner", client: "Example App", replaced: 1 });
  });

  it("CORS preflight on the token endpoint", async () => {
    const res = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "OPTIONS", headers: { Origin: "https://app.example", "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
