# Server Rendering (phases 1–2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One renderer for the embed markup, shared by embed.js and the Worker. With `--site <dir>`, the femtocms Worker also serves a landing page with embeds rendered server-side. Path-style article pages come from a route table built from `href`.

**Architecture:**
- The DOM rendering in `worker/src/public/embed.client.js` moves to `worker/src/render/core.js`, an ES module with no globals and a factory taking `document`.
- The browser glue (fetching, the pager, refresh) stays in embed.js, which becomes a build artifact: esbuild bundles the glue and core into a minified IIFE.
- The Worker parses HTML with linkedom, runs the same core with in-process data loaders, and serializes.
- The site is uploaded as Workers static assets. A deploy-time scan of the site folder produces the route table and the `runWorkerFirst` list.

**Tech Stack:** TypeScript, Hono, Workers static assets, linkedom 0.18 (bundled into the Worker), esbuild, vitest (workers pool + happy-dom), cf 1.x Build Output, miniflare 5.

**Spec:** docs/superpowers/specs/2026-12-13-femtocms-server-render-design.md

## Global Constraints

- **Contract:** the embed markup in docs/reference.md ("Embed", "Article page", "Templates: your own markup") is the contract. Its observable browser behavior does not change for pages that were not server-rendered.
- **embed.js:** stays dependency-free in the browser, minified, and within +15% of its current size. `window.femtocms = { refresh, more }` is kept.
- **Paths femtocms keeps:** `/api` and `/api/*`, `/mcp` and `/mcp/*`, `/media/*`, `/feed/*`, `/embed.js`, `/preview/*`, `/oauth/*`, `/.well-known/*`. A site file under one of them is a deploy error that names the file.
- **Without `--site`:** behavior equals 0.8.0. `GET /` still returns the site JSON, and `GET /api` returns the same JSON plus `siteServing: false`.
- **Data:** rendered data comes from the same core functions the public API uses (`readCollectionEntries`, `getEntryRecord` + `presentEntry`, `readEntryWithPreview`), with the same `parseListParams` input.
- **Caching:** public rendered pages get `Cache-Control: public, max-age=60` and a weak ETag; the Cache API keeps them per full URL for 60 s. `?preview=` gives `private, no-store` and `X-Robots-Tag: noindex`, and is never cached.
- **Failures:** a render failure serves the original HTML (console.error), never a 5xx.
- **Real Cloudflare:** dry runs only.
- **Commits:** end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A page served by the Worker, then loaded with embed.js:** rendered elements are not rendered twice. A rendered list with `data-pager="more"` loads page 2 from the right offset with the original `<template>`.
2. **Trust:** HTML inside entry data stays text in server output, as in the browser. Only `entry.html[field]` (CMS markdown) is markup, and unsafe `href` values are dropped.
3. **Dates:** server output uses UTC unless `data-time-zone` (on the element, or `<html>`) names an IANA zone. Without this, a JST site shows the wrong day near midnight.
4. **Route table:** a real asset beats a route (`/news/about` with `news/about.html`). An unknown slug gives 404 with the page in its empty state. `news.html?slug=x` gets the path-style canonical.
5. **Deploy safety:** `deploy` or `upgrade` against a production with a site, but without a folder, refuses. A site file under a kept path refuses.

---

### Task 1: Extract the renderer; embed.js becomes a bundle; shared fixtures

**Files:**
- Create: `worker/src/render/core.js`, `worker/src/render/core.d.ts`, `worker/src/public/embed.browser.js` (the glue, an ES module)
- Create: `scripts/embed.mjs` with `buildEmbed(): string`. It runs esbuild with bundle, IIFE, minify, target es2017 and the `/* femtocms embed */` banner. It replaces `scripts/minify-embed.mjs`.
- Generate (git-ignored): `worker/src/public/embed.client.js`, written by `writeEmbed()` from `build:worker` and from `worker/vitest.config.ts` before the workers pool starts.
- Modify: `scripts/build-worker.mjs` (inline the generated file as is; the self-check compares with `buildEmbed()`), `cli/test/deploy.test.ts:949-960`, `.gitignore`
- Create: `spec/render/*.json`, each case being `{ name, html, env: { locale?, timeZone?, pageUrl, routeKey? }, data: { "<request key>": <API JSON or null> }, expected }`
- Test: `worker/test-dom/embed.test.ts` (loads `buildEmbed()` output instead of the raw source), `worker/test-dom/render-fixtures.test.ts`

