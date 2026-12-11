# Prune unused media + usage report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move media that no entry uses to the trash (`media prune`), and report D1/media/entry sizes (`usage`), from the CLI, MCP and the HTTP API.

**Architecture:** One new core module (`worker/src/core/media-usage.ts`) holds the "in use" rule, prune and usage. HTTP routes and MCP tools are thin wrappers; the CLI calls the HTTP API.

**Tech Stack:** TypeScript, Cloudflare Workers (D1, R2), Hono routes, MCP SDK (zod schemas), commander CLI, vitest (`@cloudflare/vitest-pool-workers` for `worker/test`, node for `cli/test`).

**Spec:** docs/superpowers/specs/2026-12-11-femtocms-media-prune-usage-design.md

## Global Constraints

- "In use" = the media id appears as a substring of `entries.data` of a counted entry. Revisions never count.
- Counted entries: not trashed and collection not trashed — always; trashed entries / entries of trashed collections — counted unless `ignoreTrashed`.
- Prune candidates: live media (`deleted_at IS NULL`), not in use, `created_at` at least 24 hours before `ctx.now()`.
- Prune moves to the trash only (sets `media.deleted_at`); never touches R2. Apply re-checks the rule in the same statement that moves.
- `prune`: admin only. `usage`: contributor, editor, admin (`assertStaff`); reader and public are refused like `listMedia`.
- Prune response: `{ applied: boolean, items: [{ id, filename, size, createdAt }], count: number, bytes: number }`.
- Usage response: `{ database: { bytes: number | null }, media: { count, bytes, inUse: {count, bytes}, unused: {count, bytes}, recent: {count, bytes}, trashed: {count, bytes} }, entries: { count, drafts, trashed, revisions } }`. `media.count/bytes` = live + trashed; `inUse/unused/recent` split live media with the default rule; `unused` equals prune's default candidates.
- `database.bytes` comes from D1's result `meta.size_after`; `null` if absent.
- Names: CLI `femtocms media prune [--apply] [--ignore-trashed]`, `femtocms usage`; MCP `prune_media` (admin only, `apply`, `ignoreTrashed`), `get_usage` (all MCP roles); HTTP `POST /api/media/prune` (JSON body `{ apply?, ignoreTrashed? }`), `GET /api/usage`.
- English only in code, docs, CLI output, MCP text.

## Review Focus

- A media id that appears only in a Markdown link (`![](https://other.host/media/m_xxxxxxxxxxxx/a.png)`) must count as in use. (Task 1 test)
- A media id inside a list field item counts as in use. (Task 1 test)
- An entry in a trashed collection (entry itself not trashed) counts as trashed for `ignoreTrashed`. (Task 1 test)
- Apply must not move media that became used after the list was made (re-check at apply time). (Task 1 test: list, then create an entry using it, then apply → not moved)
- `usage.media.unused` equals the prune candidates exactly (same rule, same 24-hour cut). (Task 1 test)

---

### Task 1: Core rule, prune and usage

**Files:**
- Create: `worker/src/core/media-usage.ts`
- Test: `worker/test/media-usage.test.ts`

**Interfaces:**
- Produces:
  - `export const PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000`
  - `export type PruneItem = { id: string; filename: string; size: number; createdAt: string }`
  - `export type PruneResult = { applied: boolean; items: PruneItem[]; count: number; bytes: number }`
  - `export async function pruneMedia(ctx: Ctx, opts: { apply?: boolean; ignoreTrashed?: boolean }): Promise<PruneResult>` — `requireRole(ctx, "admin")`.
  - `export type Usage` (shape in Global Constraints)
  - `export async function getUsage(ctx: Ctx): Promise<Usage>` — `assertStaff(ctx)`.

