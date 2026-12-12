# femtocms server rendering: one renderer, three hosts

Status: direction approved by the owner on 2026-12-13 ("はい、その方針で設計書書いて"). This document is the design; the open points are listed at the end.

## Intent

Today embed.js fills `data-femtocms` elements in the browser. Google renders that, but Bing, AI search crawlers and social link previews (OGP cards) mostly do not. So femtocms content on a landing page is close to invisible outside Google, and a shared article link shows no card.

The goal is for the HTML that leaves the server to already contain the content, without asking anyone to learn a new syntax. The embed markup people already write (`data-femtocms`, `data-femtocms-entry`, `<template>`, `data-field`, `data-if`, `data-class`, `data-href`, `data-each`) becomes the one contract. It is rendered in three places:

1. **Cloudflare (first priority).** The femtocms Worker can also serve the user's landing page and render the embeds on the way out.
2. **PHP hosting (second priority)**, such as Xserver: one `femtocms.php` file renders the same markup from the REST API, and `.htaccess` routes article URLs to it.
3. **The browser (as now)**: embed.js, for local work and any other host. Elements that a server has already rendered are left alone.

The owner's constraint: femtocms must not get in the way when it is used inside the owner's own projects (Astro and others). Site serving is therefore opt-in, and the renderer is a separate piece that other projects can call.

## Goals

- Pages served by femtocms (Cloudflare) or by `femtocms.php` arrive with the content, `<title>`, a canonical link and OGP tags already in the HTML.
- Content changes show up without a build: within the 60-second public cache. Scheduled publishing and `unpublishAt` take effect on time.
- One rendering contract, with shared test fixtures that every implementation must pass.
- When no site is attached, femtocms behaves exactly as 0.8.0 does (API, MCP, embed, feed, webhook).

## Non-goals

- A static site generator (`femtocms build`). It stays possible later on top of the same renderer, for Netlify, Vercel, GitHub Pages and similar hosts. The 0.8.0 rebuild webhook already covers rebuild triggers for those hosts.
- Any new template syntax, layouts, partials or a theme system.
- Managing custom domains. They are added in the Cloudflare dashboard, as now.
- Rendering private collections on public pages.

## Anti-goals

These would count as a failure even if the feature worked:

- femtocms writes into, or requires files in, a project the user did not ask it to touch: no config file, no dependency, no rewriting of the user's HTML.
- A site without `--site` loses `/` or any other path to femtocms.
- The three implementations drift apart, so the same HTML renders differently on Cloudflare, in PHP and in the browser.
- Drafts leak into public HTML.

## Approaches considered

- **A (chosen): the femtocms Worker also serves the landing page.**
  - The site folder is uploaded as Workers static assets. The Worker runs first for HTML and renders the embeds.
  - One deploy and one domain. It is the easiest thing for an AI or a person to set up.
  - Cost: the landing page is deployed through femtocms.
- **B: the landing page lives in the user's own Worker or Astro app and calls the femtocms renderer.**
  - Delivered as a by-product of A: the renderer is a library entry point. No extra hosting mode is built for it.
- **Static generation first.** Lost to A, because it needs a build step and a host build, and updates wait for the rebuild. It is kept as a later option.
- **femtocms serving article pages on its own domain without the user's HTML.** Rejected: the content would live on the wrong domain for search, and pages would not use the user's design.
- **Streaming HTMLRewriter only.** Rejected as the renderer: it cannot clone and repeat a `<template>` or read an element's inner markup, so it would mean a second, different implementation of the contract. Landing pages are small, so parsing the whole document is fine.

## The design

### 1. The rendering contract and the shared renderer

- **Extract the renderer from embed.js** (`worker/src/public/embed.client.js`, about 620 lines, DOM-based) into one module. It takes a document, the element, the loaded data and the environment (base URL, locale, preview token) and fills the element.
  - Fetching data and DOM-specific glue stay outside the module.
  - Both embed.js and the Worker are built from this one source. embed.js stays dependency-free and about its current size; a build step that inlines the module is fine.
- **The Worker uses a server-side DOM** (linkedom, or a smaller equivalent with the needed API: `<template>.content`, `cloneNode`, `querySelectorAll`, attributes, `textContent`, setting `innerHTML` for the CMS-rendered markdown).
  - Bundle-size budget: the Worker must stay well under the Free plan limit. Measure and record the size.
  - If a DOM library cannot fit, stop and report; do not write a second renderer.
- **Server-rendered markers.** A rendered element gets `data-femtocms-rendered`, and embed.js skips it.
  - A rendered list with `data-pager="more"` keeps a working "Load more" button. embed.js wires it and continues from the number of items rendered.
  - Empty and not-found states render as embed.js would (the `data-empty` message).
