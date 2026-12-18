# Roles as a firm fence (0.25.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keys get an expiry and up to three write limits (per minute, hour, day, month or year); users get a scope (a list of collections); a new `submitter` role creates drafts in its scope and reads nothing a visitor cannot.

**Architecture:** Schema 12 adds `users.collections`, `keys.expires_at`, `keys.limits` and a `key_counts` table. The caller (`Ctx`) carries the user's scope and the key's expiry, limits and root key id. One helper module (`core/scope.ts`) decides, per collection, the role a caller reads as (`roleIn`) and whether it may write there (`assertInScope`); one module (`core/limits.ts`) parses limits, finds UTC windows and consumes writes. Writes are counted at the transports (HTTP `callerCtx`, MCP tool handlers), not in each core function.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), vitest with `@cloudflare/vitest-pool-workers`, MCP SDK with zod, commander CLI.

**Spec:** `docs/superpowers/specs/2026-12-18-femtocms-0-25-0-role-fence-design.md` (read it first; its "Calls made after the builder check" section is binding).

## Global Constraints

- Role names: `admin`, `manager`, `editor`, `contributor`, `reader`, `submitter`. `submitter` sits beside `reader`: `isStaff`, `canPublish`, `canManagePeople` stay false for it.
- Roles that may have a scope: `submitter` (required, never null), `reader`, `contributor`, `editor`. `manager` and `admin` never have one.
- The one scope rule: outside its scope, a scoped user is a keyless visitor for reads and is refused (`forbidden`) for writes.
- A submitter reads as a keyless visitor everywhere (its scope included); it may only create drafts in its scope.
- Limit syntax `<count>/<per>`, `per` ∈ `minute`, `hour`, `day`, `month`, `year`; 1 to 3 limits, at most one per window; count a positive integer.
- Windows are fixed calendar windows in UTC.
- Submitter keys without limits get `5/minute` and `100/day`.
- Owner keys cannot have limits. The owner always keeps one active key with no expiry.
- Error codes: `key_expired` (HTTP 401), `rate_limited` (HTTP 429, `Retry-After` = seconds to the end of the full window).
- What counts: every write on any channel (HTTP, CLI, MCP). An upload counts once when it starts (`POST /api/media`, `PUT /api/media/:id`, `POST /api/media/uploads`); parts, completion and aborting do not. A batch counts its items and needs that many left in every window or is refused whole. Reads, `POST /api/render`, `POST /api/:c/:id/preview` and MCP `get_preview_url` never count.
- OAuth children copy their parent's `expires_at` and `limits` and count on the root key (`COALESCE(parent_key_id, id)`).
- Changing a role to or from `submitter` is refused (`conflict`) while the user has active keys.
- Restoring a removed user: a scope given in the call replaces the stored one; none given keeps the stored one if the new role may have a scope, else clears it; restoring as submitter with no scope stored and none given is refused.
- A scoped editor's or contributor's media rights are exactly a contributor's.
- Unscoped users and keys without expiry or limits behave exactly as in 0.24.0. No `upgrade-notes.json` entry.
- Code, comments, docs and CHANGELOG in English. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full check before the branch is done: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. A submitter key reaching a read beyond the public through a side door (`GET /api/:c?status=draft`, `GET /api/media`, `/api/usage`, `/api/trash`, `/api/:c/:id/revisions`, `expand=`, `/mcp`, OAuth consent): each must answer as for a keyless visitor or refuse. Pinned in Task 8 (`submitter reads nothing beyond the public`).
2. A submitter's unique or slug conflict naming the entry that holds the value (id, slug, trash state). Pinned in Task 8 (`submitter conflicts name no other entry`).
3. A scoped editor expanding a reference into an out-of-scope draft or private entry. Pinned in Task 7 (`expand outside the scope shows what a visitor sees`).
4. A limited key's batch with fewer items left than it holds writing part of the batch. Pinned in Task 4 (`a batch needing more than what is left is refused whole`).
5. Month and year window edges (31 December 23:59:59 UTC to 1 January). Pinned in Task 3 (`windowOf rolls over the year at UTC midnight`).

---

### Task 1: Schema 12, the submitter role and the two error codes

**Files:**
- Create: `worker/migrations/0010_v12.sql`
- Modify: `worker/src/core/schema.ts` (SCHEMA_VERSION 12, doc comment), `worker/src/core/roles.ts`, `worker/src/core/errors.ts`, `worker/src/http/errors.ts`
- Test: `worker/test/migrations.test.ts`, `worker/test/errors.test.ts`, `cli/test/local-runner.test.ts` (version and migration list expectations)

