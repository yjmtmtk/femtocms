import { Hono, type Context } from "hono";
import { createCtx } from "../core/context";
import { FemtoError } from "../core/errors";
import { KEY_RE, TICKET_RE, hashKey } from "../core/key-format";
import { assertKeyPlace, findActiveKey, issueChildKey, keyExpired, redeemInvitation } from "../core/keys";
import { fromRequest } from "../core/where";
import type { Env } from "../env";
import { waitUntilOf } from "../http/auth";
import { isLoopbackHost, loadClientMetadata } from "./cimd";
import { acceptsResource, authorizationServerMetadata, protectedResourceMetadata } from "./metadata";
import { renderAuthorizePage, renderErrorPage, renderKeyPage } from "./page";

/**
 * The authorization server of `/mcp`: discovery documents, the authorize page (GET shows it, POST takes the key) and
 * the token endpoint. The access token is an ordinary femtocms key, a child of the root key the human pasted (or got from an invitation).
 * The pasted key is only hashed and looked up: never stored, logged, echoed or redirected.
 */
export const oauthApp = new Hono<{ Bindings: Env }>();

type C = Context<{ Bindings: Env }>;

const CODE_TTL_MS = 60_000;
/** The OAuth parameters the page carries from GET to POST; anything else in the request is dropped. */
const CARRIED = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "resource"] as const;
const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** Schemes a browser would run or read locally instead of handing them to an app. */
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

const originOf = (c: C) => new URL(c.req.url).origin;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const s256 = async (verifier: string) =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

/** Form parameters (`application/x-www-form-urlencoded`), or null when the body is something else. */
async function formParams(c: C): Promise<URLSearchParams | null> {
  const type = c.req.header("Content-Type") ?? "";
  if (!/^application\/x-www-form-urlencoded\b/i.test(type)) return null;
  // Decoded by hand: workerd warns when .text() is called on a body whose type is not text/*.
  return new URLSearchParams(new TextDecoder().decode(await c.req.arrayBuffer()));
}

/** Single-valued parameter: undefined when absent. */
const param = (p: URLSearchParams, name: string) => p.get(name) ?? undefined;

// --- discovery -------------------------------------------------------------------------------------

oauthApp.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(originOf(c))));
oauthApp.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(protectedResourceMetadata(originOf(c))));
oauthApp.get("/.well-known/oauth-authorization-server", (c) => c.json(authorizationServerMetadata(originOf(c))));

// --- authorize -------------------------------------------------------------------------------------

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex",
};

const page = (html: string, status: 200 | 400) => new Response(html, { status, headers: PAGE_HEADERS });

/** `redirect_uri` plus `params`, joined with `&` when it already has a query. Values are percent-encoded. */
function redirectTo(redirectUri: string, params: [string, string | undefined][]): Response {
  const query = params
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const sep = !redirectUri.includes("?") ? "?" : /[?&]$/.test(redirectUri) ? "" : "&";
  return new Response(null, { status: 302, headers: { Location: redirectUri + sep + query, "Cache-Control": "no-store" } });
}

type Checked =
  | { kind: "page"; response: Response }
  | { kind: "ok"; clientId: string; clientName: string; redirectUri: string; codeChallenge: string; state: string | undefined; hidden: Record<string, string> };

/**
 * Everything the GET and the POST both check. Until the client's metadata document lists `redirect_uri`, problems are
 * shown on the page; after that they go back to the app as `error=…&state=…&iss=…`.
 */