- [ ] **Step 1: Write the failing tests** in `worker/test/media-usage.test.ts`, following `worker/test/trash.test.ts` (`admin()`, `userCtx`, `uploadMedia`, `fixtures.png`, `createCollection`, `createEntry`, `trashEntry`, `trashCollection`). Upload "old" media with a ctx whose clock is 2 days back: `const old = { ...admin(), now: () => new Date(Date.now() - 2 * 86400000) }`. Collection `news`: `title` text, `photo` image, `body` markdown, `gallery` list of `{ img: image }`.
  - `"an unused old image is a candidate; images in an image field, a list item or a Markdown link are not"` — four old uploads; one in `photo`, one in `gallery[0].img`, one only in `body` as `![](https://elsewhere.example/media/<id>/a.png)`, one unused → `pruneMedia(admin(), {})` returns `{ applied: false, count: 1, items: [{ id: <unused>, ... }] }`, `bytes` = its size; nothing moved (`media.deleted_at` still null).
  - `"an image uploaded in the last 24 hours is never a candidate"` — unused upload with `admin()` → `count: 0`.
  - `"images used only by trashed entries are kept unless ignoreTrashed"` — one entry trashed with `trashEntry`, another entry left live in a collection trashed with `trashCollection`; their images: not candidates by default, both candidates with `{ ignoreTrashed: true }`.
  - `"revisions do not count as uses"` — entry with `photo: A`, update to `photo: B` → A is a candidate.
  - `"apply moves the candidates to the trash and they can be restored"` — `apply: true` → `applied: true`, row has `deleted_at`, `listTrash` shows it, `restoreFromTrash` brings it back; R2 object still exists (`env.BUCKET.head` of its key — use the key helper the trash module uses).
  - `"apply re-checks: media used after the list was made is not moved"` — list (no apply), then `createEntry` using the candidate, then `apply: true` → `count: 0`, row not trashed.
  - `"prune is admin only"` — editor and contributor (`userCtx`) get `forbidden`.
  - `"usage splits live media into inUse, unused and recent, and unused equals the prune candidates"` — one used old, one unused old, one unused recent, one trashed (via `trashMedia`): `media.inUse.count 1`, `unused.count 1`, `recent.count 1`, `trashed.count 1`, `media.count 4`, byte sums match the fixture sizes; `unused.count === (await pruneMedia(admin(), {})).count`.
  - `"usage counts entries, drafts, trashed entries and revisions, and reports the database size"` — exact counts for a small setup; `database.bytes` is a number > 0 (D1 under vitest-pool-workers reports `size_after`; if it does not, assert `null` and note it in the report).
  - `"usage is for contributor, editor and admin; reader and public are refused"`.

- [ ] **Step 2: Run** `npx vitest run worker/test/media-usage.test.ts` — Expected: FAIL (module not found).

- [ ] **Step 3: Implement `worker/src/core/media-usage.ts`.** One SQL condition decides "in use" and is shared by prune-list, prune-apply and usage: `EXISTS (SELECT 1 FROM entries e WHERE instr(e.data, m.id) > 0 AND <counted-entry condition>)`, where the counted-entry condition is `e.deleted_at IS NULL AND e.collection_id NOT IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)` unless trashed entries count (default), in which case it is just `1`. Apply is a single `UPDATE media SET deleted_at = ? WHERE id IN (<candidate select>) RETURNING id, filename, size, created_at`. Cut-off = `new Date(ctx.now().getTime() - PRUNE_MIN_AGE_MS).toISOString()`, compared as `m.created_at <= ?`. `database.bytes` = `meta.size_after` of any query in the usage batch, or `null`.

- [ ] **Step 4: Run** `npx vitest run worker/test/media-usage.test.ts` — Expected: PASS. Then `npm run typecheck` — Expected: exit 0.

- [ ] **Step 5: Commit**
```bash
git add worker/src/core/media-usage.ts worker/test/media-usage.test.ts
git commit -m "feat(core): find unused media, prune it to the trash, and report usage"
```

### Task 2: HTTP API and MCP