**Interfaces:**
- Produces: `createRenderer({ document, warn }) → { listRequest(el), entryRequest(el, key), requestKey(req), listSearch(req): URLSearchParams, renderList(el, body, { keepTemplate }), renderEmpty(el), renderEntry(el, body), documentTitle(baseTitle, item), moreButton(el, show), itemTemplate(el) }`.
  - `listRequest` returns `{ kind: "list", collection, limit, sort, filter, expand, pager }` or null.
  - `entryRequest` returns `{ kind: "entry", collection, key, expand }` (`key` "" means single) or null.
  - `requestKey(req)` is the fixture key, for example `list:news?limit=5&sort=-publishedAt` or `entry:news/a?expand=author`.
- Produces: `renderDocument(document, { load(req) → Promise<body|null>, pageUrl, routeKey, preview }) → Promise<{ rendered: number, entry: object|null }>`, in `worker/src/render/document.js`. It is used by fixtures, the Worker and the library. It sets `data-femtocms-rendered` on each element. For pager lists it also sets `data-femtocms-offset` and `data-femtocms-total`, keeps the item `<template>` as the last child, and adds the `button.fcms-more` markup.

- [ ] **Step 1: write the failing fixture test** `render-fixtures.test.ts`. For every `spec/render/*.json` it:
  1. parses `html` with happy-dom;
  2. runs `renderDocument` with `load = req => data[requestKey(req)]`;
  3. normalizes whitespace and expects `document.body.innerHTML` to equal `expected`.

  Fixtures, at least:
  - a default list with `data-href`;
  - a template list with `data-if` / `data-class` / `data-each` / `<img>`;
  - an expanded reference `author.name`;
  - a markdown `html` field in an entry (markup) next to a list (source text);
  - HTML in a title staying text;
  - a `javascript:` href dropped;
  - empty, with `data-empty`;
  - an entry not found → empty;
  - a single collection with no key;
  - a pager list (offset/total attributes, template kept, button present);
  - `data-time-zone="Asia/Tokyo"` turning 2026-11-26T20:00:00Z into 2026/11/27 for `ja`.
- [ ] **Step 2:** run `npx vitest run worker/test-dom` → FAIL (no module).
- [ ] **Step 3:** move every pure function out of embed.client.js into `core.js`.
  - `document.createElement` becomes `env.document.createElement`, and the WeakMap/WeakSet state goes per renderer.
  - Add `data-time-zone` (element, then `<html>`) to `formatDate` via `toLocaleDateString(locale, { timeZone })`.
  - Write `document.js`, and write `embed.browser.js` with the same browser behavior as today:
    - skip `[data-femtocms-rendered]` elements for rendering, but hydrate their pager from the attributes and the kept template;
    - one delegated click listener per pager element.
  - Delete the old source; `.gitignore` gets the generated path.
- [ ] **Step 4:** add `scripts/embed.mjs` and wire `build-worker.mjs` and `worker/vitest.config.ts` to generate `embed.client.js` first. Switch `embed.test.ts` to `new Function(buildEmbed())()`. Add a test that a server-rendered pager list in the DOM loads page 2 at `offset = data-femtocms-offset` without re-rendering page 1.
- [ ] **Step 5:** `npm run build:worker && npx vitest run` → PASS. Record the embed.js size, before and after, in the ledger.
- [ ] **Step 6: commit** `refactor: one renderer module for embed.js and the server; shared render fixtures`

### Task 2: Server DOM in the Worker

**Files:**
- Create: `worker/src/site/render.ts`
  - `renderHtml(html, opts) → Promise<{ html, entry, rendered }>`: parses with linkedom, runs `renderDocument`, serializes, and keeps the doctype.
  - `coreLoader(ctx, preview?)`: `load(req)` through the public-API core functions with `parseListParams(listSearch(req))`. A not-found entry becomes null.
- Modify: `package.json` (linkedom devDependency, already installed)
- Test: `worker/test/site-render.test.ts`

**Interfaces:**
- Consumes: Task 1's `renderDocument`, `requestKey`, `listSearch`.
- Produces: `renderHtml(html: string, opts: { load, pageUrl: string, routeKey?: string, preview?: string })` and `coreLoader(ctx: Ctx, preview?: string)`.

- [ ] **Step 1: failing tests**, run in the workers pool:
  - every `spec/render` fixture through `renderHtml` gives `expected` (same normalization);
  - `coreLoader` against a seeded D1 returns bodies equal to `SELF.fetch("/api/...")` JSON for the same list and entry requests (published, scheduled hidden, expired hidden, expand);
  - a draft is visible only with a valid preview token.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run → PASS. `npm run build:worker`; record the dist/worker/index.js raw and gzip size in the ledger. Stop if gzip > 2.5 MB.