async function checkRequest(c: C, p: URLSearchParams): Promise<Checked> {
  const origin = originOf(c);
  const siteName = c.env.SITE_NAME;
  const clientId = param(p, "client_id");
  const redirectUri = param(p, "redirect_uri");
  if (!clientId || !redirectUri) {
    return { kind: "page", response: page(renderErrorPage(siteName, "The request has no client_id or no redirect_uri."), 400) };
  }
  let redirect: URL | null = null;
  try { redirect = new URL(redirectUri); } catch { /* below */ }
  if (!redirect || redirect.hash || UNSAFE_SCHEMES.has(redirect.protocol)) {
    return { kind: "page", response: page(renderErrorPage(siteName, "The request's redirect_uri is not a usable URL."), 400) };
  }
  // OAuth 2.1: a redirect URI is https, a loopback address, or a private-use scheme; plain http elsewhere would send the code in cleartext.
  if (redirect.protocol === "http:" && !isLoopbackHost(redirect.hostname)) {
    return { kind: "page", response: page(renderErrorPage(siteName, "The request's redirect_uri must use https (http is only allowed for localhost)."), 400) };
  }
  const meta = await loadClientMetadata(clientId, redirectUri);
  if (!meta.ok) return { kind: "page", response: page(renderErrorPage(siteName, meta.message), 400) };

  const state = param(p, "state");
  const fail = (error: string, description: string): Checked => ({
    kind: "page",
    response: redirectTo(redirectUri, [["error", error], ["error_description", description], ["state", state], ["iss", origin]]),
  });
  if (param(p, "response_type") !== "code") return fail("unsupported_response_type", "response_type must be code.");
  const codeChallenge = param(p, "code_challenge");
  if (!codeChallenge || !PKCE_RE.test(codeChallenge)) return fail("invalid_request", "A PKCE code_challenge is required.");
  if (param(p, "code_challenge_method") !== "S256") return fail("invalid_request", "code_challenge_method must be S256.");
  if (!acceptsResource(origin, param(p, "resource"))) return fail("invalid_target", `resource must be ${origin}/mcp.`);

  const hidden: Record<string, string> = {};
  for (const name of CARRIED) {
    const v = param(p, name);
    if (v !== undefined) hidden[name] = v;
  }
  return { kind: "ok", clientId, clientName: meta.clientName, redirectUri, codeChallenge, state, hidden };
}

function consentPage(c: C, req: Extract<Checked, { kind: "ok" }>, error?: string): Response {
  const host = new URL(req.redirectUri);
  return page(
    renderAuthorizePage({
      siteName: c.env.SITE_NAME, clientName: req.clientName, clientHost: new URL(req.clientId).host, redirectHost: host.host || host.protocol,
      loopback: isLoopbackHost(host.hostname), hidden: req.hidden, error,
    }),
    error ? 400 : 200,
  );
}

/** What the page says for each refusal of an invitation; null means the error's own message. Any other error is rethrown. */
const INVITATION_REFUSALS: Record<string, string | null> = {
  unauthorized: "That invitation is not valid.",
  key_expired: "This invitation has expired. Ask whoever invited you for a new one.",
  conflict:
    "This invitation has already been used. If you exchanged it yourself, paste the key you got instead. If not, tell whoever invited you now.",
  key_where: "This invitation cannot be used from here.",
  forbidden: null,
};

oauthApp.get("/oauth/authorize", async (c) => {
  const req = await checkRequest(c, new URL(c.req.url).searchParams);
  return req.kind === "ok" ? consentPage(c, req) : req.response;
});

