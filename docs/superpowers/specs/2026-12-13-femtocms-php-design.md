# femtocms on PHP hosting: a thin file that makes pages look static

Status: direction approved by the owner on 2026-12-13. The approach is the thin "static disguise", approach A below. Follows docs/superpowers/specs/2026-12-13-femtocms-server-render-design.md (released in 0.9.0).

## Intent

Many landing pages live on shared PHP hosting such as Xserver, not on Cloudflare. They should get the same thing 0.9.0 gives Cloudflare sites: HTML that already contains the content, `<title>`, canonical and OGP, so that search engines, AI crawlers and link previews see it.

The owner's framing: PHP stays small and acts as if the pages were static. It does not render. It asks the femtocms Worker to render (the same renderer as 0.9.0), keeps the result for a minute, and serves it like a file.

## Goals

- Pages served through `femtocms.php` arrive rendered, exactly as the Cloudflare site would render them, because the same code renders them.
- `femtocms.php` is small (target: about 150 lines). It runs on PHP 8.1+ with the curl extension or `allow_url_fopen`, and on Apache with mod_rewrite (Xserver and most shared hosts).
- Most views are served from the cache. The Worker is called at most once a minute per page.
- If the Worker cannot be reached, visitors still get a page: the last cached copy, or the raw HTML that embed.js then renders.

## Non-goals

- A PHP port of the renderer. That was approach B, rejected: a second implementation, drift, and 1000+ lines.
- Nginx-only hosts. Document the rewrite rules in prose; no generated config.
- Static generation.

## Anti-goals

These would count as a failure even if the feature worked:

- femtocms overwrites a user's existing `.htaccess`, config or pages.
- The key, the config or the cache is readable from the web.
- A draft leaks into a cached public page.
- A PHP-hosted page renders differently from the same page on Cloudflare.

## Approaches considered

- **A (chosen): a thin PHP proxy and cache; the Worker renders.**
  - The Worker gets a render endpoint. `femtocms.php` posts the page's HTML to it and caches the answer.
  - One renderer, no drift, and PHP stays tiny.
  - Cost: one round trip to the Worker on a cache miss (about 0.1–0.3 s), and those Worker requests count against the plan.
- **B: port the renderer to PHP** (`\Dom\HTMLDocument`, PHP 8.4+). Rejected for size and drift.
- **PHP-specific templates.** Rejected: new syntax.

## The design

### 1. Worker: `POST /api/render`

- **Access.**
  - Needs a valid key of any role, reader included, so the endpoint cannot be used as a free public rendering service.
  - It reads only what the public can see. A key does not unlock drafts here; drafts render only with a preview token passed in the body, as on the site.
- **Request.** JSON `{ html, url, route?, preview? }`.
  - `html`: the page source, at most 1 MB.
  - `url`: the page's public absolute URL, used for canonical, `og:url` and dates.
  - `route`: `{ collection, key }` for path-style article pages, or `{ key }` for query style.
  - `preview`: a preview token.
- **Response.**
  - The rendered HTML as `text/html; charset=utf-8`.
  - The HTTP status the site would send: 200, or 404 for a missing article.
  - `X-Femtocms-Rendered: 1` or `0`. `0` means there was nothing to render, or rendering fell back.
  - `Cache-Control: private, no-store`, because PHP does the caching.
- **Implementation.** The same path 0.9.0 uses for site pages (`renderHtml` with the core loader and the head tags). Any error answers with the original HTML and `X-Femtocms-Rendered: 0`, never a 5xx for a render problem.

### 2. `femtocms.php` (ours, replaceable)

