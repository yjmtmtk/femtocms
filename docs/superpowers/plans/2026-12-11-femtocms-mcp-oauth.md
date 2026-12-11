# MCP OAuth 2.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** claude.ai and ChatGPT connectors can connect to `<origin>/mcp` with OAuth 2.1 (authorization code + PKCE S256, CIMD only); the human pastes a femtocms key on one page and the app receives its own child key.

**Architecture:** A minimal authorization server inside the Worker (`worker/src/oauth/`): discovery JSON, one authorize page (GET/POST), one token endpoint. Authorization codes live 60 s in a new `oauth_codes` table; the token is an ordinary key with `parent_key_id` / `client_id`. Schema version 2, and the CLI migrates version-1 databases in place.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Hono, Web Crypto, vitest (`@cloudflare/vitest-pool-workers`), commander CLI.

**Spec:** `docs/superpowers/specs/2026-12-11-femtocms-mcp-oauth-design.md`

## Global Constraints

- MCP authorization spec 2025-11-25; registration by Client ID Metadata Documents only (no DCR); `token_endpoint_auth_methods_supported: ["none"]`; PKCE `S256` only.
- AS metadata fields exactly: `issuer`, `authorization_endpoint` (`<origin>/oauth/authorize`), `token_endpoint` (`<origin>/oauth/token`), `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, `authorization_response_iss_parameter_supported: true`. `issuer` = the request origin.
- Protected resource metadata at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`: `{ "resource": "<origin>/mcp", "authorization_servers": ["<origin>"] }`.
- `/mcp` 401 header: `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
- `resource` accepted when absent, `<origin>/mcp`, or `<origin>`; otherwise `invalid_target`.
- Codes: 32 random bytes base64url, stored hashed, valid 60 s, single use (`DELETE … RETURNING`).
- Token response `{"access_token":"<key>","token_type":"Bearer"}`, `Cache-Control: no-store`; no `expires_in`, no `refresh_token`. Token errors use RFC 6749 bodies (`error`, optional `error_description`).
- Child keys: one level only; re-authorising the same app with the same parent revokes the earlier child; revoking a key revokes its children; `export` omits children.
- The pasted key is never stored, logged, or sent to the client.
- No new dependency. Code, page text and docs in English. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run `npm run build` before the full `npm test`.

## Review Focus

1. Owner lockout: the owner revokes their key P whose only other active keys are P's children — today's "cannot revoke the owner's last active key" guard must not count P's own children (they die with P). Expected: `conflict`, nothing revoked.
2. A `redirect_uri` that already has a query string (`https://x/cb?a=1`) gets `&code=…&state=…&iss=…` appended, not a second `?`; `state` with `&`, `=` or spaces is URL-encoded and round-trips exactly.
3. Authorize POST with a revoked key, or a key of a removed user, shows "That key is not valid." on the page and never redirects.
4. CIMD fetch that times out, returns non-JSON, exceeds 64 KB, answers 404, or redirects → the page shows an error (HTTP 400 page), never a 500 and never a redirect.
5. Error redirects (`access_denied`, missing PKCE) also carry `iss=<issuer>` (ChatGPT's stable redirect needs it on every response).

---

### Task 1: Schema version 2 and in-place migration of version-1 databases

**Files:**
- Create: `worker/migrations/0002_oauth.sql`
- Modify: `worker/src/core/schema.ts`, `cli/src/deploy/schema-check.ts`, `docs/reference.md` (schema-version section, ~line 383-386)
- Test: `worker/test/migrations.test.ts`, `cli/test/schema-check.test.ts`

**Interfaces:**
- Produces: tables/columns used by Tasks 2-3:
  - `oauth_codes (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, parent_key_id TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, expires_at TEXT NOT NULL)`
  - `keys.parent_key_id TEXT` and `keys.client_id TEXT` (nullable), plus an index on `keys(parent_key_id)`.
  - `0002` ends with `UPDATE settings SET value = '2' WHERE key = 'schema_version'`.
- Produces: `SCHEMA_VERSION = 2`; `SchemaState = "new" | "current" | "migratable" | "mismatch"`; `schemaState` returns `"migratable"` for an integer version string from `1` to `SCHEMA_VERSION - 1`. `assertSchemaCurrent` passes `"migratable"` (the callers already apply migrations after the check).

- [ ] **Step 1: Write failing tests:** in `migrations.test.ts`, "0002 adds oauth_codes and the key columns, and sets schema_version 2" (PRAGMA table_info shows the columns; version `"2"`; `schemaState` → `"current"`); update the existing state test: `version "1"` → `"migratable"`, `"2"` → `"current"`, `"3"`, `"x"`, `null` with entries → `"mismatch"`. In `cli/test/schema-check.test.ts`: `assertSchemaCurrent("migratable", …)` does not throw; `"mismatch"` still throws with the rebuild procedure.
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts cli/test/schema-check.test.ts` → FAIL.
- [ ] **Step 3: Implement** the migration, the constant, the state and the pass-through. Update `0001`'s comment only if it names the version as the current one. Reference: "this release: `2`"; a database at an older version this femtocms knows (`1`) is migrated in place by `dev`, `deploy` and `upgrade`; anything else (0.3.x) gets the rebuild procedure. Fix any other test that pins `SCHEMA_VERSION` 1 or `"current"` for version 1 (search the tests for `schema_version`).
- [ ] **Step 4: Run** the two test files, then `npm run build && npm test` and `npm run typecheck` → all pass.
- [ ] **Step 5: Commit** `feat(schema): version 2 with oauth_codes and key parents; migrate version 1 in place`.

### Task 2: Child keys in core and the CLI listing

**Files:**
- Modify: `worker/src/core/keys.ts`, `worker/src/core/transfer.ts` (export), `cli/src/commands/admin.ts` (keys list table, ~line 77 and ~326)
- Test: `worker/test/keys.test.ts`, `worker/test/transfer.test.ts`, `cli/test` (the keys list test, wherever it lives)

**Interfaces:**
- Consumes: Task 1 columns.
- Produces:
  - `KeyInfo` gains `parentKeyId: string | null` and `clientId: string | null` (also in the CLI's KeyInfo type).
  - `findActiveKey(db: D1Database, key: string): Promise<{ keyId: string; parentKeyId: string | null; user: { id: string; name: string; role: UserRole } } | null>` — the lookup `resolveCaller` does today (unrevoked key, user not removed); `resolveCaller` uses it.
  - `issueChildKey(ctx: Ctx, args: { parentKeyId: string; clientId: string; label: string }): Promise<{ key: string; info: KeyInfo } | null>` — no role check (the caller has already authenticated the parent). In one batch: insert the new key for the parent's user with `parent_key_id = args.parentKeyId`, `client_id`, label passed through `checkKeyLabel` (fall back to a truncated label or `null` if it fails — never throw on a bad app name), only if the parent is unrevoked and its user not removed; revoke other unrevoked keys with the same `parent_key_id` and `client_id`. Returns `null` when the parent is no longer active.
  - `revokeKey` also revokes the key's unrevoked children in the same batch. The owner's-last-key guard counts only owner keys that are not the key itself **and not its children**.
  - `exportSite` omits keys with `parent_key_id IS NOT NULL`.
  - CLI `keys list` table gains a `via` column: the parent key id, or `-`.

- [ ] **Step 1: Write failing tests** in `keys.test.ts`: "issueChildKey makes a child of the parent's user with client_id and label"; "issuing again for the same parent and client revokes the earlier child; another client keeps its own"; "issueChildKey returns null when the parent is revoked or its user removed"; "revoking a key revokes its children (the child then fails findActiveKey)"; "the owner cannot revoke their key when only its children remain active (conflict, nothing revoked)" (Review Focus 1); in `transfer.test.ts`: "export leaves child keys out". CLI: the keys list output shows the parent id in the `via` column.
- [ ] **Step 2: Run** `npx vitest run worker/test/keys.test.ts worker/test/transfer.test.ts` (+ the CLI file) → FAIL.
- [ ] **Step 3: Implement** the Interfaces above.
- [ ] **Step 4: Run** focused tests, then `npm run build && npm test`, `npm run typecheck` → pass.
- [ ] **Step 5: Commit** `feat(keys): child keys (parent and client), cascade revoke, not exported`.

### Task 3: The authorization server (`worker/src/oauth/`) and the `/mcp` challenge

**Files:**
- Create: `worker/src/oauth/metadata.ts` (both well-known documents), `worker/src/oauth/cimd.ts` (fetch + validate), `worker/src/oauth/page.ts` (HTML), `worker/src/oauth/routes.ts` (Hono app: authorize GET/POST, token), `worker/test/oauth.test.ts`
- Modify: `worker/src/index.ts` (mount `/.well-known/…` and `/oauth`), `worker/src/mcp/server.ts:~586` (401 header)

**Interfaces:**
- Consumes: `findActiveKey`, `issueChildKey` (Task 2); `oauth_codes` (Task 1).
- Produces:
  - `loadClientMetadata(clientId: string, redirectUri: string, fetcher?: typeof fetch): Promise<{ ok: true; clientName: string } | { ok: false; message: string }>` — rules from the spec's "Client ID Metadata Documents" section: https URL with a path, not an IP literal or `localhost`; fetch with `redirect: "manual"` and a 5 s timeout (AbortSignal); non-2xx, non-JSON, body over 65536 bytes → not ok; `client_id` must equal the URL; `client_name` non-empty string; `redirect_uris` must contain `redirectUri` exactly, except loopback: an entry `http://localhost/<path>` or `http://127.0.0.1/<path>` matches a request URI with the same scheme, host and path and any port.
  - Routes: `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/oauth-authorization-server` (public CORS like the API), `GET|POST /oauth/authorize`, `POST /oauth/token` (CORS; `application/x-www-form-urlencoded`).
  - Authorize behaviour, page text, headers and error routing exactly as the spec's "Authorization endpoint" section; the page shows `client_name`, the redirect host, a localhost warning line when the redirect host is a loopback address, a password field named `key`, buttons `Connect` (name `action`, value `connect`) and `Cancel` (value `cancel`); page errors are HTTP 400; headers `Cache-Control: no-store`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY`. Messages: `That key is not valid.` and `A read key cannot use MCP; use a contributor, editor or admin key.`
  - On success the code row stores the hashed code, the key's user id, `parent_key_id` = the pasted key's `parentKeyId ?? keyId`, `client_id`, `client_name`, `redirect_uri`, `code_challenge`, `expires_at` (now + 60 s); expired rows are deleted in the same batch.
  - Token behaviour exactly as the spec's "Token endpoint" section; the key comes from `issueChildKey({ parentKeyId, clientId, label: client_name })`; `null` → `invalid_grant`.
  - `/mcp`: on 401 the header is the Global Constraints value (origin from the request URL).

- [ ] **Step 1: Write failing tests** in `worker/test/oauth.test.ts` (mock outbound fetch with `vi.spyOn(globalThis, "fetch")` as `transfer.test.ts` does, serving a CIMD JSON for `https://app.example/client.json` with `redirect_uris: ["https://app.example/cb", "http://127.0.0.1/callback"]`; drive the Worker with `SELF.fetch` or the app's `fetch` as other HTTP tests do; PKCE pair computed in the test with `crypto.subtle`):
  - "discovery documents" — the three JSON bodies equal the Global Constraints values for origin `https://cms.test` (or the test origin).
  - "mcp without a key is 401 with resource_metadata; a reader key is 403".
  - "authorize GET shows the page" (200, contains `client_name` and `app.example`, the headers above); "rejects bad clients on the page" — non-https client_id, document `client_id` mismatch, redirect not listed, fetch 404, non-JSON, >64 KB → 400 page, no `Location` (Review Focus 4); "redirects request errors with iss" — `code_challenge_method=plain` → 302 to `https://app.example/cb?error=invalid_request&…&state=…&iss=…` (Review Focus 5); `resource=https://other.example/mcp` → `error=invalid_target`; "loopback redirect with any port" — `http://127.0.0.1:53111/callback` accepted.
  - "authorize POST": wrong key → 400 page with `That key is not valid.`; revoked key and removed user's key → same (Review Focus 3); reader key → the read-key message; Cancel → 302 with `error=access_denied` and `iss`; good contributor key → 302 to the redirect with `code`, the exact `state` and `iss` (use `redirect_uri=https://app.example/cb?a=1` listed in the CIMD and `state=a b&c=d`, Review Focus 2).
  - "token exchange": the code + verifier → 200 `{access_token, token_type: "Bearer"}`, `Cache-Control: no-store`; the token calls `/mcp` successfully (a JSON-RPC `tools/list` POST) with the contributor role; `listKeys` shows it with `label` = client_name, `parentKeyId` = the pasted key's id, `clientId` = the CIMD URL; reusing the code, a wrong verifier, another `redirect_uri`, another `client_id`, an expired code (clock moved 61 s) → `invalid_grant`; `grant_type=refresh_token` → `unsupported_grant_type`; missing `code_verifier` → `invalid_request`; bad `resource` → `invalid_target`; parent revoked between authorize and token → `invalid_grant`.
  - "reconnecting replaces": two full flows with the same key and client → the first token now gets 401 on `/mcp`, the second works.
- [ ] **Step 2: Run** `npx vitest run worker/test/oauth.test.ts` → FAIL.
- [ ] **Step 3: Implement** the Interfaces above (SHA-256 and random bytes via Web Crypto; base64url without padding for codes and the PKCE check).
- [ ] **Step 4: Run** `npx vitest run worker/test/oauth.test.ts worker/test/mcp.test.ts`, then `npm run build && npm test`, `npm run typecheck` → pass.
- [ ] **Step 5: Commit** `feat(oauth): CIMD authorization server for MCP; keys as tokens`.

### Task 4: Docs and the deploy/dev hint

**Files:**
- Modify: `docs/reference.md` (new section "Connect claude.ai or ChatGPT (OAuth)" next to the MCP setup; the keys section mentions child keys and the `via` column), `README.md` (one line where MCP clients are mentioned), the CLI code that prints the MCP URL after `dev` and `deploy` (find where `mcp add` / the MCP URL is printed in `cli/src/commands/`)
- Test: the CLI test that asserts the dev/deploy summary text

**Interfaces:**
- Consumes: Tasks 1-3 behaviour.
- Produces: the printed line, exactly: `claude.ai / ChatGPT: add <origin>/mcp as a custom connector and paste your key when asked.`; reference text covering: add the URL as a custom connector, choose OAuth (CIMD if asked), paste a contributor/editor/admin key, the app gets its own key named after it (`keys list` shows it with `via <parent id>`; `keys revoke` stops it; revoking the pasted key stops it too; reconnecting replaces it; it is not exported and not moved by `deploy`); a read key cannot be used.

- [ ] **Step 1: Write failing test:** the dev and deploy summary tests expect the new line.
- [ ] **Step 2: Run** the CLI test file → FAIL.
- [ ] **Step 3: Implement** the line and the docs.
- [ ] **Step 4: Run** `npm run build && npm test`, `npm run typecheck` → pass.
- [ ] **Step 5: Commit** `docs: connect claude.ai and ChatGPT with OAuth`.
