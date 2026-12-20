# femtocms 0.31.0 Log by Role and Message Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The activity log opens by role (contributors and editors read the rows of what they may read), and every write may carry a one-line `message` (the why), stored on its activity rows and on the revisions it makes, sent as the `Femtocms-Message` header, the CLI's `-m`, or the MCP `message` argument. Uploads and alt-text edits are logged. Database version 15.

**Architecture:** One validator (`worker/src/core/message.ts`), one carrier (`Ctx.message`), one writer of log rows (`callerValues` in `worker/src/core/activity.ts`) plus the three revision INSERTs. HTTP reads the header once in `callerCtx`; MCP wraps write tools in `registerWrite`, which derives a ctx per call; the CLI's `FemtoClient` adds the header. Visibility is a column filter in `listActivity` (no joins), helped by the new index `activity(collection, at)`, measured on a 50,000-row log. Migration `0013_v15.sql` adds the columns, back-fills media rows' collection (`''` for unknown), and the index.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Hono, `@modelcontextprotocol/sdk` + zod, vitest (pool-workers project for `worker/test`, node project for `cli/test`), commander.

**Spec:** `docs/superpowers/specs/2026-12-20-femtocms-0-31-0-log-message-design.md` (read the sections a task names; its quoted texts are exact copy).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/log0310` (branch `log0310`). Never merge, push, tag, publish, deploy, or touch a Cloudflare account. Never use `git stash`. Never print keys (mask with `sed -E 's/fcms_[A-Za-z0-9_-]{10,}/fcms_***/g'`).
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never silently ignore a mistaken input; refinement over compatibility (pre-1.0): no aliases, no shims, delete what becomes dead.
- User-facing texts (errors, hints, help, tool descriptions, instructions, docs sentences the spec quotes) are copied verbatim from the spec.
- `message`: optional, trimmed, one line, at most 500 characters (`.length`), never truncated; refused on reads, on writes that record nothing, and from submitter keys. Checked before any write is counted against a key's limits.
- Database version 15, migration `worker/migrations/0013_v15.sql` exactly as spec §1. The sentinel `''` is never shown (read as `null`).
- Contributors and editors never see `keyId`/`connection`, user/key/webhook/site rows, or `''` rows.
- Words: "data" not "db", "HTTP API" not REST, "database version".
- Docs (reference, README, guide), CHANGELOG, upgrade notes and version only in Task 7, except the `femtocms guide` text (Task 6).
- Run `npm run build:worker` before `npm test` or any `cli/test` file that uses the local runner (it uses the prebuilt bundle). Single test file: `npx vitest run <path>`. The full gate (Task 7 only, output redirected to a file, read the tail): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: ~26 "Network connection lost" lines and 2 `.text()` warnings.

## Review Focus

- Task 1: every activity INSERT in `worker/src` gets six caller values in the right order (grep `INSERT INTO activity`); every `entry_revisions` INSERT binds `message`.
- Task 2: the header check runs before `consumeWrites`; no `/api` write route that records something is in `NO_RECORD_WRITES`, and every route that records nothing is.
- Task 3: a contributor or editor can never get a user/key/webhook/site row, a `''` row, a `keyId` or a `connection`, through any filter combination; the rows-read numbers are real measurements on 50,000 rows.
- Task 5: every write handler uses the ctx `registerWrite` hands it (a handler that closes over the outer ctx loses the message).
- Task 6: no GET ever carries the header; import and upload-session transfer requests never carry it.

---

### Task 1: data and core carrier (migration 15, `checkMessage`, `Ctx.message`, rows and revisions)

**Spec:** §1, §3.1, §3.2, §5 (API fields only).

**Files:**
- Create: `worker/migrations/0013_v15.sql` (spec §1 verbatim)
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 15`, comment), and every list of migration files (grep `0012_v14` in `worker/`, `cli/`, config files)
- Create: `worker/src/core/message.ts` (`MESSAGE_MAX`, `checkMessage`)
- Modify: `worker/src/core/context.ts` (`Ctx.message`)
- Modify: `worker/src/core/activity.ts` (`INSERT_ACTIVITY`, `callerValues`, the `?` counts in `logRows`/`logSelect`; `ActivityItem.message` and the SELECT of `listActivity` gain `message` — visibility is Task 3)
- Modify: `worker/src/core/keys.ts` (~318, `key.connect` INSERT binds NULL message)
- Modify: `worker/src/core/revisions.ts` (two INSERTs; `RevisionSummary.message`, `RevisionRow.message`, `toSummary`), `worker/src/core/collections.ts` (~400 INSERT)
- Test: `worker/test/migrations.test.ts`, new `worker/test/message.test.ts` (validator + core storage), `worker/test/activity*.test.ts` / revisions tests as needed

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Migration" and "Message core" (for the core storage cases, build a ctx with `message` set the way existing core tests build contexts; HTTP comes in Task 2).
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/message.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §1, §3.1, §3.2. `checkMessage` is pure (no Ctx import beyond types), exported for HTTP and MCP.
- [ ] **Step 4: Run** the two files plus `worker/test/activity.test.ts worker/test/activity-entries.test.ts worker/test/activity-content.test.ts worker/test/activity-people.test.ts worker/test/revisions*.test.ts worker/test/collections.test.ts` (whichever exist) and `npm run typecheck` — expected PASS. Update tests that compare whole activity items or revision summaries to include `message: null`.
- [ ] **Step 5: Commit** `feat: database version 15 — message on activity rows and revisions, checkMessage`.

