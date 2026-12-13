# femtocms PHP hosting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pages on PHP hosting arrive rendered: a thin `femtocms.php` posts the page to the Worker's render endpoint, caches the answer for 60 s and serves it like a static file.

**Architecture:**
- **Worker:** `POST /api/render` (any valid key) runs the 0.9.0 site renderer (`renderHtml` + `coreLoader` with a public ctx + head tags) on posted HTML.
- **PHP:** `cli/assets/femtocms.php` (shipped in the package) does path checks, pass-through, file cache, stale fallback, ETag/304 and preview.
- **CLI:** `femtocms php --out <dir>` scans the folder with `scanSite`, writes `femtocms.php`, `femtocms-config.php` (new reader key), `.htaccess` (or `.htaccess.femtocms`) and `femtocms-cache/.htaccess`, never overwriting the user's files.

**Tech Stack:** TypeScript (Hono Worker, commander CLI, vitest), PHP 8.1+ (no dependencies), Apache mod_rewrite.

**Spec:** docs/superpowers/specs/2026-12-13-femtocms-php-design.md

## Global Constraints

- **`femtocms.php`:** PHP 8.1+, no Composer, curl with an `allow_url_fopen` fallback, about 150 lines.
- **Worker request:** `html` at most 1 MB; `url` an absolute http(s) URL; the response carries `X-Femtocms-Rendered: 1|0` and `Cache-Control: private, no-store`.
- **Visibility:** the render endpoint reads only public data (public ctx); drafts only with a preview token.
- **Error handling:** render errors answer with the original HTML and `X-Femtocms-Rendered: 0`, never a 5xx.
- **CLI file ownership:**
  - `femtocms.php` is replaced only when it carries the femtocms header line;
  - `femtocms-config.php`, `.htaccess` and `femtocms-cache/.htaccess` are written only if missing;
  - an existing `.htaccess` gets `.htaccess.femtocms` beside it instead.
- **Credentials:** a reader user `site-render` (created or reused) and a key labeled `femtocms.php`, created only when the config is written. Keys are never printed.
- **Cache:** 60 s freshness, keyed by page, key and the file's mtime; atomic writes (temp file + rename); prune files older than 24 h on about 1 % of misses.
- **Language:** English code and docs. Commits end with the Co-Authored-By line.

## Review Focus

1. Path traversal or a dotfile through `?page=` (`../`, `%2e%2e`, absolute paths, `.env`, `femtocms-config.php`, a page not ending in `.html`). Expect 404.
2. A preview request must never write or read the cache, and must always be `private, no-store` with noindex.
3. Worker unreachable: serve a stale entry if one exists, else the raw HTML with status 200. Never a PHP error page.
4. A reader key posting a draft page without a token gets public content only.
5. Rerunning `femtocms php --out` on a folder that already has the config and `.htaccess` changes nothing of the user's, creates no new key, and refreshes `.htaccess.femtocms`.

---

### Task 1: Worker `POST /api/render`

**Files:**
- Create: `worker/src/site/render-endpoint.ts`
- Modify: `worker/src/http/routes.ts` (register before `/:c`), `worker/src/core/ids.ts` (reserve `render`)
- Test: `worker/test/render-endpoint.test.ts`

**Interfaces:**
- Produces: `renderEndpoint(c)`. Body `{ html, url, route?: {collection?, key}, preview? }`. Response: HTML text with the site's status, `X-Femtocms-Rendered`, and `Cache-Control: private, no-store`.
- The canonical rule matches site serving: a routed collection gets its path URL; otherwise the page with `?slug=`. The route table is not known on this side, so the URL `femtocms.php` sends already carries the path-style URL, and `route.collection` says which collection the key belongs to.

- [ ] **Step 1: Write the failing tests.**
  - 401 without a key; 200 with a reader key.
  - `bad_request` for a missing html, html over 1 MB, or a relative url.
  - A page without embeds comes back unchanged with `X-Femtocms-Rendered: 0`.
  - A list page renders, and the output equals `serveSite` for the same page and data.
  - A keyed article via `route` renders with canonical equal to `url` (path style).
  - A missing key gives 404 with the empty state.
  - A draft without a token stays empty; with a preview token it renders.
  - An exception in the loader gives the original HTML and `X-Femtocms-Rendered: 0` with status 200.
  - The collection name `render` is reserved.
