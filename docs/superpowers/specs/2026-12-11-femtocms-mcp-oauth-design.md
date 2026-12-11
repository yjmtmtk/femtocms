# femtocms: OAuth 2.1 for MCP (design)

Date: 2026-12-11. Approach A was chosen in conversation.

## Intent

Today only AI clients that can send a fixed `Authorization: Bearer <key>` header can use femtocms's
MCP server (Claude Code, Codex, Cursor). The connector features of claude.ai (web, desktop, mobile)
and ChatGPT accept only "no auth" or OAuth. In a real test, ChatGPT on the web could read the
handover message but could not connect. This design lets those apps connect with OAuth, so a
teammate can hand their femtocms key to the app they already use.

femtocms's philosophy constrains the shape: very small (remove before add), AI is the UI (no
admin screens), the owner decides what goes public, keys are the only identity.

## Goals

- claude.ai and ChatGPT custom connectors can connect to `<origin>/mcp` with OAuth 2.1
  (authorization code + PKCE S256) following the MCP authorization spec (2025-11-25), with
  Client ID Metadata Documents (CIMD) as the only client registration method.
- The human proves who they are by pasting a femtocms key into one small page. Nothing else.
- The token the app receives is an ordinary femtocms key for the same user, labelled with the app's
  name. It shows in `keys list` and is stopped with `keys revoke`, like any key.
- Claude Code keeps working with a pasted header key; it can also use OAuth (its CIMD uses
  `http://localhost/callback` / `http://127.0.0.1/callback`), which works against `dev` too.

## Non-goals

- No Dynamic Client Registration (deprecated in the 2026-07-28 MCP spec; both target apps support
  CIMD). If a client turns out to need it, it can be added later.
- No refresh tokens and no access-token expiry (both optional; the spec's "short-lived" is a
  SHOULD). Stopping access = revoking the key.
- No `private_key_jwt` client authentication; only `none` (public clients with PKCE).
- No scopes. What a token may do is the user's role, as for every key.
- No OpenID Connect (no ID tokens, no `/.well-known/openid-configuration`).
- No passwords, sessions, cookies or user accounts beyond today's users and keys.
- No change to the HTTP API, embed.js or the CLI's own auth.

## Anti-goals

- A connector that silently gets more power than the key that authorised it.
- The pasted key leaving the authorize page (it is never stored, logged, or sent to the client).
- Any admin UI beyond the single authorize page.

## Approaches considered

- **A. Minimal authorization server inside the Worker; tokens are ordinary keys (chosen).** One
  page, four small endpoint groups, one short-lived table. Reuses keys for everything after the
  exchange.
- B. `@cloudflare/workers-oauth-provider`: complete, but needs a KV namespace (new binding in
  deploy, dev and destroy) and a second token system beside keys.
- C. Key in the URL (`/mcp/k/<key>` registered as "no auth"): smallest, but keys end up in logs
  and histories, it is not OAuth, and claude.ai reportedly mishandles no-auth servers.

## Design

All paths are on the Worker's own origin; `issuer` = the origin (`https://<site>`, or
`http://127.0.0.1:<port>` under `dev`). The MCP resource is `<origin>/mcp`.

### Discovery

- `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`
  return `{ "resource": "<origin>/mcp", "authorization_servers": ["<origin>"] }`.
- `GET /.well-known/oauth-authorization-server` returns:
  `issuer`, `authorization_endpoint` (`<origin>/oauth/authorize`), `token_endpoint`
  (`<origin>/oauth/token`), `response_types_supported: ["code"]`,
  `grant_types_supported: ["authorization_code"]`, `code_challenge_methods_supported: ["S256"]`,
  `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`,
  `authorization_response_iss_parameter_supported: true`.
- These three are public JSON with CORS, like the rest of the public API.
- `/mcp` without an `Authorization` header (and with an invalid key) answers 401 with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
  A reader key keeps today's 403.

### Client ID Metadata Documents