**Files:**
- Modify: `worker/src/http/routes.ts` (media section and a new `/usage` route)
- Modify: `worker/src/mcp/server.ts` (tools; ADMIN_ONLY / admin instructions line)
- Test: `worker/test/http.test.ts`, `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: `pruneMedia`, `getUsage` from Task 1.
- Produces: `POST /api/media/prune` (body `{ apply?: boolean, ignoreTrashed?: boolean }`, both optional; a non-boolean value is a `validation_failed` error with `issues` path `apply` / `ignoreTrashed`) → `PruneResult`; `GET /api/usage` → `Usage`. MCP `prune_media` (inputs `apply`, `ignoreTrashed`, optional booleans; annotations: destructiveHint false — it is undoable — and not read-only) registered only when `isAdmin`; `get_usage` (no inputs, READ) for every MCP role.

- [ ] **Step 1: Write the failing tests.**
  - http: `"POST /api/media/prune lists by default and moves with apply; a non-boolean apply is a validation error; editors get 403"`; `"GET /api/usage returns the usage shape; reader gets 403, no key gets 401"`. Make sure `POST /api/media/prune` is not swallowed by `PUT/DELETE /api/media/:id` routes.
  - mcp: add `prune_media` and `get_usage` to the "all tools exist" list (admin) and to the role lists: `get_usage` in `contributorTools`, `prune_media` in the admin-only additions. `"prune_media result equals POST /api/media/prune"` (parity, like the existing parity tests). The admin instructions contain `prune_media`; contributor and editor instructions do not.

- [ ] **Step 2: Run** `npx vitest run worker/test/http.test.ts worker/test/mcp.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** Routes call the core functions. MCP `prune_media` description (exact meaning, wording free): lists media no entry uses (image fields, lists, Markdown links; revisions do not count; uploads from the last 24 hours are skipped); without `apply` nothing changes; show the list to the human and call again with `apply: true` only after they agree; media used directly in a website's HTML looks unused; applied items go to the trash (restore_from_trash undoes it, empty_trash frees the space). `get_usage` description: database size, media count and bytes (in use / unused / recent / trashed), entry counts. Add one admin-instructions line: "prune_media finds media no entry uses: show the list to the human, then apply only after they agree."

- [ ] **Step 4: Run** the two test files — Expected: PASS; `npm run typecheck` — exit 0.

- [ ] **Step 5: Commit**
```bash
git add worker/src/http/routes.ts worker/src/mcp/server.ts worker/test/http.test.ts worker/test/mcp.test.ts
git commit -m "feat: media prune and usage over the HTTP API and MCP"
```

### Task 3: CLI and documentation

**Files:**
- Modify: `cli/src/commands/content.ts` (`media prune`, `usage`)
- Modify: `docs/reference.md`
- Test: `cli/test/commands.test.ts`

**Interfaces:**
- Consumes: the HTTP API from Task 2.
- Produces: `export async function mediaPrune(client: FemtoClient, opts: { apply?: boolean; ignoreTrashed?: boolean }): Promise<unknown>` (POSTs `{ apply: !!opts.apply, ignoreTrashed: !!opts.ignoreTrashed }`), `export function pruneText(r: unknown): string`, `export async function usageCmd(client: FemtoClient): Promise<unknown>`, `export function usageText(r: unknown): string`, `export function humanBytes(n: number): string` (B, KB, MB, GB with one decimal above KB; 1 KB = 1024 B).

- [ ] **Step 1: Write the failing tests.**
  - `"media prune POSTs apply and ignoreTrashed as booleans"` (recorder: no flags → `{ apply: false, ignoreTrashed: false }`; both flags → both true).
  - `"pruneText without apply lists the candidates, the total and the next command"` — contains each id and filename, `humanBytes(bytes)`, and `femtocms media prune --apply`; with zero items it says nothing to prune.
  - `"pruneText with apply says what moved, how to undo (trash restore) and how to free space (trash empty)"`.
  - `"usageText shows D1 and media sizes next to the free-tier limits"` — contains `500 MB` and `10 GB`, the in-use/unused/recent/trashed counts, and `unknown` when `database.bytes` is null.
  - `"humanBytes"` — `0 → "0 B"`, `1023 → "1023 B"`, `1536 → "1.5 KB"`, `8800000 → "8.4 MB"`.
  - commander wiring: `femtocms media prune --apply --ignore-trashed` and `femtocms usage` reach the right requests; `--json` prints the raw response.

- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** the commands (follow `media list` / `preview` in `content.ts`), then update `docs/reference.md`: CLI table rows for `media prune [--apply] [--ignore-trashed]` and `usage`; MCP tool lists (`prune_media` admin, `get_usage` all) and the role table row for deleting media (pruning is admin); HTTP API list; one paragraph in the trash/media section on what "in use" means (image fields, lists, Markdown links; revisions and website HTML not counted; 24-hour rule; prune moves to the trash, `trash empty` frees R2).

- [ ] **Step 4: Run** `npm run build && npm test` — Expected: all tests pass; `npm run typecheck` — exit 0.

- [ ] **Step 5: Commit**
```bash
git add cli/src/commands/content.ts cli/test/commands.test.ts docs/reference.md
git commit -m "feat(cli): media prune and usage; document them"
```
