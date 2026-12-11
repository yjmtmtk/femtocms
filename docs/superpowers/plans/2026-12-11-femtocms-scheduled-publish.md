# Scheduled Publishing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A published entry whose `publishedAt` is in the future stays invisible to the public and `reader` keys until that time, and every surface can publish with a chosen `publishedAt`.

**Architecture:** The outside-visibility rule becomes `status = 'published' AND published_at <= now` in the three places that decide it today (`canRead`, `buildListQuery`, `cursorLookup`); "now" comes from `ctx.now()`. `publishEntry` gains an optional `publishedAt`, exposed on HTTP, MCP and CLI. No new status, no cron.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Hono, MCP SDK, commander, vitest (`@cloudflare/vitest-pool-workers` for worker tests).

**Spec:** `docs/superpowers/specs/2026-12-11-femtocms-scheduled-publish-design.md`

## Global Constraints

- Outside visibility = `status = 'published' AND published_at <= now`; contributor, editor and admin reads are unchanged (they see scheduled entries, and `status=published` includes them).
- "now" is `ctx.now().toISOString()`, compared as text with `published_at` (all stored values are `toISOString()` UTC strings).
- `publishEntry` without `publishedAt` behaves exactly as today (`row.published_at ?? now`); with it, the validated value replaces `published_at`. Past values are allowed.
- HTTP `POST /api/<c>/<id>/publish`: an empty body (no body at all) must keep working; a JSON object body may carry `publishedAt`.
- No new status, no `scheduled` filter, no cron, no new dependency.
- Code, CLI text, docs and MCP text are English.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run `npm run build` before `npm test` (one test reads the built embed bundle).

## Review Focus

1. `publishedAt` exactly equal to now is visible (`<=`, not `<`).
2. An HTTP publish with no body and no Content-Type still returns 200 (the AI and the CLI send none today).
3. A bad `publishedAt` on publish ("tomorrow") is a 400 `invalid` with an issue at path `publishedAt`, and nothing is published.
4. A reference field pointing at a scheduled entry expands to `null` for the public, and the scheduled entry is missing from the list `total`.
5. Publishing an already scheduled entry without `--at` keeps its future date (does not jump to now).

---

### Task 1: Visibility rule and `publishEntry(…, { publishedAt })` in core

**Files:**
- Modify: `worker/src/core/entries.ts` (`canRead`, `visible`, `listEntryRecords`, `publishEntry`)
- Modify: `worker/src/core/query.ts` (`cursorLookup`, `buildListQuery`)
- Modify: `worker/src/core/present.ts:201` (the `canRead` call)
- Test: `worker/test/entries.test.ts` (new `describe("scheduled publishing")`)

**Interfaces:**
- Produces:
  - `canRead(ctx: Ctx, c: Collection, status: Status, publishedAt: string | null): boolean`: staff → true; public on a non-public collection → false; otherwise `status === "published" && publishedAt !== null && publishedAt <= ctx.now().toISOString()`.
  - `cursorLookup(collection, params, role, now: string)` and `buildListQuery(collection, params, role, now: string, cursorValues?)`: for roles that cannot see drafts, add `published_at <= ?` bound to `now` (in `buildListQuery` this sits next to the forced `status = 'published'`; in `cursorLookup` inside its `visible` clause, so the binds order must be documented in its doc comment and followed in `listEntryRecords`).
  - `publishEntry(ctx: Ctx, collection: string, idOrSlug: string, opts?: { publishedAt?: string }): Promise<EntryRecord>`: validate `opts.publishedAt` with the existing `parsePublishedAt`; issues go into the same `invalid(issues)` throw as required-field issues.

- [ ] **Step 1: Write the failing tests** in `worker/test/entries.test.ts`, using contexts with a moved clock, e.g. `const at = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) })`. Set up: `news` entry A published with `publishedAt: "2030-01-01T00:00:00.000Z"` (slug `later`), entry B published normally; a second collection with a `reference` field to `news` holding an entry that points at A (public collection, published).
  - `it("hides a scheduled entry from the public and readers until its time")`: with `pub()` and `reader()` at `2029-12-31T23:59:59.000Z`: `getEntryRecord(…, A.id)` and `…("later")` reject with code `not_found`; `listEntryRecords(…, "news", {})` items ids `[B.id]` and `total` `1`; `listEntryRecords(…, { after: A.id })` rejects with code `bad_request`; `presentEntry` of the referencing entry has the reference field `null` with `expand`; `getEntryRecord(pub, "news", A.id, { allowDraft: true })` (the preview path) still returns A. At `2030-01-01T00:00:00.000Z` (exactly equal): A is readable by id and slug, the list holds both and `total` is `2`.
  - `it("staff see scheduled entries")`: `taro`-style editor ctx (`userCtx("editor", …)`) and `hanako` contributor at 2029: list with default status and with `status: "all"` contains A; `getEntryRecord` by id returns A.
  - `it("publishEntry takes publishedAt")`: a draft published with `{ publishedAt: "2030-01-01T09:00:00+09:00" }` stores `publishedAt` `"2030-01-01T00:00:00.000Z"`; `{ publishedAt: "tomorrow" }` rejects with code `invalid` and an issue with `path: "publishedAt"`, and the entry is still a draft; publishing A again without opts keeps `"2030-01-01T00:00:00.000Z"`.