When `/oauth/authorize` gets a `client_id`, it must be an `https` URL with a path, not an IP
literal or `localhost`. The Worker fetches it (timeout 5 s, at most 64 KB, no redirects followed)
and requires: valid JSON, `client_id` exactly equal to the URL, a non-empty `client_name`, and
`redirect_uris` containing the request's `redirect_uri` exactly, except that `http://localhost`
and `http://127.0.0.1` redirect URIs match on scheme, host and path with any port (Claude Code).
No caching (the spec's caching is a SHOULD; a fetch per authorization is cheap at this scale).
Known values for tests and docs: ChatGPT `https://chatgpt.com/oauth/client.json` with redirect
`https://chatgpt.com/connector_platform_oauth_redirect` (stable form, which needs the `iss`
parameter below); Claude hosted apps redirect to `https://claude.ai/api/mcp/auth_callback`; Claude
Code's CIMD is `https://claude.ai/oauth/claude-code-client-metadata`.

### Authorization endpoint (`/oauth/authorize`)

- `GET` with `response_type=code`, `client_id`, `redirect_uri`, `code_challenge`,
  `code_challenge_method=S256`, `state` (optional, echoed), `resource` (optional).
  - Errors before the redirect URI is trusted (bad client_id, CIMD fetch failure, redirect_uri not
    listed) are shown on the page, never redirected.
  - Errors after it is trusted (missing PKCE, method not S256, `response_type` not `code`,
    `resource` not accepted) redirect with `error=…&error_description=…&state=…&iss=<issuer>`.
  - `resource` is accepted when absent, equal to `<origin>/mcp`, or equal to `<origin>` (ChatGPT
    sends the origin); anything else is `invalid_target`.
  - Otherwise it returns one HTML page: the site name, "<client_name> wants to use this femtocms
    site with your key", the redirect host shown plainly (with a warning line when it is a
    localhost address), one password-type field "femtocms key", a Connect button and a Cancel
    button. All request parameters travel as hidden fields. English text. No external assets.
    `Cache-Control: no-store`, `Content-Security-Policy: frame-ancestors 'none'` (and
    `X-Frame-Options: DENY`).
- `POST` (form) re-validates everything above (fetches the CIMD again), then:
  - Cancel → redirect with `error=access_denied` (+ `state`, `iss`).
  - The key is checked exactly as `resolveCaller` checks a Bearer key. Invalid key → the page again
    with "That key is not valid." Reader key → the page with "A read key cannot use MCP; use a
    contributor, editor or admin key."
  - Valid → stores an authorization code (below) and redirects to
    `redirect_uri?code=<code>&state=<state>&iss=<issuer>` (with `&` when the URI has a query).

### Authorization codes (the only new storage)

New migration `worker/migrations/0002_oauth.sql`:
`CREATE TABLE oauth_codes (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, parent_key_id TEXT NOT NULL, client_id TEXT NOT NULL,
client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
expires_at TEXT NOT NULL)` and `UPDATE settings SET value = '2' WHERE key = 'schema_version'`.
Codes are 32 random bytes (base64url), stored hashed (as keys are), valid 60 seconds. Expired rows
are deleted whenever a code is created or redeemed.

The same migration adds two nullable columns to `keys`: `parent_key_id TEXT` (the key that
authorised this one) and `client_id TEXT` (the CIMD URL of the app). Ordinary keys have both NULL.

`SCHEMA_VERSION` becomes 2. So that existing 0.4.x sites (version 1) are not sent to the rebuild
procedure, `schemaState` gains a state for "an older version femtocms can migrate in place"
(versions 1..SCHEMA_VERSION-1): `dev`, `deploy` and `upgrade` treat it like "current" and let the
normal migration step apply `0002`. Anything else is still "mismatch" (0.3.x keeps the rebuild
procedure). The reference's schema-version section is updated to say so.

### Token endpoint (`POST /oauth/token`)

- `application/x-www-form-urlencoded`; CORS like the API.
- `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`,
  `resource` (optional, same acceptance rule).
- The code row is taken with one `DELETE … RETURNING` (single use), then checked: not expired,
  same `client_id` and `redirect_uri`, `BASE64URL(SHA-256(code_verifier)) == code_challenge`.
  Any failure → 400 `{"error":"invalid_grant"}`. Other grant types → 400
  `unsupported_grant_type`; missing parameters → 400 `invalid_request`; bad `resource` → 400
  `invalid_target`. Error bodies follow RFC 6749 (`error`, optional `error_description`), not
  femtocms's own error shape.
