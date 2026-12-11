# femtocms: refactor 1 — smaller, no wrangler at run time

Date: 2026-12-12. Agreed in conversation with the owner. Target release: 0.6.0.

Background documents (committed with this one; read them for line numbers and evidence):
- `2026-12-12-femtocms-refactor-survey.md` — read-only survey of the whole codebase (findings F-x.y).
- `2026-12-12-femtocms-miniflare-spike.md` — throwaway spike that ran `femtocms dev` on miniflare
  directly (code on branch `spike/miniflare-dev`, not to be merged).

## Intent

femtocms reached a feature plateau at 0.5.0 (users and roles, revisions, scheduled publish, media
prune and usage, OAuth for MCP). Before adding anything else, make it smaller and simpler, in line
with the project's rules: very small (removing beats adding), still general-purpose, the AI is the
UI, and no backward compatibility before 1.0.

Two goals:
1. Remove leftovers, dead code and duplication found by the survey, and two features that no longer
   earn their keep.
2. Stop using wrangler to run the local site. `femtocms dev` runs the prebuilt Worker on miniflare
   directly. cf 1.x (the official Cloudflare CLI) does not run a dev server itself; it hands local
   serving to the Vite plugin or wrangler, both of which wrap miniflare + workerd. femtocms ships an
   already-built Worker, so it only needs the "run it" part, which is miniflare.

## Goals

### A. Survey first batch (behaviour-preserving unless stated)
1. Remove the 0.3/0.4 compatibility leftovers (F-6.1 to F-6.4): removed templates/attributes in
   `check.ts`, the embed's `REMOVED_TEMPLATES`, the 0.3 import branches in `transfer.ts`, the
   siteOf repair checks, and their tests. `femtocms check` stops warning about 0.3 names.
2. Delete `scripts/smoke.mjs` (F-6.10).
3. Dead-code sweep (F-6.5 to F-6.9) exactly as listed in the survey's first batch item 3.
4. Fold `0002_oauth.sql` into `0001_init.sql` (F-4.1), drop `oauth_codes.user_id` (F-4.2), remove the
   "migratable" schema state (states left: new, current, newer, mismatch), and replace the
   rebuild-procedure generator with one short message (F-4.3). An existing 0.5.0 database (local or
   production) now reads as "mismatch". The message says what to do: export, then rebuild
   (production: `femtocms destroy`, then `femtocms deploy`; local: delete the local state), then import.
   Say this once in docs/reference.md.
   *Decided (builder check):* `SCHEMA_VERSION` becomes **3** and the folded `0001_init.sql` inserts
   `'3'`, so a 0.5.0 database (version 2, `oauth_codes.user_id NOT NULL`) reads as "mismatch",
   never "current" or "newer". The schema check runs before any migration is applied (runner and
   remote alike), so an old `d1_migrations` table with rows for 0001 and 0002 is never acted on.
5. One home for duplicated helpers (F-6.11): `isObject`, the id regexes, `invalid()`, `r2Key`, the
   not-found errors.
6. Shared front-door logic moves into core (F-2.1 to F-2.6). No operation table that drives both MCP
   and HTTP (the survey judged it not worth it now).
7. Bug fix: add `usage` to `RESERVED_COLLECTION_NAMES` (F-6.12), with a test that creating a
   collection named `usage` is refused.

### B. Feature decisions (owner's calls)
1. **Remove** the `after` / `before` cursors on entry lists (HTTP query params, MCP `list_entries`
   arguments, CLI flags, `cursorLookup` and friends in `core/query.ts`, docs, tests). Paging is
   `limit` / `offset`.
2. **Remove** fetching media by URL during import (the server-side fetch in `core/transfer.ts`).
   Import uploads media from local files only. Keep `upload_media` / `media upload --url` (a
   separate, kept feature).
   *Decided (builder check), the import contract:* the server is the single check. `POST
   /api/import` accepts a media record only when its object is already in R2 (uploaded by the CLI
   with PUT before the import, or already present, e.g. a retried deploy transfer); otherwise it
   fails with an error that names the media id and file name and says to upload the file first.
   The `url` field in an import payload is ignored (export keeps emitting it; `export` uses it to
   download files). The CLI uploads the local files it finds and adds no check of its own.
3. **Keep** both preview paths (the `/preview/:token` page and `?preview=` on the real site through
   the embed). They serve different needs.
4. **Keep** the template-less embed ("two lines of HTML"), but make it one render system: the
   built-in markup becomes default templates run through the template path (F-5.4). The default
   HTML output stays the same where feasible; any difference is listed in the release notes and the
   embed docs, and the DOM tests are updated to match.

### C. miniflare instead of wrangler for the local site
Follow the spike's "Recommended design for the real change" with these decisions:
1. **Delivery:** fetched on demand, like wrangler today:
   `npx -y -p miniflare@<exact version> node <dist/cli/local-runner.mjs>` via the existing
   `npxSpec()` (no shell). miniflare is not a dependency or optionalDependency of the package.
   `FEMTOCMS_MINIFLARE=<path to an installed miniflare package>` is the offline / pinned-elsewhere
   override (replaces `FEMTOCMS_WRANGLER`, which is removed).
