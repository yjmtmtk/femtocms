# femtocms 0.32.0 Key Where Rules and CLI Profile Headers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A key may carry a where rule (IP ranges from `CF-Connecting-IP`, host names from the request URL); a key used from elsewhere is refused with `403 key_where`, recorded at most hourly. Keys with a rule make only keys as narrow or narrower. `PATCH /api/keys/:id` / `keys update` change the rule. The CLI profile carries extra headers (an Access service token) sent only to its own site. `deploy` keeps a profile's custom URL and headers and stops on `key_where` unless `--new-owner-key`. Database version 16.

**Architecture:** One pure module (`worker/src/core/where.ts`: parse, `fromRequest`, `allows`, `within`). The key lookup (`keyStatement`) reads the rule that applies (the parent's for a connection key) and `refused_at`; one helper `assertKeyPlace` runs after the expiry check on every path that takes a key (`callerCtx`, `keyCaller`, OAuth authorize) and schedules the refusal record through `waitUntil`. One helper `whereForNewKey` enforces "never wider" for create, invite and import. On the CLI, one checker (`cli/src/headers.ts`) for headers from `--header`, `FEMTOCMS_HEADERS` and the config file, and `FemtoClient` sends them.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Hono, `@modelcontextprotocol/sdk` + zod, vitest (pool-workers project for `worker/test`, node project for `cli/test`), commander.

**Spec:** `docs/superpowers/specs/2026-12-20-femtocms-0-32-0-key-where-design.md` (read the sections a task names; its quoted texts are exact copy).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/where0320` (branch `where0320`). Never merge, push, tag, publish, deploy, or touch a Cloudflare account. Never use `git stash`. Never print keys (mask with `sed -E 's/fcms_[A-Za-z0-9_-]{10,}/fcms_***/g'`) or header values.
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never silently ignore a mistaken input; refinement over compatibility (pre-1.0): no aliases, no shims, delete what becomes dead.
- User-facing texts (errors, hints, help, tool descriptions, instructions, docs sentences the spec quotes) are copied verbatim from the spec.
- No `Femtocms-Key` header anywhere: keys travel in `Authorization: Bearer` only. CORS `allowHeaders` does not change.
- The `key_where` hint never contains an allowed value of the rule, only the kinds and the caller's own IP and host.
- The place check runs after the expiry check and before `touchKey`, the message check and `consumeWrites` (a refusal uses no write limit and touches nothing). A missing or unreadable `CF-Connecting-IP` fails an ip rule closed. `CF-Connecting-IPv6` is never read.
- A connection (OAuth child) key stores `where_rule` NULL and always uses its parent's rule, read at each request.
- A new or imported key is never wider than the caller's rule (`within`); refused, never narrowed silently.
- Refusal records: through `waitUntil` only, never awaited, skipped (no statement) when `refused_at` is under an hour old; at most one `key.refuse` row per key per hour.
- Profile header values are never printed, logged or put in an error message; headers go only to the profile's own origin.
- Database version 16, migration `worker/migrations/0014_v16.sql` exactly as spec §1.
- Words: "data" not "db", "HTTP API" not REST, "database version".
- Docs (reference, README), CHANGELOG, upgrade notes and version only in Task 7.
- Run `npm run build:worker` before `npm test` or any `cli/test` file that uses the local runner (it uses the prebuilt bundle). Single test file: `npx vitest run <path>`. The full gate (Task 7 only, output redirected to a file, read the tail): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: ~26 "Network connection lost" lines and workerd warnings from raw non-ASCII header tests.

## Review Focus

- Task 1: IPv6 canonical text (RFC 5952), CIDR containment with bigint masks, the Workers-egress refusal, every issue collected; no Ctx/D1 import.
- Task 2: every path that accepts a key (`callerCtx`, `keyCaller`, OAuth authorize) runs the place check in the stated order; no place reads `CF-Connecting-IPv6`; the record cannot become one write per refused request.
- Task 3: no path (create, invite, `PATCH`, `replace`) can produce a key wider than the caller's rule; the self-lockout check covers the caller's own root key from a connection key too; nothing is written before a refusal in `inviteUser`.
- Task 5: no header value reaches stdout, stderr, an error or another origin; every `new FemtoClient` built from a profile passes its headers.
- Task 6: deploy never registers a new owner key on `key_where` without `--new-owner-key`; the old-Worker guard revokes the key before it throws.

---

### Task 1: the rule module `where.ts`

**Spec:** §2 (all).

**Files:**
- Create: `worker/src/core/where.ts` (the exports of spec §2: `WhereRule`, `From`, `WHERE_MAX`, `WORKERS_EGRESS`, `parseWhere`, `fromRequest`, `allows`, `within`, `whereKinds`)
- Test: `worker/test/where.test.ts`

- [ ] **Step 1: Write the failing tests:** spec §8 row "`where.ts` unit". Assert issue paths and exact messages.
- [ ] **Step 2: Run** `npx vitest run worker/test/where.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §2. Addresses as `{ v: 4 | 6; n: bigint }`; a range as address + prefix; containment by masking. `parseWhere` throws `invalid(issues, "Invalid where")` (`worker/src/core/errors.ts`) once with every issue. Pure: imports only from `./errors` (and `./ids` `isObject` if useful).
- [ ] **Step 4: Run** the test file and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: where rules — parse IP ranges and host names, allows, within`.

---

### Task 2: database version 16 and the place check on every key

**Spec:** §1, §3 (all), §4.3 (`KeyInfo.where`/`refusedAt` only), §7.

**Files:**
- Create: `worker/migrations/0014_v16.sql` (spec §1 verbatim)
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 16`, comment) and every list of migration files (grep `0013_v15` in `worker/`, `cli/`)
- Modify: `worker/src/core/errors.ts` (`key_where` → 403)
- Modify: `worker/src/core/context.ts` (`CallerKey.where`, `Ctx.from`)
- Modify: `worker/src/core/keys.ts` (`keyStatement`, `ActiveKeyRow`, `callerFromKeyRow`, `assertKeyPlace`, the refusal record, `findActiveKey` gains `where`/`refusedAt`; `KeyInfo.where`/`refusedAt`, `SELECT` with `LEFT JOIN keys p`, `toInfo`, `createKey`'s literal answer with `where: null, refusedAt: null` for now)
- Modify: `worker/src/core/activity.ts` (`ACTIONS` gains `key.update`, `key.refuse`; the key-row comment)
- Modify: `worker/src/http/auth.ts` (`keyCtx` sets `key.where` and `from`; `callerCtx` order; public ctx `from`; `keyCaller` signature gains the IP header and URL)
- Modify: `worker/src/index.ts` (the `/media` call to `keyCaller`)
- Modify: `worker/src/oauth/routes.ts` (authorize: place check after expiry, consent error, record)
- Test: `worker/test/migrations.test.ts`, `cli/test/local-runner.test.ts` (migration list), new `worker/test/key-where.test.ts` (enforcement and record; set `where_rule` directly in D1 for now — Task 3 adds the API)

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Migration", "Enforcement" and "Refusal record". For `waitUntil`, follow how existing tests observe `touchKey` (grep `last_used_at` / `waitUntil` in `worker/test`); if `app.request` has no execution context, pass one (`app.request(url, init, env, executionCtx)`) and await its promises.
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/key-where.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §1, §3. `assertKeyPlace(db, caller, from, waitUntil)` lives in `keys.ts`; it builds the `key_where` error with spec §3.2's texts and schedules spec §3.3's batch. `fromRequest` comes from Task 1. `keyCaller` treats `key_where` like `key_expired` (null) after recording.
- [ ] **Step 4: Run** the two files plus `worker/test/auth*.test.ts worker/test/keys*.test.ts worker/test/oauth*.test.ts worker/test/media*.test.ts worker/test/limits*.test.ts worker/test/activity*.test.ts worker/test/mcp.test.ts` (whichever exist) and `npm run typecheck` — expected PASS. Update tests that compare whole `KeyInfo`s to include `where: null, refusedAt: null`.
- [ ] **Step 5: Commit** `feat: database version 16 — a key's where rule is checked on every use (key_where), refusals recorded hourly`.

---

### Task 3: making and changing keys within the caller's rule

**Spec:** §4 (all).

**Files:**
- Modify: `worker/src/core/keys.ts` (`whereForNewKey`, `createKey` `where` + self-lockout + `key.create` detail, `updateKeyWhere`, `assertOwnerKeyAccess` message)
- Modify: `worker/src/core/invite.ts` (`where` input, checked before `addUser`)
- Modify: `worker/src/http/routes.ts` (`POST /users/:user/keys` takes `where` and refuses unknown properties; new `PATCH /keys/:id`)
- Modify: `worker/src/mcp/server.ts` (`invite_user` `where` strict object and description; the people-note sentence)
- Test: `worker/test/key-where.test.ts` (or a new `worker/test/key-where-manage.test.ts`), `worker/test/mcp.test.ts` (instructions snapshot / invite), tests that assert the old owner-key message

- [ ] **Step 1: Write the failing tests:** spec §8 row "Keys". Restricted callers: give the calling key a rule (via `PATCH` from the owner, or D1) and send `CF-Connecting-IP`/a host the rule allows.
- [ ] **Step 2: Run** the new/changed test files — expected FAIL.
- [ ] **Step 3: Implement** spec §4 in the order of its tables. `updateKeyWhere` is one batch (conditional UPDATE + guarded `key.update` row via `logSelect`); a 0-change write re-reads the key and answers by spec §4.4's table.
- [ ] **Step 4: Run** the key, invite, MCP, users and activity test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: keys with a where rule make only narrower keys; PATCH /api/keys/:id changes the rule; invite_user where`.

---

### Task 4: export and import carry the rule

**Spec:** §5.

**Files:**
- Modify: `worker/src/core/transfer.ts` (`ExportKey.where`, export mapping, import parse with `parseWhere(raw.where, \`keys[${i}].where\`)` through the existing `collect`, the restricted-importer check, the INSERT column)
- Test: the transfer/export/import test files (grep `ExportKey\|/api/export` in `worker/test`)

- [ ] **Step 1: Write the failing tests:** spec §8 row "Transfer".
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §5. The restricted-importer check uses `within` against `ctx.key?.where` for keys with `revokedAt` null.
- [ ] **Step 4: Run** the transfer test files (and `cli/test` files that compare export files, if any) and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: export and import carry a key's where rule`.

---

### Task 5: CLI profile headers

**Spec:** §6.2, §6.3.

**Files:**
- Create: `cli/src/headers.ts` (`checkHeaders`, `parseHeaderFlag`, the reserved list, the texts of spec §6.2)
- Modify: `cli/src/config.ts` (`Profile.headers`; `resolveProfile` reads `FEMTOCMS_HEADERS` and checks profile headers)
- Modify: `cli/src/client.ts` (constructor takes `headers`; sent on every request; `authorizationFor` becomes a same-origin helper that returns the download headers — with Authorization for a private file, headers only for a public one)
- Modify: `cli/src/commands/admin.ts` (`login --header`, the `/api/me` check with headers, keeping `site` per spec, output names only; export downloads)
- Modify: every `new FemtoClient(...)` built from a profile or connection (grep in `cli/src`: `deploy.ts`, `deploy-local.ts`, `site/attach.ts`, `php.ts`, `webhook.ts`, others found), `cli/src/deploy/upgrade-notes.ts` `productionVersion` (headers), the upgrade path that calls it
- Test: `cli/test/headers.test.ts` (new), `cli/test/config*.test.ts`, `cli/test/client*.test.ts`, the login and export tests (grep)

- [ ] **Step 1: Write the failing tests:** spec §8 row "CLI", the header parts (everything but keys and deploy). Every error test also asserts the secret value is absent from the message.
- [ ] **Step 2: Run** the CLI test files — expected FAIL.
- [ ] **Step 3: Implement** spec §6.2. List in the report every `FemtoClient` construction and raw `fetch` to a site URL in `cli/src`, and whether it now carries the headers (and why not, for `waitForVersion` and any other).
- [ ] **Step 4: Run** `npm run build:worker`, then the CLI test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: CLI profile headers (login --header, FEMTOCMS_HEADERS), sent only to the profile's site`.

---

### Task 6: CLI keys and deploy

**Spec:** §6.1, §6.4.

**Files:**
- Modify: `cli/src/commands/admin.ts` (`keys create --ip/--host`, old-Worker guard incl. `--invite`, new `keys update`, list columns, `KeyInfo` type)
- Modify: `cli/src/commands/deploy.ts` (`provision` keeps a non-workers.dev URL and headers, `savedKeyWorks` with headers and the `key_where` stop, `--new-owner-key` option through `runDeploy` to `provision`)
- Test: the keys CLI tests and `cli/test/deploy.test.ts` (grep `savedKeyWorks\|Creating the owner key`)

- [ ] **Step 1: Write the failing tests:** spec §8 row "CLI", the keys and deploy parts, with a fake fetch.
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §6.1 and §6.4. `savedKeyWorks` distinguishes `ApiError` code `key_where` from other 401/403.
- [ ] **Step 4: Run** `npm run build:worker`, then the CLI test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: CLI keys --ip/--host, keys update, where/refused columns; deploy keeps a profile's URL and headers, stops on key_where`.

---

### Task 7: docs, changelog, upgrade notes, version, full gate

**Spec:** §7, §9, §10 (for the reference's wording only).

**Files:**
- Modify: `docs/reference.md`, `README.md` per spec §9
- Modify: `CHANGELOG.md` (new top section `## 0.32.0 (2026-12-20)`), `cli/assets/upgrade-notes.json` (four 0.32.0 notes, texts identical to the CHANGELOG `### Action needed` bullets, `render: false`, `php: false`)
- Modify: `package.json`, `package-lock.json` (0.32.0 in root `version` and `packages[""].version`), the version test (grep `0.31.0` in tests)

- [ ] **Step 1: Docs** per spec §9. Read the final code of Tasks 1-6 (`git log` on the branch) so every sentence is true of it. Keep every link target valid.
- [ ] **Step 2: CHANGELOG and notes** per spec §9: Changed / Added / Decisions, the four action-needed texts verbatim in both files, then the database line.
- [ ] **Step 3: Version** 0.32.0 in package.json, package-lock.json and the version test.
- [ ] **Step 4: Run** `npx vitest run cli/test/upgrade-notes.test.ts cli/test/deploy.test.ts`, then the full gate redirected to a log file: `(npm run build:worker && npm run typecheck && npm test && npm run build) > <log> 2>&1`; read the tail; expected all green (report the test count).
- [ ] **Step 5: Commit** `docs: 0.32.0 changelog, upgrade notes, reference; version 0.32.0`.