**Interfaces:**
- Produces: `UserRole` includes `"submitter"`; `USER_ROLES = ["admin","manager","editor","contributor","reader","submitter"]`; `SCOPED_ROLES: readonly UserRole[] = ["editor","contributor","reader","submitter"]`; `ErrorCode` adds `"key_expired"` (401) and `"rate_limited"` (429); `FemtoError` opts gain `retryAfter?: number` (seconds), and `errorResponse` sets `Retry-After` from it on 429.
- Tables: `users.collections TEXT` (JSON array or NULL); `keys.expires_at TEXT` (ISO, NULL); `keys.limits TEXT` (JSON `[{count, per}]` or NULL); `key_counts(key_id TEXT NOT NULL, per TEXT NOT NULL, window_start TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key_id, per, window_start))`.

- [ ] **Step 1: Write the failing tests**

```ts
it("schema 11 → 12 rebuilds users with submitter and collections, keeps rowids, and adds key expiry, limits and key_counts", async () => {
  // seed a schema 11 db with two users and a key, apply 0010
  expect(await version()).toBe("12");
  await env.DB.prepare("INSERT INTO users (id, name, role, created_at, collections) VALUES ('u_f','form','submitter','2026-12-18T00:00:00.000Z','[\"inquiries\"]')").run();
  await expect(env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES ('u_x','x','guest','t')").run()).rejects.toThrow(/CHECK/);
  expect(await rowids("users")).toEqual(rowidsBefore);
  expect(await columns("keys")).toEqual(expect.arrayContaining(["expires_at", "limits"]));
  expect(await columns("key_counts")).toEqual(["key_id", "per", "window_start", "count"]);
});
it("errorResponse sends Retry-After from a rate_limited error", async () => {
  const res = errorResponse(new FemtoError("rate_limited", "Too many writes", { retryAfter: 42 }));
  expect(res.status).toBe(429);
  expect(res.headers.get("Retry-After")).toBe("42");
});
```

Also update `schemaState` expectations (12 current, 3 to 11 upgradable) and the local-runner migration lists to end with `0010_v12.sql` and "version 12".

- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/errors.test.ts` — Expected: FAIL (no 0010, unknown codes).

- [ ] **Step 3: Implement**

`0010_v12.sql` rebuilds `users` exactly as `0007_v9.sql` does (same comment on `defer_foreign_keys` and never renaming the old table first), with `role ... CHECK (role IN ('admin','manager','editor','contributor','reader','submitter'))` and a new nullable `collections TEXT`, copying rowids; then `ALTER TABLE keys ADD COLUMN expires_at TEXT`, `ALTER TABLE keys ADD COLUMN limits TEXT`, `CREATE TABLE key_counts (...)`, and `UPDATE settings SET value = '12' WHERE key = 'schema_version'`. Add the two codes to `STATUS` in `errors.ts`.

- [ ] **Step 4: Run** the same tests plus `npx vitest run cli/test/local-runner.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: schema 12 (submitter role, user scopes, key expiry and limits), key_expired and rate_limited`

---

### Task 2: The caller carries scope, expiry and limits; expired keys are refused

**Files:**
- Create: `worker/src/core/limits.ts` (types only in this task)
- Modify: `worker/src/core/context.ts`, `worker/src/core/keys.ts` (`keyStatement`, `callerFromKeyRow`, `findActiveKey`, `resolveCaller`, `issueChildKey`), `worker/src/http/auth.ts`, `worker/src/oauth/routes.ts`
- Test: `worker/test/keys.test.ts`, `worker/test/oauth.test.ts`, `worker/test/fixtures/users.ts`

**Interfaces:**
- Consumes: Task 1 columns and codes.
- Produces:
  - `CallerUser` gains `collections: readonly string[] | null`.
  - `CallerKey` gains `rootId: string` and `limits: KeyLimit[] | null` (type from Task 3; declare `KeyLimit` in `core/limits.ts` in this task as `{ count: number; per: LimitPer }` with `LimitPer = "minute" | "hour" | "day" | "month" | "year"`).
  - `createCtx(env, origin, role, user?: { id; name; collections?: readonly string[] | null }, key?: CallerKey)`.
  - `callerFromKeyRow(row: unknown, now: Date)`: returns null for no row, throws `keyExpired()` when `expires_at <= now`, else `{ role, user: {id, name, collections}, keyId, rootKeyId, limits, connection, lastUsedAt }`.
  - `export const keyExpired = (): FemtoError` — code `key_expired`, message "This API key has expired", hint "Ask a manager or admin for a new key."
  - Test fixture `userCtx(role, id, name, collections?)` and `userKey(role, name, id?, opts?: { collections?: string[] })`.
- `issueChildKey` copies the parent's `expires_at` and `limits` and inserts nothing when the parent has expired.

- [ ] **Step 1: Write the failing tests**

```ts
it("an expired key answers 401 key_expired; one expiring later works", async () => { /* set keys.expires_at directly */
  expect(await code(await api("GET", "/api/me", { key: expired }))).toEqual([401, "key_expired"]);
  expect((await api("GET", "/api/me", { key: later })).status).toBe(200);
});
it("a child key copies its parent's expiry and limits", async () => {
  const child = await issueChildKey(ctx, { parentKeyId, clientId, label: "Claude" });
  expect(await keyRow(child!.info.id)).toMatchObject({ expires_at: parentExpiry, limits: '[{"count":5,"per":"minute"}]' });
});
it("OAuth consent refuses a submitter key and an expired key", async () => { /* consent page shows the refusal text, no code issued */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/keys.test.ts worker/test/oauth.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above. `keyStatement` also selects `u.collections`, `k.expires_at`, `k.limits`, `COALESCE(k.parent_key_id, k.id) AS root_key_id`. `callerCtx` passes `new Date()`. The OAuth consent refuses `submitter` with the reader's sentence adapted: "A submitter key cannot use MCP; use a contributor, editor, manager or admin key." and refuses an expired key with the `key_expired` message.

- [ ] **Step 4: Run** the tests — Expected: PASS. Run `npm test` — Expected: PASS (createCtx callers compile unchanged since the new fields are optional).

- [ ] **Step 5: Commit** `feat: callers carry scope, key expiry and limits; expired keys answer key_expired`

---

### Task 3: Limits: parsing, UTC windows, consuming writes

**Files:**
- Modify: `worker/src/core/limits.ts` (from Task 2)
- Test: `worker/test/limits.test.ts`

**Interfaces:**
- Consumes: `KeyLimit`, `LimitPer` (Task 2), `ctx.key.rootId`, `ctx.key.limits`.
- Produces:
  - `parseLimits(input: unknown, path = "limits"): KeyLimit[] | null` — `undefined`/`null`/`[]` → null; an array of `"<count>/<per>"` strings; `validation_failed` naming the item for a malformed string, a count that is not a positive integer, a duplicate window, or more than 3.
  - `formatLimit(l: KeyLimit): string` → `"5/minute"`.
  - `windowOf(per: LimitPer, now: Date): { start: string; end: Date }` — start ISO of the UTC window holding `now`, end its exclusive end.
  - `consumeWrites(ctx: Ctx, n: number): Promise<void>` — no-op without `ctx.key?.limits`; else one `ctx.db.batch` with, per limit, a conditional upsert of `key_counts` on `(rootId, per, windowStart)` raising `count` by `n` only while the result stays `<= limit.count` (an insert only when `n <= limit.count`), plus a `DELETE FROM key_counts WHERE key_id = ? AND per = ? AND window_start < ?` for that window; when any upsert changed nothing, throw `rate_limited` with message `Too many writes for this key (${formatLimit(l)})`, hint naming the window's end in ISO, and `retryAfter` = ceil seconds to that end (the first full limit in the key's order).
  - `SUBMITTER_DEFAULT_LIMITS: KeyLimit[] = [{ count: 5, per: "minute" }, { count: 100, per: "day" }]`.

- [ ] **Step 1: Write the failing tests**

```ts
it("parseLimits reads strings and refuses bad ones", () => {
  expect(parseLimits(["5/minute", "100/day"])).toEqual([{ count: 5, per: "minute" }, { count: 100, per: "day" }]);
  for (const bad of [["0/day"], ["1.5/day"], ["5/week"], ["5"], ["5/day", "6/day"], ["1/minute", "1/hour", "1/day", "1/month"]])
    expect(() => parseLimits(bad)).toThrow(expect.objectContaining({ code: "validation_failed" }));
  expect(parseLimits(undefined)).toBeNull();
});
it("windowOf rolls over the year at UTC midnight", () => {
  const w = windowOf("year", new Date("2026-12-31T23:59:59.999Z"));
  expect(w.start).toBe("2026-01-01T00:00:00.000Z");
  expect(w.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  expect(windowOf("month", new Date("2027-01-01T00:00:00.000Z")).start).toBe("2027-01-01T00:00:00.000Z");
  expect(windowOf("day", new Date("2026-12-18T08:59:00+09:00")).start).toBe("2026-12-17T00:00:00.000Z");
});
it("consumeWrites allows up to the limit, then rate_limited naming it with retryAfter", async () => {
  const ctx = limitedCtx([{ count: 2, per: "minute" }, { count: 100, per: "day" }]);
  await consumeWrites(ctx, 1); await consumeWrites(ctx, 1);
  await expect(consumeWrites(ctx, 1)).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("2/minute") });
});
it("consumeWrites with n above what is left refuses and writes no partial count past the limit", async () => {
  const ctx = limitedCtx([{ count: 3, per: "hour" }]);
  await consumeWrites(ctx, 2);
  await expect(consumeWrites(ctx, 2)).rejects.toMatchObject({ code: "rate_limited" });
  expect(await count(ctx, "hour")).toBe(2);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/limits.test.ts` — Expected: FAIL (functions missing).
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: key write limits (parse, UTC windows, consumeWrites)`

---

### Task 4: Count writes on every channel

**Files:**
- Modify: `worker/src/http/auth.ts` (`callerCtx`), `worker/src/http/routes.ts` (batch route), `worker/src/mcp/server.ts`
- Test: `worker/test/http.test.ts` (new `describe("write limits")`), `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: `consumeWrites` (Task 3).
- Produces:
  - `isCountedWrite(method: string, path: string): boolean` in `worker/src/http/auth.ts` — true for POST, PUT, PATCH and DELETE on `/api/*` except: `POST /api/render`, `POST /api/:c/:id/preview`, `PUT /api/media/uploads/:id/parts/:n`, `POST /api/media/uploads/:id/complete`, `DELETE /api/media/uploads/:id`, `POST /api/:c/batch`.
  - `callerCtx` calls `consumeWrites(ctx, 1)` once, when it first builds a keyed ctx for a counted write.
  - The batch route calls `consumeWrites(ctx, items.length)` after parsing and before `saveEntries`.
  - In `buildMcpServer`, a local `counted(n: number, fn)` wrapper used by every write tool: `create_collection`, `update_collection`, `delete_collection`, `create_entry`, `update_entry`, `save_entries` (n = items), `delete_entry`, `request_review`, `publish_entry`, `unpublish_entry`, `restore_revision`, `upload_media`, `replace_media`, `restore_media_version`, `update_media`, `prune_media`, `delete_media`, `restore_from_trash`, `empty_trash`, `invite_user`, `update_user`, `remove_user`. No other tool counts.

- [ ] **Step 1: Write the failing tests**

```ts
it("a 2/minute key creates twice, then 429 rate_limited with Retry-After; reads never count", async () => {
  for (let i = 0; i < 5; i++) expect((await api("GET", "/api/news", { key })).status).toBe(200);
  expect((await api("POST", "/api/news", { key, body: { data: { title: "a" } } })).status).toBe(201);
  expect((await api("POST", "/api/news", { key, body: { data: { title: "b" } } })).status).toBe(201);
  const res = await api("POST", "/api/news", { key, body: { data: { title: "c" } } });
  expect(await code(res)).toEqual([429, "rate_limited"]);
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
});
it("preview URLs and upload parts and completion do not count; starting an upload counts once", async () => { /* 1/minute key */ });
it("a batch needing more than what is left is refused whole", async () => {
  // 3/hour key, one create done, then a batch of 3 creates
  expect(await code(res)).toEqual([429, "rate_limited"]);
  expect(await entryCount("news")).toBe(1);
});
it("an OAuth child and its parent share one counter", async () => { /* 2/minute parent: parent write + child write, then child 429 */ });
it("MCP write tools count and list tools do not", async () => { /* 1/minute key over /mcp: list_entries x3 ok, create_entry ok, create_entry isError rate_limited */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/http.test.ts worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** — Expected: PASS; then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: count writes against key limits over HTTP and MCP`

---

### Task 5: Creating keys with an expiry and limits

**Files:**
- Modify: `worker/src/core/keys.ts` (`createKey`, `revokeKey`, `listKeys`, `KeyInfo`, `SELECT`), `worker/src/core/key-format.ts`, `worker/src/http/routes.ts` (`POST /users/:user/keys`), `worker/src/core/invite.ts`, `cli/src/commands/admin.ts` (`keys create`, `keys list`)
- Test: `worker/test/keys.test.ts`, `worker/test/invite.test.ts`, `cli/test/admin.test.ts`

**Interfaces:**
- Consumes: `parseLimits`, `formatLimit`, `windowOf`, `SUBMITTER_DEFAULT_LIMITS` (Task 3).
- Produces:
  - `checkedExpiry(input: unknown, now: Date): string | null` in `key-format.ts` (pure): `undefined`/`null` → null; `YYYY-MM-DD` → the next day `T00:00:00.000Z`; an ISO date-time with `Z` or an offset → its ISO; anything else or a time `<= now` → `validation_failed` on path `expiresAt`.
  - `parseDuration(text: string, now: Date): string | null` in `key-format.ts` for the CLI: `<n>d` and `<n>h` (n a positive integer) → ISO; else null.
  - `createKey(ctx, userRef, opts?: { replace?: boolean; label?: unknown; expiresAt?: unknown; limits?: unknown })`.
  - `KeyInfo` gains `expiresAt: string | null`, `expired: boolean`, `limits: string[] | null` (formatted), `usage: { limit: string; count: number }[] | null` (the current window's count of each limit, from the root key's rows; `listKeys` reads them in the same batch).
  - CLI: `keys create <user> [--expires <date|7d|12h>] [--limit <n/per>]...`; `keys list` shows `expires` (date or `-`, `expired` when past) and `limits` (`5/minute 2/5, 100/day 40/100`).
- Rules (each a test): a submitter key gets `SUBMITTER_DEFAULT_LIMITS` when none given; limits on an owner key → `bad_request` "The owner's keys cannot have write limits"; an owner key with an expiry is refused (`conflict`) when the owner would be left without an active key that has no expiry (with `replace`, or when it has none); `revokeKey`'s owner guard counts only active keys with no expiry; `invite`/`--invite` for a submitter → `bad_request` like a reader's ("submitters cannot use MCP, so there is no handover message").

- [ ] **Step 1: Write the failing tests**

```ts
it("checkedExpiry: a bare date ends that UTC day; past times are refused", () => {
  const now = new Date("2026-12-18T00:00:00Z");
  expect(checkedExpiry("2027-01-31", now)).toBe("2027-02-01T00:00:00.000Z");
  expect(checkedExpiry("2027-01-31T09:00:00+09:00", now)).toBe("2027-01-31T00:00:00.000Z");
  expect(() => checkedExpiry("2026-12-17", now)).toThrow(expect.objectContaining({ code: "validation_failed" }));
  expect(parseDuration("7d", now)).toBe("2026-12-25T00:00:00.000Z");
});
it("a submitter key without limits gets 5/minute and 100/day", async () => {
  expect((await createKey(owner(), "form")).info.limits).toEqual(["5/minute", "100/day"]);
});
it("the owner's keys cannot have limits, and the owner keeps a key with no expiry", async () => { /* both refusals */ });
it("keys list shows expiry, expired, limits and today's usage", async () => { /* after one counted write: usage [{limit:"5/minute",count:1},{limit:"100/day",count:1}] */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/keys.test.ts worker/test/invite.test.ts cli/test/admin.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces and rules above. The HTTP body of `POST /users/:user/keys` takes `expiresAt` and `limits` (array of strings).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: keys with an expiry and write limits (CLI --expires, --limit)`

---

### Task 6: Users: the submitter role and scopes

**Files:**
- Modify: `worker/src/core/users.ts` (`UserInfo`, `addUser`, `updateUser`, rows), `worker/src/core/invite.ts`, `worker/src/http/routes.ts` (`POST /users`, `PATCH /users/:user`), `worker/src/mcp/server.ts` (`invite_user`, `update_user` inputs), `cli/src/commands/users.ts`
- Test: `worker/test/users.test.ts`, `worker/test/invite.test.ts`, `worker/test/mcp.test.ts`, `cli/test/users.test.ts`

**Interfaces:**
- Consumes: `SCOPED_ROLES` (Task 1).
- Produces:
  - `UserInfo.collections: string[] | null`.
  - `checkedCollections(input: unknown): string[] | null` in `users.ts` — `null` clears; else a non-empty array of up to 100 names matching `COLLECTION_NAME_RE` (from `core/ids.ts`), de-duplicated in order; `validation_failed` on path `collections` otherwise.
  - `addUser(ctx, { name, role, collections? })`, `updateUser(ctx, ref, { name?, role?, collections? })` (`collections: null` clears).
  - `inviteUser` input gains `collections`, `expiresAt`, `limits` (passed to `addUser`/`createKey`).
  - CLI: `users add <name> --role <role> [--collections a,b]`; `users set-collections <name> <a,b>` and `users set-collections <name> --all`; `users list` shows a `collections` column (`-` when null).
  - MCP `invite_user` and `update_user` accept `collections` (array of names, or null on update); `invite_user` also `expiresAt` and `limits` (array of strings).
- Rules (each a test):
  - a submitter needs a non-empty scope (`validation_failed`); a manager or admin cannot have one (`validation_failed`, hint "managers and admins work on the whole site; give collections: null with the role");
  - role changes to or from `submitter` with any active key → `conflict`, hint "Revoke its keys first (keys revoke), then change the role.";
  - restore (spec call 2) in three cases: scope given replaces; none given and the role allows one keeps it; restoring as manager clears it; restoring as submitter with none → `validation_failed`;
  - a manager cannot reach or give `submitter` (it is not in `MANAGER_ROLES`); over MCP no tool gives `submitter`;
  - the activity log row of `user.add` / `user.update` carries `collections` (and `{ from, to }` on update).

- [ ] **Step 1: Write the failing tests** — one `it` per rule above, e.g.:

```ts
it("changing a user with active keys to or from submitter is refused", async () => {
  await expect(updateUser(owner(), "form", { role: "contributor" })).rejects.toMatchObject({ code: "conflict" });
  await revokeAll("form");
  expect((await updateUser(owner(), "form", { role: "contributor", collections: ["inquiries"] })).role).toBe("contributor");
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/users.test.ts worker/test/invite.test.ts cli/test/users.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Role-change guard and scope rules are checked before the write and repeated in the UPDATE's WHERE (`AND NOT EXISTS (SELECT 1 FROM keys WHERE user_id = users.id AND revoked_at IS NULL)` when the role moves to or from submitter), following the file's existing pattern for concurrent changes.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: the submitter role and user scopes (users add --collections, users set-collections)`

---

### Task 7: Enforcing the scope for staff

**Files:**
- Create: `worker/src/core/scope.ts`
- Modify: `worker/src/core/entries.ts` (`canRead`, `getEntryRecord`, `listEntryRecords`), `worker/src/core/collections.ts` (`listCollections`, `getCollection`), `worker/src/core/access.ts` (`assertCanCreate`, `assertCanEdit`, `assertCanTrash`, `assertCanPublish` gain the collection), every caller of those asserts (`entries.ts`, `write-plan.ts`, `trash.ts`, `batch.ts`, `revisions.ts`, `preview.ts`), `worker/src/core/trash.ts` (`listTrash`, `restoreFromTrash`), `worker/src/core/present.ts` (line ~172 expansion), `worker/src/mcp/server.ts` (instructions)
- Test: `worker/test/scope.test.ts` (new), `worker/test/mcp.test.ts` (+ snapshot)

**Interfaces:**
- Consumes: `ctx.user.collections` (Task 2).
- Produces (all in `core/scope.ts`):
  - `scopeOf(ctx: Ctx): readonly string[] | null` — the caller's scope (null: whole site or no user).
  - `inScope(ctx: Ctx, collection: string): boolean`.
  - `roleIn(ctx: Ctx, collection: string): Role` — `"public"` for a submitter or outside the scope, else `ctx.role`.
  - `assertInScope(ctx: Ctx, collection: string): void` — `forbidden`, message `This key works only in ${list}`, hint "Ask a manager or admin to add this collection to your collections."
- Rules:
  - every read-visibility check uses `roleIn(ctx, c.name)` instead of `ctx.role` (`canRead`, `getEntryRecord`, `buildListQuery`'s role argument, `getCollection`);
  - `listCollections` for a scoped non-submitter returns only its scope's collections (any visibility); a submitter's list is the public one;
  - every entry write calls `assertInScope` before the role assert;
  - `listTrash` for a scoped caller returns entries of its scope and media as today, never collections; `restoreFromTrash` of an out-of-scope entry is `forbidden`;
  - revisions and preview URLs of an out-of-scope entry: `not_found` (revisions, as a visitor sees drafts) and `forbidden` (preview);
  - MCP instructions for a scoped caller add the line `- You work only in these collections: ${list}. Others look to you as they do to a visitor.`

- [ ] **Step 1: Write the failing tests** (`scope.test.ts`, editor A scoped to `news`, collections `news`, `columns` (public) and `ledger` (private)):

```ts
it("a scoped editor works in its collections only", async () => {
  await createEntry(a(), "news", { data: { title: "n" }, status: "published" });
  await expect(createEntry(a(), "columns", { data: { title: "c" } })).rejects.toMatchObject({ code: "forbidden" });
  expect((await listEntryRecords(a(), "columns", { status: "draft" })).items).toEqual([]); // reads as a visitor
  await expect(getEntryRecord(a(), "ledger", privId)).rejects.toMatchObject({ code: "not_found" });
  expect((await listCollections(a())).map((c) => c.name)).toEqual(["news"]);
});
it("expand outside the scope shows what a visitor sees", async () => { /* news entry referencing a columns draft: expanded value is absent */ });
it("the trash list holds the scope's entries and media, never collections; out-of-scope restore is forbidden", async () => { /* … */ });
it("an unscoped editor is unchanged", async () => { /* same calls succeed */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/scope.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `scope.ts` and thread it through the listed call sites.
- [ ] **Step 4: Run** the test, then `npm test` — Expected: PASS (update the MCP instructions snapshot only for the scoped case; unscoped snapshots must not change).
- [ ] **Step 5: Commit** `feat: user scopes limit reads and writes to their collections`

---

### Task 8: The submitter's one write and its refusals

**Files:**
- Modify: `worker/src/core/access.ts` (`assertStaff` text, `assertCanCreate`), `worker/src/core/entries.ts` (`createEntry`, `conflictFrom`), `worker/src/core/unique.ts` (`uniqueIssues` hint), `worker/src/http/routes.ts` (`POST /:c` answer), `worker/src/core/batch.ts`
- Test: `worker/test/submitter.test.ts` (new, HTTP through `SELF.fetch`)

**Interfaces:**
- Consumes: `roleIn`, `assertInScope` (Task 7); submitter users and keys (Tasks 5, 6).
- Produces:
  - `assertCanCreate(ctx, status, collection)` lets a submitter through only for `status` `"draft"` in its scope; `status: "published"`, `publishedAt`, `unpublishAt` or a single collection → `forbidden`, hint "A submitter key only creates drafts in a list collection.".
  - `createEntry` for a submitter looks the collection up without the public filter (its private scope collection is found) and refuses a single collection.
  - `POST /api/:c` answers a submitter `201 { "id": "<entry id>" }` only.
  - For a submitter, `uniqueIssues`'s hint is `Use another value.` and a slug conflict's hint is `Use a different slug.` (no holder id, slug or trash state).
  - `assertStaff` refusing a submitter: message "This operation requires the contributor, editor, manager or admin role", hint "A submitter key can only create drafts in its collections (POST /api/<collection>)."
  - `saveEntries` (batch) refuses a submitter (`forbidden`).

- [ ] **Step 1: Write the failing tests** (`users add form --role submitter --collections inquiries`, `inquiries` is private and has a `unique` field `email`):

```ts
it("a submitter creates a draft in its private collection and gets only the id", async () => {
  const res = await api("POST", "/api/inquiries", { key: form, body: { data: { email: "a@x", body: "hi" } } });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ id: expect.stringMatching(/^e_/) });
  expect((await getEntryRecord(owner(), "inquiries", id)).status).toBe("draft");
});
it("submitter reads nothing beyond the public", async () => {
  const expected: [string, number][] = [
    ["/api/inquiries", 404], [`/api/inquiries/${id}`, 404], ["/api/collections/inquiries", 404],
    ["/api/media", 403], ["/api/usage", 403], ["/api/trash", 403], [`/api/inquiries/${id}/revisions`, 403],
  ];
  for (const [path, status] of expected) expect((await api("GET", path, { key: form })).status).toBe(status);
  // what a visitor reads, a submitter reads the same: drafts and expand included
  for (const path of ["/api/news?status=draft", "/api/news?expand=author", "/api/collections"])
    expect(await bodyOf(path, form)).toEqual(await bodyOf(path, null));
  expect((await mcpCall(form, "tools/list")).status).toBe(403);
});
it("a submitter cannot publish, edit, trash, upload, batch or write outside its scope", async () => { /* each 403 */ });
it("submitter conflicts name no other entry", async () => {
  const res = await api("POST", "/api/inquiries", { key: form, body: { data: { email: "a@x", body: "again" } } });
  const err = (await res.json()).error;
  expect(err.code).toBe("validation_failed");
  expect(err.hint).toBe("Use another value.");
});
it("a page can post with the key from another origin (CORS preflight allows Authorization)", async () => { /* OPTIONS from https://shop.example */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/submitter.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run**, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: submitter keys create drafts in their collections and read only what a visitor reads`

---

### Task 9: A scoped user's media rights are a contributor's

**Files:**
- Modify: `worker/src/core/access.ts`, `worker/src/core/trash.ts` (`trashMediaMany`, media branch of `restoreFromTrash`), `worker/src/core/media-usage.ts` (`pruneMedia`), `worker/src/mcp/server.ts` (`mcpRights` and which media tools a scoped editor gets)
- Test: `worker/test/media-permissions.test.ts`

**Interfaces:**
- Produces: `canChangeAnyMedia(ctx: Ctx): boolean` in `access.ts` = `canPublish(ctx.role) && scopeOf(ctx) === null`. It replaces `canPublish(ctx.role)` in `assertCanChangeMedia`, `trashMediaMany`, the media restore branch and `pruneMedia`. `McpRights` gains `anyMedia: boolean`; a scoped editor gets the contributor's media tools and lines.

- [ ] **Step 1: Write the failing tests**

```ts
it("a scoped editor has a contributor's media rights", async () => {
  const own = await upload(scopedEditor());
  await expect(trashMediaMany(scopedEditor(), [othersInUse], { force: true })).rejects.toMatchObject({ code: "forbidden" });
  await expect(pruneMedia(scopedEditor(), {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(updateMedia(scopedEditor(), own, { alt: "x" })).rejects.toMatchObject({ code: "forbidden" });
  expect((await trashMediaMany(scopedEditor(), [own])).trashed).toEqual([own]);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-permissions.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: scoped editors get a contributor's media rights`

---

### Task 10: Export and import carry scopes, expiry and limits

**Files:**
- Modify: `worker/src/core/transfer.ts` (`ExportUser`, `ExportKey`, export mapping, import validation, insert statements)
- Test: `worker/test/transfer.test.ts`, `worker/test/round-trips.test.ts`

**Interfaces:**
- Produces: `ExportUser.collections: string[] | null`; `ExportKey.expiresAt: string | null`, `ExportKey.limits: string[] | null` (formatted). Import validates them with `checkedCollections` and `parseLimits` (expiry: any ISO string, past ones allowed: an expired key stays expired), refuses a submitter without collections and a manager or admin with them, and never imports `key_counts`. Files from earlier versions (no such fields) import as null.

- [ ] **Step 1: Write the failing test** `round trip keeps scopes, expiry and limits, and old files import as null`.
- [ ] **Step 2: Run** `npx vitest run worker/test/transfer.test.ts worker/test/round-trips.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat: export and import carry user scopes, key expiry and limits`

---

### Task 11: Documentation, guide and changelog

**Files:**
- Modify: `docs/reference.md` (Users and roles; Keys; CLI table rows for `users add`, `users set-collections`, `keys create`, `keys list`; HTTP and MCP tables; Security notes; Errors), `cli/src/commands/guide.ts`, `worker/src/mcp/server.ts` (tool descriptions for `invite_user`, `update_user`), `CHANGELOG.md`
- Test: `cli/test/guide.test.ts`, `worker/test/mcp.test.ts` snapshots

**Interfaces:** none new.

- [ ] **Step 1: Write the failing tests:** the guide mentions `--role submitter`, `--collections` and `--limit 5/minute --limit 100/day`; the `invite_user` description names `collections`, `expiresAt` and `limits`.
- [ ] **Step 2: Run** `npx vitest run cli/test/guide.test.ts worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Write the docs.** Reference, Users and roles: a short paragraph of the model (role and scope on the user; expiry and write limits on the key); the role table with a `submitter` column and the scope rule; "Keys have no expiry" and "there are no per-key permissions" replaced by the expiry and limits rules (UTC windows, 09:00 in Japan, the edge burst, what counts, children share counters, owner rules); two worked examples from the spec (a contact form: `users add contact-form --role submitter --collections inquiries`, `keys create contact-form --label "contact form on /contact" --limit 5/minute --limit 100/day`, and a `fetch` from the page; "A does news, B does columns"). Security notes: a submitter key is meant to be public, what it can and cannot do, a spammer can stop the form until the window ends but never use the site's quota. Errors: `key_expired`, `rate_limited`. CHANGELOG `## 0.25.0 (unreleased)` with the four additions and the five calls. No `upgrade-notes.json` entry.
- [ ] **Step 4: Run** the tests, then the full check `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 5: Commit** `docs: 0.25.0 roles as a firm fence (submitter, scopes, key expiry and limits)`