- **Shared fixtures** (`spec/render/`): cases of input HTML + API JSON + environment → expected HTML, compared after normalizing whitespace and attribute order.
  - The Worker renderer runs them in vitest.
  - embed.js runs them through the same module in vitest.
  - The PHP renderer runs them in CI with php-cli.
  - The fixtures cover every attribute in docs/reference.md "Templates: your own markup" and "Article page", plus escaping (HTML in data stays text) and unsafe URLs being dropped.

### 2. Cloudflare: serving a site (approach A)

- **Opt-in.**
  - `femtocms deploy --site <dir>` uploads `<dir>` as static assets. The folder is remembered in `.femtocms/`, so later `deploy` and `upgrade` keep the site; `--site none` detaches it.
  - `femtocms dev --site <dir>` serves the same folder locally, rendered the same way.
  - Without `--site` nothing changes from 0.8.0.
- **Paths femtocms keeps**, published as a list in docs/reference.md: `/api/*`, `/mcp`, `/media/*`, `/feed/*`, `/embed.js`, `/preview/*`, `/oauth/*`, `/.well-known/*`. Everything else belongs to the site.
  - With a site attached, `/` is the site. The site-info JSON that `GET /` returns today moves to `GET /api`, which works in both modes.
  - A site file under a kept path is a deploy error that names the file.
- **Request flow.**
  - Non-HTML assets are served as plain assets.
    - Use `runWorkerFirst` patterns so they do not run the Worker where possible; otherwise pass them straight to `env.ASSETS.fetch`.
    - Builder: pick the cheaper of the two, explain why, and note the cost per request on Workers Free.
  - For an HTML response:
    1. read it;
    2. parse it;
    3. render every `data-femtocms` / `data-femtocms-entry` element, reading data through core functions with a public context (no HTTP call to itself), with the same visibility as the public API;
    4. serialize.
- **Article pages.**
  - *Query style works as is.* `news.html?slug=spring-sale` renders `news.html` with that slug, as embed.js does today.
  - *Path style* reuses the existing article page; there is no new file convention. The URL shape lives only in the collection `href` (0.8.0), and the template is the page that already holds that collection's `data-femtocms-entry`.
    - **At deploy (and `dev --site`), the CLI builds a route table.** It scans the site's HTML files for `data-femtocms-entry="<collection>"` elements. It skips elements with a fixed `data-slug`, and skips `single` collections. For each collection found that has an `href` with a `{slug}` or `{id}` placeholder, it maps the path of `href` to that page: `/news/{slug}` → `news.html`. The table is shipped with the Worker (for example as a JSON asset or binding).
    - **Deploy errors**, each naming the files: two or more pages hold an entry embed for the same collection; or two collections' patterns overlap. Collections without `href` get no route and keep working with `?slug=`.
    - **At request time:**
      1. A real file wins: `/news/about` with `news/about.html` present serves that file.
      2. Otherwise the path is matched against the table. `/news/spring-sale` gives `slug = spring-sale` and renders `news.html` with that key on its `data-femtocms-entry` element; other embeds on the page render as usual.
      3. No match → the site's 404.
    - The same page opened as `news.html?slug=spring-sale` renders the same way, and its canonical link points to the path-style URL, so search engines see one URL per entry.
  - Not found or not visible → HTTP 404 with the page rendered in its empty state (`data-empty`).
  - **PHP uses the same idea:** `.htaccess` sends `/news/<slug>` to `femtocms.php?page=news.html&slug=<slug>`. Static hosts keep query style in the browser.
- **Head tags on article pages**, only when the page does not already have them:
  - `<title>`, following the existing `data-document-title` rule;
  - `<link rel="canonical">`;
  - `og:title`, `og:type=article`, `og:url`, `og:image` (the first image field) and `og:description` / `<meta name="description">` (a `description` text field if the collection has one, else a plain-text excerpt of the first markdown field, about 120 characters).
- **Caching and previews.**
  - Rendered public pages get `Cache-Control: public, max-age=60` and an ETag, like public API reads.
  - `?preview=<token>` renders the draft and returns `private, no-store` and `X-Robots-Tag: noindex`.
- **Library entry point (approach B).** Export a function for the user's own Worker or Astro middleware, for example `renderSite(response, { base, fetchData })` or `renderHtml(html, options)`. It takes an HTML response or string and returns it rendered, reading data over the public REST API from a femtocms base URL.
  - Ship it in the npm package as a separate export path (for example `femtocms/render`). Nothing is added to the user's project unless they import it.
  - docs/reference.md gets a short Astro example (middleware) and a plain Worker example.

### 3. PHP hosting (second priority; detailed in a follow-up design)