- **Configuration** comes from `femtocms-config.php` next to it (the user's file, never overwritten). It holds the femtocms base URL, the key, the site root (default: the folder of `femtocms.php`) and the cache folder (default `femtocms-cache/`).
- **Request flow.**
  1. Take `page` (a path relative to the site root) and optional `key` from the query string; `.htaccess` sets them.
     - Reject anything outside the site root, not ending in `.html`, containing `..`, or pointing at a dotfile or dot-folder → 404.
  2. Read the file. If it does not contain `data-femtocms`, send it unchanged (with `Last-Modified`) and stop.
  3. If the request carries `preview`, call the Worker with it and send the answer with `private, no-store` and `X-Robots-Tag: noindex`. Never cache it.
  4. Cache key: page path, key, and the file's modification time. A fresh entry (under 60 s) is sent as is, with its stored status.
  5. Otherwise POST to the Worker (10 s timeout). The public URL is built from the request's scheme, host and path.
     - On success, store `{status, html}` atomically: write to a temp file, then rename.
     - On failure, send the stale entry if there is one, else the raw HTML. embed.js renders that.
  6. Send `Content-Type: text/html; charset=utf-8`, `Cache-Control: public, max-age=60`, the status, and a weak ETag of the body. Answer `If-None-Match` with 304.
- **Cache hygiene.** Entries older than a day are removed opportunistically: on about 1 % of misses, delete files older than 24 h.

### 3. `.htaccess` (the user's file, generated once)

- Turn on rewriting.
- Deny web access to `femtocms-config.php` and `femtocms-cache/`; the cache folder also gets its own `.htaccess` with `Require all denied`.
- **Path-style article routes**, from the same scan as `deploy --site`: every `list` collection whose `href` path holds one `{slug}` or `{id}` maps to the page that holds its article embed. Example: `RewriteRule ^news/([^/]+)/?$ femtocms.php?page=news.html&key=$1 [L,QSA]`.
- **HTML pages and directory indexes** go through `femtocms.php` when the file exists: `*.html`, `/` → `index.html`, `dir/` → `dir/index.html`. PHP passes pages without embeds straight through.
- Static files (CSS, images, JS) are never touched.

### 4. CLI: `femtocms php --out <dir>`

- Run from the project linked to production (a profile with an admin key).
- It scans `<dir>` for pages, as `deploy --site` does, against production's collections.
- **Files it writes into `<dir>`:**
  - `femtocms.php`: always replaced when it carries femtocms's header line. A file with that name but without the header is refused.
  - `femtocms-config.php`: written only if missing. The CLI creates or reuses a reader user `site-render` and a key labeled `femtocms.php`, and writes the key into it. It prints that the key is a credential, and how to revoke it.
  - `.htaccess`: written only if missing. If one exists, it writes `.htaccess.femtocms` beside it and prints the lines to merge. It never edits the user's file.
  - `femtocms-cache/.htaccess`.
- It prints what it wrote, what it skipped and why, and the upload steps: upload the folder with FTP or the host's file manager; check one page with `curl`.
- Rerunning it after a collection's `href` changes regenerates `.htaccess.femtocms` with the new routes. The user's own `.htaccess` stays untouched.

### 5. embed.js

No change. Server-rendered elements are already skipped, and "Load more" still works.

## Constraints

- PHP 8.1+, Apache with mod_rewrite, and outbound HTTPS from PHP (curl, or `allow_url_fopen` as the fallback).
- The key is never in a web-readable file; `femtocms-config.php` returns an array and outputs nothing.
- English for code and docs. `femtocms.php` has no dependencies and no Composer.

## Tests

- **Worker endpoint:** auth, size limit, route and preview handling, 404 status, the error fallback, no drafts without a token, and output identical to the site renderer for the 0.9.0 fixtures.
- **PHP:** run with php-cli in vitest when `php` is on PATH (skipped otherwise, and always run in CI: GitHub runners have php). Start `femtocms.php` under `php -S` against a fake Worker. Cover:
  - path rejection;
  - pass-through;
  - a cache hit and a miss;
  - a stale entry served when the Worker is down;
  - preview never cached;
  - status codes;
  - ETag and 304.
- **CLI:** the files written, nothing overwritten, `.htaccess.femtocms` when `.htaccess` exists, route lines, and the key created once.

## Left to the builder

- The exact `femtocms.php` structure.
- The cache file format.
- The header line marking the file as femtocms's.
- How the PHP test harness fakes the Worker.

## Real-world check before release

- Deploy a test femtocms on Cloudflare.
- Run `femtocms.php` with `php -S` locally against it (no PHP host needed). Check rendered output, a path route, the 404, the cache, and the Worker-down fallback.
- Delete the test site afterwards.
- A check on real Xserver needs the owner's server and is optional.