- [ ] **Step 5: CPU:** add `scripts/bench-render.mjs` (node). It renders a generated 30 KB page with 3 embeds (list 10 items with a template, entry with markdown, single) 200 times and prints the median and p95 ms. Record the numbers. Stop and report if the median is above 8 ms.
- [ ] **Step 6: commit** `feat: server-side rendering of embed markup in the Worker (linkedom)`

### Task 3: `GET /api`, kept paths, assets in Build Output

**Files:**
- Modify: `worker/src/index.ts` (`GET /api` returns the `GET /` JSON plus `siteServing: boolean`; `site` already holds the site name, so the spec's `site: true|false` is named `siteServing`), `worker/src/env.ts` (`ASSETS?: Fetcher; SITE_ROUTES?: SiteRoutes`)
- Create: `worker/src/site/paths.ts`: `KEPT_PATH_PATTERNS: string[]` and `isKeptPath(path): boolean`
- Modify: `cli/src/deploy/build-output.ts`
  - `BuildOutputSite.site?: { dir: string; routes: SiteRoutes; workerFirst: string[] }`;
  - copy `dir` into `workers/default/assets/`;
  - add `env.ASSETS {type:"assets"}` and `env.SITE_ROUTES {type:"json", value}`;
  - set `assets: { htmlHandling: "auto-trailing-slash", notFoundHandling: "404-page", runWorkerFirst: [...KEPT, ...workerFirst] }`.
- Test: `worker/test/root.test.ts`, `cli/test/build-output.test.ts`

**Interfaces:**
- Produces: `type SiteRoutes = { pattern: string; collection: string; param: "slug" | "id"; page: string }[]`, in `worker/src/site/routes.ts`, shared by the CLI and the Worker:
  - `pattern` is the path template from `href`, for example `/news/{slug}`;
  - `page` is the asset path of the template page, for example `news.html`.

- [ ] **Step 1: failing tests:**
  - `GET /api` returns the JSON with `siteServing: false`, and `GET /` is unchanged;
  - `writeBuildOutput` with `site` writes the assets, both bindings and the assets block, and the `runWorkerFirst` list starts with the kept patterns;
  - without `site`, the output is unchanged from today.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run → PASS. Then, in `.tmp/`, `writeBuildOutput` with a 2-file site and `npx -y cf@1 deploy --prebuilt --dry-run` (account from `CLOUDFLARE_ACCOUNT_ID`, dry run only) → it reads the assets and lists `env.ASSETS` and `env.SITE_ROUTES`. Paste the lines into the ledger.
- [ ] **Step 5: commit** `feat: GET /api site info and static site assets in the Build Output`

### Task 4: Serving and rendering site HTML in the Worker

**Files:**
- Create: `worker/src/site/serve.ts`: `serveSite(c): Promise<Response>`
- Modify: `worker/src/index.ts`: when `env.ASSETS` is set, `GET`/`HEAD /` and `notFound` for GET/HEAD go to `serveSite`; otherwise as today.
- Test: `worker/test/site-serve.test.ts`, using a miniflare assets setup in the vitest config, or `ASSETS` stubbed with a Fetcher over an in-memory file map. Pick whichever the workers pool supports, and record a ruling.

**Interfaces:**
- Consumes: `renderHtml`, `coreLoader`, `SiteRoutes`, `isKeptPath`.
- Produces: `assetPathFor(page: string): string` (`news.html` → `/news`, `a/index.html` → `/a/`, `index.html` → `/`), plus head-tag injection: `addHeadTags(document, { entry, collection, canonical })`.

- [ ] **Step 1: failing tests:**
  - an HTML asset with an embed is rendered (content present, `data-femtocms-rendered`);
  - an HTML asset without `data-femtocms` passes through byte-identical, and so does a CSS asset;
  - `?preview=<valid>` renders the draft with `private, no-store` and `noindex`;
  - a public render has `public, max-age=60` plus an ETag, and a matching `If-None-Match` gives 304;
  - a second request is served from the Cache API (spy that render ran once), and a preview request is never cached;
  - a render error (unknown collection in the embed, or a throwing loader) serves the original HTML with status 200;
  - an entry page gets `<title>` per `data-document-title`, canonical, `og:title`, `og:type`, `og:url`, `og:image` (first image), and `og:description` / `meta description` (a `description` text field, else a 120-character plain excerpt of the first markdown). Tags already present in the page are not duplicated.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run → PASS.
- [ ] **Step 5: commit** `feat: the Worker serves an attached site and renders its embeds`

### Task 5: Route table and path-style article pages

**Files:**
- Create: `cli/src/site/scan.ts`: `scanSite(dir, collections: { name; kind; href? }[]) → { routes: SiteRoutes; workerFirst: string[]; problems: string[] }`
- Modify: `worker/src/site/serve.ts` (route matching after a 404 from ASSETS)
- Test: `cli/test/site-scan.test.ts`, `worker/test/site-serve.test.ts`

**Interfaces:**
- Consumes: `SiteRoutes`, `assetPathFor`, `isKeptPath`.
- Produces: `matchRoute(routes, path) → { route, key } | null`.

- [ ] **Step 1: failing tests (scan):**
  - finds `data-femtocms-entry="news"` in `news.html`; ignores elements with `data-slug` and single collections;
  - `href` `https://x.test/news/{slug}` gives the route `/news/{slug}` → `news.html`;
  - an `href` with another placeholder or none gives no route;
  - two pages for one collection, or overlapping patterns, are problems naming the files;
  - a file under a kept path is a problem;
  - `workerFirst` holds the served paths of every HTML file containing `data-femtocms` (`/`, `/news`, ...) plus each route pattern as a glob (`/news/*`).
- [ ] **Step 2: failing tests (serve):**
  - `/news/spring-sale` renders `news.html` with that slug;
  - `/news/about` with `news/about.html` present serves that file;
  - an unknown slug gives 404 with the page in its empty state;
  - `/news.html?slug=spring-sale` (served at `/news?slug=…`) has canonical `<origin>/news/spring-sale`;
  - a path matching no route gives the assets 404.
- [ ] **Step 3:** run → FAIL. **Step 4:** implement. **Step 5:** run → PASS.
- [ ] **Step 6: commit** `feat: path-style article pages from a route table built from href`

### Task 6: `--site` in deploy, upgrade and dev

**Files:**
- Modify: `cli/src/deploy/local.ts` (`LocalState.site?: string`, a path relative to the project folder; validated)
- Modify: `cli/src/commands/deploy.ts`
  - `--site <dir|none>`;
  - read the collections (with `href`) from the target site's API;
  - `scanSite`; problems abort before anything is created or changed;
  - pass `site` to `writeBuildOutput`;
  - remember the folder;
  - refuse when production reports `siteServing: true` (`GET /api`) and no folder is given or remembered, or the remembered folder is missing, with the message from the spec.
- Modify: `upgrade` (same refusal and same site handling) and `cli/src/commands/deploy-local.ts` / `cli/src/local-runner.ts` / `cli/src/deploy/local-server.ts`
  - `dev --site <dir>`: the runner gets `assets: { directory, binding: "ASSETS", run_worker_first, assetConfig }` plus a `SITE_ROUTES` binding.
  - The route table is rebuilt at each `dev` start; files changed while dev runs are served fresh, and routes need a restart. Document this.
- Test: `cli/test/deploy.test.ts`, `cli/test/local-runner.test.ts`, `cli/test/local-server.test.ts`

- [ ] **Step 1: failing tests:**
  - deploy with `--site` writes assets and remembers the folder; the next deploy without the flag keeps it;
  - `--site none` detaches (no assets, state cleared);
  - a scan problem aborts before any cf call;
  - production `siteServing: true` with no folder → refusal, before any cf mutation;
  - upgrade does the same;
  - the dev runner config carries assets and routes when a site is remembered or given.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS.
- [ ] **Step 5: commit** `feat: femtocms deploy/upgrade/dev --site`

### Task 7: Library export, docs, changelog

**Files:**
- Create: `render/index.ts` (package entry):
  - `renderHtml(html, { base, url, fetch? })` and `renderResponse(res, opts)`, using `fetch` against `<base>/api`;
  - built by tsup to `dist/render/index.js` (platform neutral, linkedom bundled).
- Modify: `package.json` `exports` (`"./render"`), `tsup.config.ts`, `docs/reference.md`
  - **Docs to add:**
    - a new "Serving your site" section: `--site`, kept paths, rendering, path-style pages and the route table, head tags, caching, preview, `dev --site`, `data-time-zone`, and "what stays in the browser";
    - an "Embed" note about `data-femtocms-rendered`;
    - `GET /api` in the HTTP section;
    - a "Use the renderer in your own project" section with Astro middleware and plain Worker examples.
- Modify: `CHANGELOG.md` (`## Unreleased`)
- Test: `cli/test/render-export.test.ts`, which imports `dist/render/index.js` after a build, or the source with fetch mocked, and renders a fixture.

- [ ] **Step 1:** failing test. **Step 2:** FAIL. **Step 3:** implement plus docs. **Step 4:** PASS, then the full gate.
- [ ] **Step 5: commit** `feat: femtocms/render for your own Worker or Astro; docs`