- Success: a new key for the code's user, label = the client name (trimmed and cut to the key
  label rules), created with the same core function as `keys create` (bypassing its admin check,
  since the key holder authorised it), and the user must still exist. The new key is a **child** of
  the key that was pasted: `parent_key_id` = that key's id (or, if the pasted key is itself a
  child, its parent, so there is only ever one level), `client_id` = the CIMD URL. The code row
  therefore also stores the parent key id (`parent_key_id TEXT NOT NULL` in `oauth_codes`), and
  the parent must still be unrevoked at exchange time. In the same batch, any unrevoked child with
  the same `parent_key_id` and `client_id` is revoked (reconnecting replaces, keys do not pile up).
  Response
  `{"access_token":"<key>","token_type":"Bearer"}` with `Cache-Control: no-store`. No
  `expires_in`, no `refresh_token`.

### Child keys (decided with the owner: "X")

- Revoking a key also revokes its unrevoked children (`keys revoke`, and `keys create --replace`,
  which already revokes all of the user's keys). Removing a user already stops all their keys.
- `keys list` shows a child's parent (e.g. `via <parent prefix>`), so the owner can see which
  connector came from which key. Only admins list and revoke keys, as today; a teammate who wants
  to cut an app asks an admin or disconnects it in the app.
- Children are never carried to another site: `export` leaves them out (a rebuild means
  reconnecting the apps), so the first `deploy`'s local-to-production transfer and `import` never
  see them. This keeps "a key is only valid on the site that issued it" true for OAuth keys.

### Docs and hints

- Reference: a short section "Connect claude.ai or ChatGPT (OAuth)": add `<origin>/mcp` as a custom
  connector, choose OAuth (CIMD if asked), paste your femtocms key on the page that opens; the app
  gets its own key named after it (`keys list`, `keys revoke`).
- The handover message (`keys create --invite`) is unchanged: its reference link covers it.
- `deploy` (and `dev`) already print the MCP URL; add one line: "claude.ai / ChatGPT: add this URL
  as a custom connector and paste your key when asked."

## Constraints

- No new runtime dependency; Web Crypto for SHA-256 and random bytes.
- Code, page text and docs in English.
- Per-request MCP auth stays `resolveCaller` (the token is a key), so audience binding is implicit:
  a key is only valid on the site that issued it.
- Access tokens never in query strings (they are keys; nothing changes).

## Left to the builder

- Module layout (suggested: `worker/src/oauth/` with metadata, cimd, authorize page, token).
- Exact page markup and CSS (small, inline, readable on a phone).
- How the token endpoint creates the key without the admin check (a small internal function
  shared with `createKey`).

## Tests that must exist

- Metadata endpoints return the fields above for the request's origin.
- `/mcp` without a key: 401 with the `resource_metadata` header; with a reader key: 403.
- Authorize GET: CIMD fetch mocked; wrong `client_id` in the document, missing redirect URI,
  non-https client_id → page error, no redirect; missing PKCE or `plain` → redirect with error and
  `iss`; localhost redirect with another port is accepted for a loopback CIMD entry.
- Authorize POST: bad key → page again; reader key → page message; good key → redirect with
  `code`, `state` and `iss`; Cancel → `access_denied`.
- Token: correct exchange returns a working key (it can call `/mcp` and shows in `keys list` with
  the client name as label, under the same user and role); reusing the code, a wrong verifier,
  another redirect URI or client_id, an expired code → `invalid_grant`; bad `resource` →
  `invalid_target`.
- Schema: a version-1 database is "migratable", gets `0002` applied, and ends at version 2.
- Child keys: the issued key has `parent_key_id` and `client_id`; authorising the same app again
  with the same parent revokes the earlier child; pasting a child key makes a sibling (same
  parent), not a grandchild; revoking the parent revokes the children (the child then gets 401 on
  `/mcp`); a code whose parent was revoked before the exchange → `invalid_grant`; `export` omits
  children.