- **What it is.** One file, `femtocms.php`, for PHP 8.1+ with the DOM extension. It ports the renderer and reads the public REST API with a short file cache (60 s, in the system temp directory, so the PHP host does not call femtocms on every view).
  - It handles the same query-style and path-style article pages. `.htaccess` rules route `/news/<slug>` and HTML pages with embeds to it.
- **Distribution.** `femtocms php --out <dir>` writes `femtocms.php` and an example `.htaccess` into a folder the user names, and refuses to overwrite existing files.
- **The main risk.** HTML5 parsing differs between `\Dom\HTMLDocument` (PHP 8.4) and the older `DOMDocument` (libxml). The shared fixtures decide which PHP versions are supported.

### 4. embed.js changes

- Skip `[data-femtocms-rendered]` elements, but wire their "Load more".
- No path-style support in the browser: path style needs a server. On a static host, query style stays the way to make article pages.

## Constraints

- Free Cloudflare plan: the Worker bundle size limit and requests per day. Static assets are free when served without the Worker.
- No new runtime dependency for the CLI install beyond what the Worker bundle carries (the DOM library is bundled into the Worker, not installed by users).
- Same security rules as the API: public context, no drafts without a preview token, Markdown HTML as rendered by the CMS, everything else as text.
- English for code and docs.

## Decisions made after the builder check

The calls below are the designer's, not the owner's.

1. **Deploy tooling stays on cf.**
   - Build Output v1 can carry static assets: `@cloudflare/config` (cf 1.0/1.1) accepts an `assets` config with `directory`, `htmlHandling`, `notFoundHandling` and `runWorkerFirst`, plus an `assets` binding.
   - The builder confirms the exact `worker.config.json` shape with a local `cf deploy --prebuilt --dry-run`, as was done for crons.
   - If cf cannot carry assets after all, stop and report. Do not switch to Wrangler or raw API calls.
2. **Where the site folder is remembered.**
   - Next to the production link, which `.femtocms/` already holds. `.femtocms/` is femtocms's own folder: it is ignored by git automatically and is not the user's code, so this is not a write into the user's project.
   - Production also records that a site is attached; `GET /api` reports `site: true|false`.
   - If `deploy` or `upgrade` runs for a production that has a site attached, and the remembered folder is missing or the command runs from elsewhere, it refuses. The message says to pass `--site <dir>` or `--site none`. A Worker deploy must never silently take the site down.
3. **`href` stays an absolute http(s) URL template**, so feeds keep working. Path-style routing uses only the path of `href`.
   - The host is ignored, so workers.dev and any custom domains all work.
   - Only `{slug}` and `{id}` placeholders route. An `href` with other placeholders, no placeholder, or on a `single` collection gets no path routing.
   - The template page comes from the route table built at deploy (section 2), never from a file-name convention.
4. **CPU on Workers Free (10 ms).**
   - Rendered HTML is cached with the Cache API, per URL including the query, for the same 60 s as the public cache, so most views skip rendering.
   - The builder measures render time on a realistic landing page (about 30 KB of HTML, 3 embeds) and records it. If a cache miss does not fit comfortably on Free, stop and report.
5. **Same data as the API.**
   - The Worker calls the same core list and get functions the public API handler calls, with the same defaults: limit, sort, filter parsing, expand.
   - One test renders a fixture page in the Worker and compares it with rendering the public API's JSON for the same queries.
6. **Which files are rendered, and errors.**
   - Only HTML responses whose text contains `data-femtocms`; a cheap string check comes before parsing. Other HTML passes through untouched.
   - If rendering fails (unknown collection, database error), the original HTML is served with a console error, never a 5xx. embed.js then renders in the browser as before.
   - Clean URLs and the 404 page follow Workers static assets: `htmlHandling: "auto-trailing-slash"` and `notFoundHandling: "404-page"` (the site's own `404.html`).

## Order of work

1. The renderer module extracted from embed.js, plus `spec/render/` fixtures. embed.js and the Worker both pass them.
2. Site serving on Cloudflare: `--site`, the kept paths, `GET /api`, HTML rendering, path-style article pages, head tags, caching, preview, `dev --site`. Then the library entry point and docs.
3. PHP: `femtocms.php`, `femtocms php --out`, the `.htaccess` example, and fixtures in CI. This gets its own short design once 1 and 2 have settled the module boundary.

## Left to the builder

- The DOM library choice, within the size budget.
- The module boundary inside embed.js.
- The fixture format.
- How `runWorkerFirst` is set.
- The exact export name of the library entry point.
- How `.femtocms/` stores the site folder.

## Owner decisions (2026-12-13)

1. Path-style article pages reuse the existing article page through a route table built from `href` at deploy. There is no `[slug].html` convention.
2. The site-info JSON lives at `GET /api` in both modes. With a site attached, `/` is the site. Without one, `GET /` keeps returning the same JSON for now, so 0.8.0 clients keep working (a pointer to `/api` is fine).