---

### Task 2: HTTP — the `Femtocms-Message` header

**Spec:** §3.3.

**Files:**
- Modify: `worker/src/http/auth.ts` (`NO_RECORD_WRITES`, header check in `callerCtx` before `consumeWrites`)
- Modify: `worker/src/core/media.ts` or wherever `pruneMedia` lives (refusal without `apply`), `worker/src/core/media-upload.ts` (`completeUpload` of an import session)
- Modify: `worker/src/index.ts` (CORS `allowHeaders`)
- Test: new `worker/test/message-http.test.ts` (or extend `worker/test/message.test.ts`)

- [ ] **Step 1: Write the failing tests:** spec §8 row "HTTP". Note: a test `Request` cannot carry characters above U+00FF in a header; use `é` (U+00E9) for the raw non-ASCII case. Assert stored rows (`GET /api/activity` as admin, or a direct D1 read) hold the decoded Japanese text.
- [ ] **Step 2: Run** the new file — expected FAIL.
- [ ] **Step 3: Implement** spec §3.3 in the listed order. The hint texts are exact.
- [ ] **Step 4: Run** the new file plus `worker/test/http.test.ts worker/test/limits*.test.ts worker/test/media*.test.ts worker/test/mcp.test.ts` (whichever exist) and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: Femtocms-Message header (percent-encoded UTF-8), refused on reads, no-record writes and submitters`.

---

### Task 3: the log opens by role; media rows record their collection; measured

**Spec:** §2 (all), §1 (empty `collection` filter).

**Files:**
- Modify: `worker/src/core/activity.ts` (`listActivity`: `assertStaff`, the non-manager filter, `NULLIF`, `message`; refusal of an empty `collection` filter)
- Modify: every media log site of spec §2.3: `worker/src/core/media.ts` (copy ~211, update ~309), `worker/src/core/media-versions.ts` (~102), `worker/src/core/trash.ts` (~61, ~290, ~687, ~749, and prune's trash rows)
- Modify: `worker/src/http/routes.ts` only if the activity route itself checks the role
- Test: `worker/test/activity.test.ts` (or a new `worker/test/activity-roles.test.ts`), `worker/test/activity-content.test.ts` (media collection), `worker/test/query-plans.test.ts`, `worker/test/rows-read.test.ts`

- [ ] **Step 1: Write the failing tests:** spec §8 rows "Visibility", "Media collection" (all but `media.upload`, which is Task 4) and "Perf".
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §2.2 and §2.3. Then measure spec §2.4's four cases on 50,000 rows and pick the fix by the numbers (planner, forced plan, or bounded `UNION ALL` per scope value). If the scope filter needs a different index than `activity_collection(collection, at)`, change `0013_v15.sql` and the migration test in this task, and say so in the report.
- [ ] **Step 4: Run** the activity, media, trash, query-plans and rows-read test files and `npm run typecheck` — expected PASS. Report the measured rows read for each case before and after the fix.
- [ ] **Step 5: Commit** `feat: the activity log opens by role; media rows record their collection`.

---

### Task 4: uploads and alt-text edits are logged

**Spec:** §4, §2.3.

**Files:**
- Modify: `worker/src/core/activity.ts` (`ACTIONS` gains `media.upload`)
- Modify: `worker/src/core/media.ts` (`insertMediaRows` log row; `updateMedia` alt detail)
- Test: `worker/test/activity-content.test.ts` (or the media activity test file), `worker/test/mcp.test.ts` for `upload_media`

- [ ] **Step 1: Write the failing tests:** spec §8 row "Uploads and alt" (and the message is stored on a `media.upload` row sent with the header).
- [ ] **Step 2: Run** them — expected FAIL.
- [ ] **Step 3: Implement** spec §4. A deduped upload and a same-text alt edit log nothing.
- [ ] **Step 4: Run** the media, activity, upload-session and form-upload test files and `npm run typecheck` — expected PASS. Fix tests that counted activity rows and now see `media.upload` rows (count what they meant to count; do not weaken the assertion).
- [ ] **Step 5: Commit** `feat: log media uploads and alt-text edits`.

---

### Task 5: MCP — `message` on write tools, `list_activity` for all staff, instructions

**Spec:** §3.4.

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerWrite`, `MESSAGE_ARG`, 24 write registrations, `list_activity` registration and description, `MESSAGE_NOTE`, `ACTIVITY_NOTE` placement, contributor/editor capability line)
- Test: `worker/test/mcp.test.ts` (and its instructions snapshot)