- [ ] **Step 2: Run** `npx vitest run worker/test/entries.test.ts` → FAIL (A visible to the public; `publishEntry` ignores the option).

- [ ] **Step 3: Implement** the Interfaces above. Pass `ctx.now().toISOString()` from `listEntryRecords` into both builders; update `visible()` and `present.ts:201` to pass `row.published_at` / `r.publishedAt`.

- [ ] **Step 4: Run** `npx vitest run worker/test/entries.test.ts worker/test/query.test.ts worker/test/present.test.ts worker/test/preview.test.ts` → PASS, then `npm run typecheck` → no errors.

- [ ] **Step 5: Commit** `feat(core): hide entries until their publishedAt; publish with a chosen publishedAt`.

### Task 2: HTTP, MCP and CLI surfaces, and docs

**Files:**
- Modify: `worker/src/http/routes.ts:314-321` (publish route)
- Modify: `worker/src/mcp/server.ts:376-389` (`publish_entry`) and the instruction lines for admin and editor
- Modify: `cli/src/commands/content.ts` (`entriesPublish`, the `publish` command)
- Modify: `docs/reference.md` (Entries section near line 89, CLI table line 199)
- Test: `worker/test/http.test.ts`, `worker/test/mcp.test.ts`, `cli/test/commands.test.ts`

**Interfaces:**
- Consumes: `publishEntry(ctx, collection, idOrSlug, opts?: { publishedAt?: string })` from Task 1.
- Produces:
  - HTTP: publish reads the body only when `c.req.text()` is non-empty; then it must be a JSON object (reuse `jsonObject`'s errors); passes `body.publishedAt`. Unpublish is unchanged.
  - MCP: `publish_entry` input gains `publishedAt: z.string().optional()` described as `"ISO 8601. A future time schedules the entry: it stays hidden from the public until then. Omit to keep the stored date (or now)."`. `unpublish_entry` keeps its schema (split the shared loop if needed).
  - CLI: `entriesPublish(client, [collection, id], opts: { at?: string })` sends `POST …/publish` with JSON `{ publishedAt: opts.at }` only when `at` is set (no body otherwise); the command gets `--at <datetime>` described as `"Publish at this ISO 8601 time; a future time schedules it"`. Human output when the returned `publishedAt` is later than now: `Scheduled: <id> (publishes at <publishedAt>)`; otherwise the existing `Published: <id> (published)`.
  - MCP instruction line, added to admin and editor workflows right after the publish step: `"To schedule, pass a future publishedAt to publish_entry: the entry stays hidden from the public until then. list_entries with filter publishedAt gt <now> shows what is scheduled."`

- [ ] **Step 1: Write the failing tests:**
  - `http.test.ts` `it("publish takes an optional publishedAt body")`: `POST /api/news/<id>/publish` with no body → 200; another draft with body `{ publishedAt: "2099-01-01T00:00:00Z" }` → 200 and `publishedAt` `"2099-01-01T00:00:00.000Z"`, then `GET /api/news/<id>` without a key → 404 and `GET /api/news` without a key does not list it; body `{ publishedAt: "tomorrow" }` → 400, `error.code` `"invalid"`, an issue with `path` `"publishedAt"`.
  - `mcp.test.ts` `it("publish_entry schedules with publishedAt")`: `call(client, "publish_entry", { collection: "news", id, publishedAt: "2099-01-01T00:00:00Z" })` result `publishedAt` is `"2099-01-01T00:00:00.000Z"`; the editor instructions contain `"pass a future publishedAt to publish_entry"`.
  - `commands.test.ts` `it("publish --at sends publishedAt; without it no body")`: with `recorder`, `entriesPublish(r.client, ["news","e1"], { at: "2099-01-01T00:00:00Z" })` → call json `{ publishedAt: "2099-01-01T00:00:00Z" }`; `entriesPublish(r.client, ["news","e1"], {})` → call json `undefined`. Keep the existing publish test passing.

- [ ] **Step 2: Run** `npx vitest run worker/test/http.test.ts worker/test/mcp.test.ts cli/test/commands.test.ts` → the new tests FAIL.

- [ ] **Step 3: Implement** the Interfaces above. Docs: in `docs/reference.md` Entries section add a bullet `- **Scheduling:** publish with a future \`publishedAt\` (CLI \`entries publish --at\`, MCP \`publish_entry\`'s \`publishedAt\`, or the publish request body). The entry stays hidden from the public and read keys until then and appears by itself (up to a minute later, because of the public cache). Staff keys see it; \`filter[publishedAt][gt]=<now>\` lists what is scheduled.`; in the CLI table make the publish row mention `publish [--at <iso>]`.

- [ ] **Step 4: Run** `npm run build && npm test` → all pass; `npm run typecheck` → no errors.

- [ ] **Step 5: Commit** `feat: schedule publishing from HTTP, MCP and CLI; document it`.
