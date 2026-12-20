# femtocms 0.33.0 Invitation Tickets and Own Keys Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An invitation holds a one-time ticket (`fcmsi_…`, a pending `keys` row, 7 days) that is exchanged once for a key (`POST /api/keys/redeem`, `femtocms login --key fcmsi_…`, the OAuth page's show-once page). Anyone but a submitter rotates their own key (`--revoke-children`), lists and revokes their own keys; contributors and up make own child keys that share the parent's limits and may narrow its where rule. Only root keys manage own keys. The OAuth page refuses child keys. CLI, HTTP API and MCP (`rotate_key`, `create_child_key`, `list_keys`, `revoke_key`) share one rule set. Database version 17.

**Architecture:** All rules live in `worker/src/core/keys.ts` (`createKey` with `invitation`, `redeemInvitation`, `requireOwnKeyCaller`, `rotateKey`, `listOwnKeys`/`revokeOwnKey`, `createChildKey`); HTTP routes, MCP tools and the OAuth page only call them. Exchange and rotation are guarded in-place UPDATEs, so ids, children and counters never move. A child's own where rule rides beside the parent's (`ownWhere`) and `assertKeyPlace` checks both. The CLI never prints a new key: it saves it in the profile, or refuses.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Hono, `@modelcontextprotocol/sdk` + zod, vitest (pool-workers project for `worker/test`, node project for `cli/test`), commander.