- [ ] **Step 2: Run them** with `npx vitest run worker/test/render-endpoint.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Parse the JSON with the existing helper and validate it (`invalid()` issues).
  - `renderHtml(html, { load: coreLoader(createCtx(env, origin, "public"), preview), pageUrl: url, route, canonical })`.
  - For `canonical`: when `route.collection` is set, use the article's slug (or id) in `url`'s path segment; else the default.
  - Status: 404 when `article && !article.item`.
- [ ] **Step 4: Run them again.** Expected: PASS. Then run the whole suite.
- [ ] **Step 5: Commit:** `feat: POST /api/render renders a posted page with the site renderer`.

### Task 2: `femtocms.php`

**Files:**
- Create: `cli/assets/femtocms.php`, `cli/test/php.test.ts`
- Modify: package.json `files`, if needed, to ship `cli/assets`

**Interfaces:**
- Consumes: Task 1's endpoint.
- Produces: the file the CLI copies, with the header line `<?php // femtocms.php — generated by femtocms; replaced by "femtocms php --out". Do not edit.` and config keys `base`, `key`, `root`, `cache` from `femtocms-config.php` (`return [...]`).

- [ ] **Step 1: Write the failing tests.**
  - Each test starts a fake Worker (node http) and `php -S 127.0.0.1:<port> -t <tmp site>` with a router script that sets `$_GET` the way the `.htaccess` rules would.
  - The whole file is skipped when `php` is not on PATH.
  - Cases:
    - `page=../x.html`, `page=.env`, `page=femtocms-config.php`, `page=a.txt` → 404;
    - a page without embeds is sent as it is, and the fake is not called;
    - a page with embeds is rendered by the fake (it records the body: html, url, route);
    - a second request within 60 s does not call the fake;
    - after the file's mtime changes, the fake is called again;
    - fake down + a stale cache → the stale copy; fake down + no cache → the raw HTML with 200;
    - `preview=t` → the fake is called every time, nothing is written to the cache dir, and the response is `private, no-store` + noindex;
    - a 404 from the fake is passed through;
    - ETag present, and `If-None-Match` → 304.
- [ ] **Step 2: Run them.** Expected: FAIL (the file is missing).
- [ ] **Step 3: Implement `femtocms.php`** (about 150 lines; curl, falling back to `file_get_contents` with a stream context).
- [ ] **Step 4: Run them again.** Expected: PASS. Then run the whole suite.
- [ ] **Step 5: Commit:** `feat: femtocms.php serves PHP-hosted pages rendered by the Worker, cached like files`.

### Task 3: CLI `femtocms php --out <dir>`

**Files:**
- Create: `cli/src/commands/php.ts`
- Modify: `cli/src/index.ts`
- Test: `cli/test/php-command.test.ts`

**Interfaces:**
- Consumes: `scanSite(dir, collections)` from cli/src/site/scan.ts, `FemtoClient`, `resolveProfile`.
- Produces: `runPhpCommand({ client, dir, log, profileUrl }) → { written: string[], skipped: {file, reason}[], routes }` and `htaccessFor(routes) → string`.

- [ ] **Step 1: Write the failing tests.** Use a fake client that records requests.
  - A fresh dir gets all four files.
  - The config holds `base` = the profile URL and the key from `POST /api/users/site-render/keys`. The user is created with role reader, or reused on `conflict`. The key is not printed.
  - A second run creates no key and leaves the config, `.htaccess` and the cache `.htaccess` byte-identical. It replaces `femtocms.php` (header present).
  - A `femtocms.php` without the header → error, nothing written.
  - An existing `.htaccess` → `.htaccess.femtocms` is written and the lines to merge are printed.
  - The route lines come from `href` (`RewriteRule ^news/([^/]+)/?$ femtocms.php?page=news.html&key=$1 [L,QSA]`), plus rules for the html pages and directory index, and denies for the config and cache.
  - `--local` is refused (a PHP host cannot reach 127.0.0.1).
  - Scan problems are reported and stop the command.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it and register the command.**
- [ ] **Step 4: Run them again.** Expected: PASS. Then run the whole suite.
- [ ] **Step 5: Commit:** `feat: femtocms php --out writes femtocms.php, its config and .htaccess`.

### Task 4: Docs and guidance

**Files:**
- Modify: `docs/reference.md` (new "PHP hosting" section; `POST /api/render` in the HTTP API; `femtocms php` in the CLI table; `render` in the reserved names), `cli/src/commands/guide.ts`, `worker/src/mcp/server.ts` instructions, `README.md`, `CHANGELOG.md` (Unreleased)
- Test: `cli/test/guide.test.ts`, `worker/test/mcp.test.ts`, and the MCP instructions fixture

- [ ] **Step 1: Write the failing assertions** for the guide and the MCP text. Cloudflare → `deploy --site`; a PHP host → `femtocms php --out`; other hosts → embed.js.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Write the docs and wording.**
- [ ] **Step 4: Run the full gate.**
- [ ] **Step 5: Commit:** `docs: PHP hosting`.