oauthApp.post("/oauth/authorize", async (c) => {
  const form = (await formParams(c)) ?? new URLSearchParams();
  const req = await checkRequest(c, form);
  if (req.kind !== "ok") return req.response;
  const origin = originOf(c);
  if (param(form, "action") === "cancel") {
    return redirectTo(req.redirectUri, [
      ["error", "access_denied"], ["error_description", "The user cancelled."], ["state", req.state], ["iss", origin],
    ]);
  }

  const pasted = (param(form, "key") ?? "").trim();
  const from = fromRequest(c.req.header("CF-Connecting-IP"), c.req.url);
  if (TICKET_RE.test(pasted)) {
    // An invitation: exchanged here, its key shown once. The code is made only when the person continues with that key.
    try {
      const { key, info } = await redeemInvitation({ ...createCtx(c.env, origin, "public"), from }, pasted, waitUntilOf(c), { mcp: true });
      return page(renderKeyPage({ siteName: c.env.SITE_NAME, clientName: req.clientName, userName: info.user.name, key, hidden: req.hidden }), 200);
    } catch (err) {
      const text = err instanceof FemtoError ? INVITATION_REFUSALS[err.code] : undefined;
      if (err instanceof FemtoError && text !== undefined) return consentPage(c, req, text ?? err.message);
      throw err;
    }
  }

  // Checked as callerCtx checks a Bearer key.
  const found = KEY_RE.test(pasted) ? await findActiveKey(c.env.DB, pasted) : null;
  if (!found) return consentPage(c, req, "That key is not valid.");
  if (found.expired) return consentPage(c, req, keyExpired().message);
  try {
    // `found` carries both rules (the root's `where` and a child key's own `ownWhere`): assertKeyPlace checks both.
    assertKeyPlace(c.env.DB, found, from, waitUntilOf(c));
  } catch (err) {
    if (err instanceof FemtoError && err.code === "key_where") return consentPage(c, req, "This key cannot be used from here.");
    throw err;
  }
  if (found.parentKeyId !== null) return consentPage(c, req, "Paste your own key, not an app's key.");
  if (found.user.role === "reader") return consentPage(c, req, "A read key cannot use MCP; use a contributor, editor, manager or admin key.");
  if (found.user.role === "submitter") return consentPage(c, req, "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.");

  const code = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = new Date();
  // Tied to the secret just checked: a rotation that lands between the check and this insert leaves no code behind.
  const [, inserted] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(now.toISOString()),
    c.env.DB
      .prepare(
        "INSERT INTO oauth_codes (hash, parent_key_id, client_id, client_name, redirect_uri, code_challenge, expires_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM keys WHERE id = ? AND hash = ? AND revoked_at IS NULL)",
      )
      .bind(
        await hashKey(code), found.keyId, req.clientId, req.clientName, req.redirectUri,
        req.codeChallenge, new Date(now.getTime() + CODE_TTL_MS).toISOString(), found.keyId, await hashKey(pasted),
      ),
  ]);
  if (!inserted?.meta.changes) return consentPage(c, req, "That key is not valid.");
  return redirectTo(req.redirectUri, [["code", code], ["state", req.state], ["iss", origin]]);
});

// --- token -----------------------------------------------------------------------------------------

/** RFC 6749 error body (not femtocms's own error shape). */
const tokenError = (error: string, description?: string) =>
  Response.json(description ? { error, error_description: description } : { error }, {
    status: 400, headers: { "Cache-Control": "no-store" },
  });

interface CodeRow {
  parent_key_id: string; client_id: string; client_name: string;
  redirect_uri: string; code_challenge: string; expires_at: string;
}

oauthApp.post("/oauth/token", async (c) => {
  const form = await formParams(c);
  if (!form) return tokenError("invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
  const grantType = param(form, "grant_type");
  if (!grantType) return tokenError("invalid_request", "grant_type is required.");
  if (grantType !== "authorization_code") return tokenError("unsupported_grant_type");
  const code = param(form, "code");
  const redirectUri = param(form, "redirect_uri");
  const clientId = param(form, "client_id");
  const verifier = param(form, "code_verifier");
  if (!code || !redirectUri || !clientId || !verifier) {
    return tokenError("invalid_request", "code, redirect_uri, client_id and code_verifier are required.");
  }
  const origin = originOf(c);
  if (!acceptsResource(origin, param(form, "resource"))) return tokenError("invalid_target", `resource must be ${origin}/mcp.`);

  const now = new Date().toISOString();
  // Taken in one statement, so a code works once even under concurrent exchanges; every check below happens after.
  const [taken] = await c.env.DB.batch<CodeRow>([
    c.env.DB
      .prepare(
        "DELETE FROM oauth_codes WHERE hash = ? " +
          "RETURNING parent_key_id, client_id, client_name, redirect_uri, code_challenge, expires_at",
      )
      .bind(await hashKey(code)),
    c.env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(now),
  ]);
  const row = taken!.results[0];
  if (
    !row || row.expires_at <= now || row.client_id !== clientId || row.redirect_uri !== redirectUri ||
    !PKCE_RE.test(verifier) || (await s256(verifier)) !== row.code_challenge
  ) {
    return tokenError("invalid_grant");
  }
  const issued = await issueChildKey(createCtx(c.env, origin, "public"), {
    parentKeyId: row.parent_key_id, clientId: row.client_id, label: row.client_name,
  });
  if (!issued) return tokenError("invalid_grant", "The key that approved this app is no longer active.");
  return Response.json({ access_token: issued.key, token_type: "Bearer" }, { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
});