- [ ] **Step 1: Write the failing tests:** spec §8 row "MCP".
- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** spec §3.4. Handlers take `(args, ctx)` from `registerWrite`; people tools pass their `viaMcp` ctx to `registerWrite`. Keep `counted` inside handlers so the message check precedes it.
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts` plus any other test file that builds the MCP server (grep `buildMcpServer\|/mcp` in `worker/test`) and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: MCP write tools take message; list_activity for all staff`.

---

### Task 6: CLI — `-m/--message`, columns, guide lines

**Spec:** §3.5, §5, §6 (`femtocms guide` row only).

**Files:**
- Modify: `cli/src/client.ts` (message in the constructor options, header on non-GET, `RequestOptions.message`)
- Modify: `cli/src/commands/admin.ts` (`clientFor` passes `--message`; keys create/revoke, import), `cli/src/commands/content.ts` (entries, collections, media, trash write commands; `messageOption`), `cli/src/commands/users.ts`, `cli/src/commands/webhook.ts`, `cli/src/media-upload.ts` (opt-outs), `cli/src/commands/activity.ts` (columns, description, item type), the `entries revisions` table, `cli/src/commands/guide.ts`
- Test: `cli/test/*.test.ts` that cover client, commands, activity, guide (grep), plus new cases

- [ ] **Step 1: Write the failing tests:** spec §8 row "CLI" with a fake fetch that records methods, paths and headers (`Femtocms-Message` equals `encodeURIComponent` of the given text).
- [ ] **Step 2: Run** the CLI test files — expected FAIL.
- [ ] **Step 3: Implement** spec §3.5 and §5. Every write command of spec §3.5 gets `messageOption`; list in the report any command added beyond the spec list or found missing.
- [ ] **Step 4: Run** `npm run build:worker` then the CLI test files and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: CLI -m/--message on write commands; message in activity and revisions tables`.

---

### Task 7: docs, changelog, upgrade notes, version, full gate

**Spec:** §6, §7.

**Files:**
- Modify: `docs/reference.md`, `README.md` per spec §6
- Modify: `CHANGELOG.md` (new top section `## 0.31.0 (2026-12-20)`), `cli/assets/upgrade-notes.json` (four 0.31.0 notes, texts identical to the CHANGELOG `### Action needed` bullets, `render: false`, `php: false`)
- Modify: `package.json`, `package-lock.json` (0.31.0 in root `version` and `packages[""].version`), the version test in `cli/test/deploy.test.ts` (grep `0.30.0` in tests)

- [ ] **Step 1: Docs** per spec §6. Read the final code of Tasks 1-6 (`git log` on the branch, their reports) so every sentence is true of it, including the chosen §2.4 fix and the CLI command list. Keep every link target valid.
- [ ] **Step 2: CHANGELOG and notes.** Changed / Added / Decisions per spec §6, then the four action-needed texts of spec §7 verbatim in both files, then the line `Run \`femtocms upgrade\`: the database version goes from 14 to 15.` after the bullets.
- [ ] **Step 3: Version** 0.31.0 in package.json, package-lock.json and the version test.
- [ ] **Step 4: Run** `npx vitest run cli/test/upgrade-notes.test.ts cli/test/deploy.test.ts`, then the full gate redirected to a log file: `(npm run build:worker && npm run typecheck && npm test && npm run build) > <log> 2>&1`; read the tail; expected all green (report the test count).
- [ ] **Step 5: Commit** `docs: 0.31.0 changelog, upgrade notes, reference; version 0.31.0`.