2. **Pin** one exact miniflare version that this change is tested with. Add a test that the pin's
   workerd supports `COMPATIBILITY_DATE`.
3. **One local runner** (`local-runner`, built into `dist/cli/`, about 120 lines) does all local
   database work: schema check, applying `worker/migrations/*.sql` with the same `d1_migrations`
   bookkeeping cf/wrangler use, bootstrap SQL, the owner-key query; then serves. Modes for `dev`
   (prepare + serve) and for deploy's local reads (prepare/query, no serve). Result of the checks
   goes back as one JSON line on stdout before serving.
4. **All local access goes through the runner.** `femtocms dev` no longer resolves or runs cf or
   wrangler. cf is used only for remote work (deploy, upgrade, destroy, remote schema check).
5. **Required miniflare options** (from the spike; each was a real failure): `rootPath` set to the
   bundle's own folder; options passed through `convertV4MiniflareOptions`; `cf: false`; host
   `127.0.0.1`; persistence in the existing `.femtocms/state/v3` with the same D1 id, so state
   written by today's cf + wrangler flow is read as is.
6. **Files in the site folder:** `.femtocms/wrangler.json` is no longer written; dev deletes a stale
   one. No `.wrangler/` cache folder appears.
7. **Docs:** README and reference say the first `dev` downloads miniflare (the local Workers
   runtime, about 217 MB installed, mostly workerd), not wrangler; the "Which tools" and security
   lines are updated; `FEMTOCMS_MINIFLARE` documented; `FEMTOCMS_WRANGLER` gone.
8. **Tests:** rewrite the dev/transfer tests that mock wrangler (`cli/test/deploy.test.ts`,
   `local.test.ts`, `tools.test.ts`); add one integration test that starts the runner from an
   unrelated working directory against a temp state folder, using the repo's own miniflare.

## Non-goals
- Survey findings outside the first batch: front-door result shape and hint wording (F-2.7, F-2.8),
  the operation table, collection ids by name (F-4.4), Worker minify and ajv stubbing (S-1, S-2),
  splitting large files beyond what the items above do. Later, separately.
- Dev-only tooling that still uses wrangler: `scripts/build-worker.mjs` and
  `worker/vitest.config.ts`. `@cloudflare/vitest-plugin` depends on wrangler anyway, so it stays in
  `node_modules`; these can move off it later.
- Regex (`pattern`) and `minLength` validation, Vite-plugin based dev, a PHP port, a hosted service:
  discussed, not part of this.

## Anti-goals
- Any change to what the HTTP API, MCP tools or CLI do, other than B1, B2, the A1 `check` warnings,
  the A4 schema message, and the A7 reserved name. A refactor that quietly changes an answer is a
  failure even if tests pass.
  *Decided (builder check):* "what they do" means behaviour: status codes, result shapes, which
  requests succeed or fail. Wording may change where A6 moves a check or rewrites text (F-2.4 CLI
  error text now comes from the server, F-2.6 MCP instructions with the same meaning, F-2.2 one
  fewer CLI request). Every wording change is listed in the release notes.
- Making `npx femtocms` heavier for people who never run `dev`.
- Writing more files into the user's site folder than today.

## Constraints
- All of today's tests stay green except those that test removed behaviour; those are deleted, not
  skipped. Typecheck clean.
- Node versions unchanged (miniflare's floor is below femtocms's).
- The two background documents are committed with this design.

## Approaches considered (for C)
| | Pros | Cons |
|---|---|---|
| **miniflare direct (chosen)** | Runs the prebuilt bundle as is; warm start ~0.5 s; 217 MB; can apply migrations itself, so dev needs no cf; no files in the site folder | Lower-level API marked "for tool creators"; option shape changed in v5 (handled by the v4 adapter); pin needed |
| Cloudflare Vite plugin 2.0 (cf's recommended path) | Officially recommended for Worker projects; no wrangler | Builds code we ship prebuilt; warm start 1.6–2 s; 256 MB; writes a Vite cache into the site folder; cannot apply migrations (cf still needed) |
| `cf dev` | The official command | Needs package.json, two config files and 256 MB node_modules in the user's folder; rejects `--local` / `--persist-to` |
| Keep wrangler | No work | 281 MB; wrangler is the older tool; wrangler.json in the site folder; slower start (~5.4 s) |

The Vite plugin would become the right tool only if femtocms ever let users compile their own code
into the Worker (plugins); that is not planned.

## Left to the builder
- Task order, how to split commits, and where exactly helpers land in core.
- The runner's file name and internal shape, the SQL splitter (must cope with the real migration
  files; no trigger bodies today).
- The exact miniflare version to pin (a stable release, tested here, and old enough not to trip an
  npm `min-release-age` setting).
- Wording of the new schema-mismatch message and docs, keeping the decided content.