**Spec:** `docs/superpowers/specs/2026-12-20-femtocms-0-33-0-own-keys-design.md` (read the sections a task names; its quoted texts are exact copy).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/keys0330` (branch `keys0330`). Never merge, push, tag, publish, deploy, or touch a Cloudflare account. Never use `git stash`. Never print keys or tickets (mask with `sed -E 's/fcms(i)?_[A-Za-z0-9_-]{10,}/fcms_***/g'`).
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never silently ignore a mistaken input; refinement over compatibility (pre-1.0): no aliases, no shims, delete what becomes dead.
- User-facing texts (errors, hints, help, tool descriptions, instructions, page texts, the note) are copied verbatim from the spec.
- No path may produce a key wider than the key that made it: a child ends no later than its parent, shares its limits, and is held to the parent's live rule and its own; rotation and exchange keep the row's expiry, limits and rule.
- A ticket never authenticates (refused in `bearerHash` before D1, and `ticket_until IS NULL` in every key lookup). It is exchanged at most once (one guarded UPDATE); a second exchange is `409` plus at most one `key.reuse` row per key per hour, and revokes nothing.
- Own-key operations (rotate, own child, own list, own revoke) run `requireOwnKeyCaller` first and skip `requireManager`/`requireUnrestrictedKey`; every other key operation keeps both.
- A new key or ticket is never logged, never in an activity detail, never in an error; the CLI never prints a key it did not create on screen for the person to copy (`keys create` without `--invite` and `keys create --child` print once, as today; `login` and `keys rotate` never print).
- MCP key tools act on the caller's own keys only, for every MCP role, through the same core functions as the HTTP API; the tools/list cache key `[role, scoped, caps]` stays complete and `worker/test/mcp-tool-list.test.ts` stays green.
- Database version 17, migration `worker/migrations/0015_v17.sql` exactly as spec §1.
- Words: "data" not "db", "HTTP API" not REST, "database version".
- Docs (reference, README), CHANGELOG, upgrade notes and version only in Task 8.
- Run `npm run build:worker` before `npm test` or any `cli/test` file that uses the local runner (it uses the prebuilt bundle). Single test file: `npx vitest run <path>`. The full gate (Task 8 only, output redirected to a file, read the tail): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: ~26 "Network connection lost" lines and workerd warnings from raw non-ASCII header tests.

## Review Focus

- Task 1: a pending row can never authenticate or be exported; the owner, readers and submitters are refused before any write; the answer to an invitation never holds a key.
- Task 2: exactly one exchange under races (guarded UPDATE, re-read on 0 changes); the where check happens before the UPDATE; `key.reuse` is bounded hourly; no key or ticket in logs or details.
- Task 3: only root keys of non-submitters reach rotate/own list/own revoke; rotation is guarded by the old hash; `revokeChildren` revokes only when the rotation happened; a non-manager can never read or revoke another user's key (404/403, no name leak); the owner's last-open-key guard still holds on the own path.
- Task 4: a child can never outlive its parent, escape its parent's limits, or be wider than its parent's rule; both rules are enforced on every path that takes a key (`callerCtx`, `keyCaller`, OAuth); `whereForNewKey` never copies a rule wider than either.
- Task 5: the OAuth page shows a new key only on the show-once page with `no-store`; child keys are refused; the code is always tied to the pasted root key.
- Task 6: the four tools call the same core functions with the session ctx (no `viaMcp` widening); tool texts do not depend on anything outside the cache key.
- Task 7: no key reaches stdout/stderr/JSON in `login` and `keys rotate`; the config is proven writable before the server call; env/local connections refuse before any request.

---

### Task 1: database version 17 and invitation tickets that never authenticate

**Spec:** §1, §2.1, §2.2, §2.3, §2.4, §2.6 (the `ACTIONS` list only).

**Files:**
- Create: `worker/migrations/0015_v17.sql` (spec §1 verbatim)
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 17`, comment) and every list of migration files (grep `0014_v16` in `worker/`, `cli/`)
- Modify: `worker/src/core/key-format.ts` (`TICKET_RE`, `INVITATION_DAYS`, `generateTicket`, one shared secret generator)
- Modify: `worker/src/core/keys.ts` (`createKey` `invitation`, the shared not-invitable helper, `KeyInfo.invitation` + `SELECT`/`toInfo`/`createKey`'s literal answer, `bearerHash` ticket refusal, `ticket_until IS NULL` in `keyStatement` and `issueChildKey`)
- Modify: `worker/src/core/invite.ts` (use the shared reader/submitter helper; still makes a plain key until Task 2)
- Modify: `worker/src/core/transfer.ts` (export skips pending rows; confirm the mapping leaves ticket columns out)
- Modify: `worker/src/core/activity.ts` (`ACTIONS` gains `key.redeem`, `key.reuse`, `key.rotate`; the comments listing key actions)
- Modify: `worker/src/http/routes.ts` (`POST /users/:user/keys` takes `invitation`)
- Test: `worker/test/migrations.test.ts`, `cli/test/local-runner.test.ts` (migration list), a new `worker/test/invitations.test.ts`, tests comparing whole `KeyInfo`s (add `invitation: null`)

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Migration" and "Tickets". For "no D1 call", follow how `key-where.test.ts`/`keys.test.ts` assert the malformed-bearer path.
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/invitations.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §1, §2.1-§2.4. The invitation answer type is `{ invitation: string; info: KeyInfo }`; give `createKey` an overload or a union return so callers that need `key` keep a precise type.
- [ ] **Step 4: Run** the two files plus `worker/test/keys.test.ts worker/test/invite.test.ts worker/test/key-where*.test.ts worker/test/transfer.test.ts worker/test/users.test.ts worker/test/activity*.test.ts worker/test/mcp.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: database version 17 — invitation tickets (fcmsi_) as pending key rows that never authenticate`.

---

### Task 2: exchanging an invitation, the new note, invite_user

**Spec:** §2.5, §2.6, §2.7, §2.8, and §6.3's `--invite` bullet and `--invite` help text.

**Files:**
- Modify: `worker/src/core/keys.ts` (`redeemInvitation`, the `key.redeem` and `key.reuse` statements)
- Modify: `worker/src/http/routes.ts` (`POST /keys/redeem`, registered so `/keys/:id` routes never catch it), `worker/src/http/auth.ts` (`NO_RECORD_WRITES` entry)
- Modify: `worker/src/core/handover.ts` (`HandoverInput.invitation`/`until`, `KEY_STORAGE_LINE`, the note), `worker/src/core/invite.ts` (`createKey` with `invitation: true`, the note from the ticket)
- Modify: `cli/src/commands/admin.ts` (`keysCreate --invite` sends `invitation: true` and builds the note from the ticket; `KeysCreateResult`; the `--invite` help; the `KeyInfo` type gains `invitation`)
- Modify: `worker/src/mcp/server.ts` (`PEOPLE_NOTE`, `invite_user` and `remove_user` description sentences)
- Test: `worker/test/invitations.test.ts` (redeem), `worker/test/invite.test.ts`, `cli/test/handover.test.ts`, `worker/test/mcp.test.ts` (instructions/invite texts), the CLI tests of `keys create --invite` (grep `invite` in `cli/test`)

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Redeem" and "Note", and the invite/MCP text changes. For the race, start two `app.request` exchanges with `Promise.all` and assert one `201` and one `409`.
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §2.5-§2.8. The reuse record and the redeem batch go through `INSERT_ACTIVITY ... SELECT ... FROM keys k JOIN users u` like `key.connect` in `issueChildKey`, plus `retention`.
- [ ] **Step 4: Run** the files above plus `worker/test/keys.test.ts worker/test/message-http.test.ts worker/test/activity*.test.ts`, `npm run build:worker`, the CLI files above and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: POST /api/keys/redeem exchanges an invitation once; the note carries the ticket; invite_user returns it`.

---

### Task 3: own keys — the root-key rule, rotation, own list and revoke

**Spec:** §3.1, §3.2, §3.3, §3.4, §3.7.

**Files:**
- Modify: `worker/src/core/context.ts` (`CallerKey.hash?`)
- Modify: `worker/src/http/auth.ts` (`keyCtx` sets `hash` in `callerCtx` and `keyCaller`)
- Modify: `worker/src/core/keys.ts` (`requireOwnKeyCaller`, `rotateKey`, `listOwnKeys`, `revokeOwnKey`, the revoke batch factored out, `listKeys`/`revokeKey` dispatch)
- Modify: `worker/src/http/routes.ts` (`POST /keys/rotate`; the section comment on who uses the key routes)
- Test: a new `worker/test/own-keys.test.ts`; update tests that asserted `403` for non-managers on `GET /api/keys` / `DELETE /api/keys/:id`

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Rotate" (without own child keys: make an app key through the OAuth token path or insert a child row directly; Task 4 adds own children) and "Own list / revoke".
- [ ] **Step 2: Run** `npx vitest run worker/test/own-keys.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §3.1-§3.4. Concurrent rotations: two requests with the same key through `Promise.all` — one `200`, one `409`.
- [ ] **Step 4: Run** it plus `worker/test/keys.test.ts worker/test/key-where*.test.ts worker/test/limits.test.ts worker/test/oauth.test.ts worker/test/users.test.ts worker/test/activity*.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: keys rotate (POST /api/keys/rotate, revokeChildren); everyone but submitters lists and revokes their own keys; only root keys manage own keys`.

---

### Task 4: own child keys and the child's own where rule

**Spec:** §3.5, §3.6.

**Files:**
- Modify: `worker/src/core/keys.ts` (`createChildKey`, `keyStatement` `own_where`, `Caller.ownWhere`, `findActiveKey.ownWhere`, `assertKeyPlace` both rules, `whereForNewKey`/`assertWithinCaller` both rules, `KeyInfo.where` = own rule and the `SELECT` without the parent join, `updateKeyWhere` own-child text)
- Modify: `worker/src/core/context.ts` (`CallerKey.ownWhere?`), `worker/src/http/auth.ts` (`keyCtx` passes it), `worker/src/oauth/routes.ts` (the place check passes `ownWhere`, nothing else yet)
- Modify: `worker/src/http/routes.ts` (`POST /keys`)
- Test: `worker/test/own-keys.test.ts` (child rows), `worker/test/key-where.test.ts` / `key-where-manage.test.ts` (both rules; app keys' `KeyInfo.where` is now `null`)

- [ ] **Step 1: Write the failing tests:** spec §8 row "Child keys", plus the rotate cases that need an own child (a child cannot rotate; `revokeChildren` revokes own children).
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §3.5-§3.6.
- [ ] **Step 4: Run** the key, key-where, limits, oauth, media, activity and MCP test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: own child keys (POST /api/keys): parent's limits, no later expiry, an own narrower where rule checked with the parent's`.

---

### Task 5: the OAuth page takes invitations and refuses child keys

**Spec:** §4.

**Files:**
- Modify: `worker/src/oauth/routes.ts` (ticket branch, child refusal, code parent = pasted key)
- Modify: `worker/src/oauth/page.ts` (`renderKeyPage`, label text, CSS for `input[type=text]`)
- Test: `worker/test/oauth.test.ts`

- [ ] **Step 1: Write the failing tests:** spec §8 row "OAuth".
- [ ] **Step 2: Run** `npx vitest run worker/test/oauth.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §4. The public ctx for `redeemInvitation` is `{ ...createCtx(c.env, origin, "public"), from: fromRequest(...) }`.
- [ ] **Step 4: Run** it plus `worker/test/invitations.test.ts worker/test/own-keys.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: the OAuth page exchanges an invitation and shows the key once; it refuses child keys`.

---

### Task 6: MCP key tools and KEYS_NOTE

**Spec:** §5.

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerKeyTools`, `KEYS_NOTE` from `KEY_STORAGE_LINE`, the "You can" line, the admin line, the `buildMcpServer` comment)
- Test: `worker/test/mcp.test.ts` (or a new `worker/test/mcp-keys.test.ts`), `worker/test/mcp-tool-list.test.ts` stays green unchanged unless a count it asserts must grow

- [ ] **Step 1: Write the failing tests:** spec §8 row "MCP". A root-key MCP session is a request to `/mcp` with that key as the bearer; an app-key session uses a key from the OAuth token path or a child row.
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §5. Every write tool uses `registerWrite` + `counted(ctx, 1, …)`; `list_keys` uses `server.registerTool` with `READ`.
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts worker/test/mcp-tool-list.test.ts` (and the new file) and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: MCP rotate_key, create_child_key, list_keys and revoke_key on your own keys; KEYS_NOTE in every role's instructions`.

---

### Task 7: CLI — login with an invitation, keys rotate, keys create --child and --invite

**Spec:** §6 (`--invite` was done in Task 2).

**Files:**
- Modify: `cli/src/client.ts` (`key: string | null`)
- Modify: `cli/src/commands/admin.ts` (`login` ticket path, `keysCreate` `--child`, `keysRotate` + command, list columns, help texts)
- Test: `cli/test/commands.test.ts` (or the files that test `login` and `keys` today: grep `keysCreate\|"login"`), `cli/test/client*.test.ts`

- [ ] **Step 1: Write the failing tests:** spec §8 row "CLI", with a fake fetch and a temporary config dir (as the existing login tests do). Every test that sees a key or ticket asserts it is absent from stdout, stderr and `--json` where the spec says so.
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §6.
- [ ] **Step 4: Run** `npm run build:worker`, then the CLI test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: CLI login --key fcmsi_ exchanges and saves; keys rotate saves the new key; keys create --child; --invite prints a one-time invitation`.

---

### Task 8: docs, changelog, upgrade notes, version, full gate

**Spec:** §7 (and the rest for the reference's wording).

**Files:**
- Modify: `docs/reference.md`, `README.md` per spec §7.1
- Modify: `CHANGELOG.md` (new top section `## 0.33.0 (2026-12-20)`), `cli/assets/upgrade-notes.json` (five 0.33.0 notes, texts identical to the CHANGELOG `### Action needed` bullets, `render: false`, `php: false`)
- Modify: `package.json`, `package-lock.json` (0.33.0), the version test (grep `0.32.1` in tests)

- [ ] **Step 1: Docs** per spec §7.1. Read the final code of Tasks 1-7 (`git log` on the branch) so every sentence is true of it. Keep every link target valid.
- [ ] **Step 2: CHANGELOG and notes** per spec §7.2-§7.3.
- [ ] **Step 3: Version** 0.33.0.
- [ ] **Step 4: Run** `npx vitest run cli/test/upgrade-notes.test.ts`, then the full gate redirected to a log file: `(npm run build:worker && npm run typecheck && npm test && npm run build) > <log> 2>&1`; read the tail; expected all green (report the test count).
- [ ] **Step 5: Commit** `docs: 0.33.0 changelog, upgrade notes, reference; version 0.33.0`.
