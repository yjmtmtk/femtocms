# News speed-ups (check, preset, guide) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an AI add news to a landing page faster: `femtocms check <file...>` verifies the embed without a browser, `collections create --preset news` creates the collection in one command, and `femtocms guide news` prints a short how-to.

**Architecture:** Three CLI additions in `cli/src`. The preset is data in a new `presets.ts` used by `collectionsCreate`. `check` reads HTML files with regular expressions and calls the site's public API (the URL from the page's `embed.js` script tag) with an injectable `fetch`. `guide` renders a fixed English text with the local site URL filled in, and a test proves its HTML passes `check`.

**Tech Stack:** TypeScript (Node ≥ 22.23), commander, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-10-femtocms-news-speedups-design.md` (Japanese). Background: `docs/superpowers/specs/2026-12-10-femtocms-local-dev-cf-design.md`.

## Global Constraints

- No new dependencies in `package.json` (`dependencies` stays `@clack/prompts`, `commander`, `yaml`).
- All user-facing text (CLI output, errors, hints, guide, README) is English. Code comments and test names are English.
- femtocms never writes to the user's site files. `check` only reads; `guide` only prints.
- `check` calls the public API without an API key (what a visitor's browser sees) and never uses the CLI connection (profile, `--local`, femtocms.json).
- Field names that always exist on entries: `id`, `slug`, `status`, `publishedAt`, `createdAt`, `updatedAt` (same as `BUILTIN` in `worker/src/public/embed.client.js`).
- Public API paths (no key): collection definition `GET <site>/api/collections/<name>` (404 when missing or not public); published entries `GET <site>/api/<collection>?limit=1` (response `{ items: [...] }`).
- The guide text is at most 60 lines.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run `npm test` and `npm run typecheck` before every commit; both must pass.

## Review Focus

1. An HTML comment containing `data-femtocms="x"` (commented-out markup) must not be checked as a live embed.
2. Attributes written with single quotes (`data-femtocms='news'`) and a script URL with a query string (`embed.js?v=2`) must be read the same as the plain forms.
3. Field names used inside a nested `<template data-each>` refer to array items, not entry fields, and must not produce "unknown field" errors; templates with a role (`data-pager`, `data-prevnext`, `data-empty`, `data-error`) use `data-page`, not fields, and are skipped.
4. A `data-href` that is an absolute URL (`https://…`) or root-relative (`/news.html?…`) cannot be resolved reliably from a file on disk: absolute → warning "not checked"; root-relative → resolved against the HTML file's folder, and a missing file is a warning, not an error.
5. When the site is unreachable (dev not running), every check that needs the API is replaced by one error naming the URL — not a cascade of misleading "collection not found" errors.

Each of these has a test in Task 2.

---

### Task 1: The `news` preset for `collections create`

**Files:**
- Create: `cli/src/presets.ts`
- Modify: `cli/src/commands/content.ts` (`CollectionsCreateOpts`, `collectionsCreate`, the `collections create` command)
- Test: `cli/test/commands.test.ts`

**Interfaces:**
- Produces: `export const PRESETS: Record<string, CollectionPreset>` and `export interface CollectionPreset { name: string; label: string; description: string; fields: { name: string; type: string; required?: boolean; maxLength?: number }[] }` in `cli/src/presets.ts`. Task 3 uses `PRESETS.news` (its name and field names) in the guide.
- `CollectionsCreateOpts` gains `preset?: string`.

- [ ] **Step 1: Write the failing tests** in `cli/test/commands.test.ts`, using the existing `recorder` fake:
  - `collections create --preset news posts the news definition`: `collectionsCreate(client, { preset: "news" })` sends `POST /api/collections` with JSON equal to
    ```json
    { "name": "news", "label": "News",
      "description": "Announcements on the landing page: a short title, an optional photo and a markdown body.",
      "fields": [ { "name": "title", "type": "text", "required": true, "maxLength": 80 },
                  { "name": "photo", "type": "image" },
                  { "name": "body", "type": "markdown" } ] }
    ```
  - `flags override the preset`: `{ preset: "news", name: "topics", label: "Topics" }` sends name `topics`, label `Topics`, and the preset's three fields.
  - `--field replaces the preset fields`: `{ preset: "news", field: ["title:text:required"] }` sends exactly one field.
  - `--preset with --file is an error`: rejects with a message containing `--preset` and `--file`; no request is sent.
  - `an unknown preset is an error naming the presets`: `{ preset: "blog" }` rejects with a message containing `Unknown preset "blog"` and `news`; no request is sent.
  - The preset object is not mutated by a call with overrides (call with `name: "topics"`, then with no overrides → name `news`).
- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts` — the new tests FAIL.
- [ ] **Step 3: Implement.** `cli/src/presets.ts` holds `PRESETS = { news: {...} }` with the values above. In `collectionsCreate`: if both `preset` and `file` → `throw new Error("Use either --preset or --file, not both")`; unknown preset → `throw new Error(\`Unknown preset "${p}". Available: ${Object.keys(PRESETS).join(", ")}\`)`; start `def` from a deep copy of the preset (`structuredClone`), then apply the existing flag overrides unchanged. Add `.option("--preset <name>", "Start from a built-in definition: news")` to `collections create`, and change its description to `Create a collection (flags override --preset or --file)`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(cli): collections create --preset news`.

---

### Task 2: `femtocms check <file...>`

**Files:**
- Create: `cli/src/commands/check.ts`
- Modify: `cli/src/index.ts` (register the command)
- Test: `cli/test/check.test.ts`

**Interfaces:**
- Consumes: `guarded`, `isJson` from `cli/src/commands/admin.ts`; `print` from `cli/src/output.ts`.
- Produces (Task 3's test uses `runCheck`):
  ```ts
  export type CheckLevel = "ok" | "warn" | "error";
  export interface CheckItem { level: CheckLevel; file: string; message: string }
  export interface CheckResult { ok: boolean; checks: CheckItem[] }   // ok === no "error" item
  export async function runCheck(files: string[], opts?: { fetchImpl?: typeof fetch }): Promise<CheckResult>;
  export function registerCheck(program: Command): void;
  ```
  `file` in each item is the path as given (or, for a linked article page, its path relative to the cwd).

Behavior (the spec §4.1 is the authority; these are the decisions it leaves to the plan):
- Strip `<!-- … -->` comments before scanning.
- Embed elements: any tag with `data-femtocms="…"` (list) or `data-femtocms-entry="…"` (article). Read its other attributes from the same start tag: list → `data-fields`, `data-sort`, `data-filter`, `data-href`; article → `data-param` (default `slug`), `data-fields`. Template fields: the `<template>` elements that are direct content of the embed element (up to its matching close tag is not required — take `<template>` blocks appearing after the start tag and before the next embed element or end of file), excluding role templates (`data-pager`, `data-prevnext`, `data-empty`, `data-error`); inside them collect `data-field`, `data-if` (strip leading `!`), `data-class` (space-separated), `{name}` placeholders in `data-href`, and `data-each`; for dotted paths only the part before the first `.` counts; skip everything inside a nested `<template data-each>` except its own `data-each` name.
- Field-name sources: `data-fields` (comma list), `data-sort` (comma list, strip leading `-`), `data-filter` (`&`-separated `name=…` or `name[op]=…`; the name is before `[` or `=`), `{name}` in `data-href`, and template fields. Known names: the collection's field names plus the built-ins. Unknown → error `Unknown field "<f>" in <attribute> (collection "<c>" has: <names>)`.
- Site URL: the `src` of the first `<script>` whose src path ends in `/embed.js` (ignore query/hash); site = src without `/embed.js` and query. No script but embed elements exist → error `No <script src=".../embed.js"> on this page`. Relative script src → resolve against nothing: error `embed.js must be loaded from an absolute URL`.
- Reachability: `GET <site>/embed.js`; network error or non-2xx → one error `Cannot reach <site>. Is femtocms dev running?` and skip every API check for that page (Review Focus 5).
- Per collection (cache per site+name across files): `GET <site>/api/collections/<name>`; 404 → error `Collection "<name>" does not exist or is not public`; 200 → ok line `Collection "<name>" found`. For list embeds: `GET <site>/api/<name>?limit=1`; zero items → warn `No published entries in "<name>" yet (drafts are not shown)`; otherwise ok `"<name>" has published entries`.
- `data-href` (list): placeholders checked as fields. Then: starts with `http:`/`https:`/`//` → warn `Link target <href> not checked (absolute URL)`. Otherwise split path and query; root-relative resolves against the HTML file's folder and a missing file is a warn; relative missing file is an error `Link target <path> does not exist`. When the file exists: it must contain `data-femtocms-entry="<same collection>"` (else error `<path> has no data-femtocms-entry="<c>"`); the query parameter whose value contains `{…}` must equal that element's `data-param` (default `slug`), else error `The link passes ?<p>= but <path> reads ?<param>=`. The linked page is then checked in full, once, even if also given on the command line.
- Local URL: site hostname `127.0.0.1` or `localhost` → warn `embed.js points at the local server (<site>); change it to the production URL before publishing`.
- A file with no embed elements → warn `No femtocms embeds found`. A file that cannot be read → error.
- Command: `program.command("check <files...>").description("Check the femtocms embeds in HTML files without a browser")`. Human output: one line per item, prefix `✓ ` / `! ` / `✗ `, then `<file>: <message>`; last line `All checks passed` or `<n> problem(s) found`. `--json` prints the `CheckResult`. Exit code 1 when `ok` is false: set `process.exitCode = 1` after printing (do not call `process.exit`, so output flushes; tests read and reset `process.exitCode`). `--json` output goes to stdout in both cases.

- [ ] **Step 1: Write the failing tests** in `cli/test/check.test.ts`. Use a temp folder for HTML files and a fake `fetchImpl` serving: `GET http://127.0.0.1:8787/embed.js` 200; `GET /api/collections/news` → `{ name: "news", fields: [{name:"title",type:"text"},{name:"photo",type:"image"},{name:"body",type:"markdown"}] }`; `GET /api/news?limit=1` → `{ items: [{ id: "e_1", slug: "a" }] }`; anything else 404. Tests (names as given; each asserts `ok` and the levels/messages):
  - `a list with a linked article page passes` — index.html with `<div data-femtocms="news" data-fields="publishedAt,title" data-href="news.html?slug={slug}"></div>` + script; news.html with `<article data-femtocms-entry="news" data-prevnext></article>` + script → `ok: true`, no error items, a warn for the local URL.
  - `a missing collection is an error`; `an unknown field in data-fields is an error`; `unknown fields in data-sort, data-filter and template data-field are errors` (one test per source is fine).
  - `no published entries is a warning, not an error`.
  - `a missing article page is an error`; `an article page for another collection is an error`; `a param mismatch is an error` (`data-href="news.html?id={id}"` vs default `slug`).
  - `an unreachable site gives one error and no collection errors` (fetch throws) — Review Focus 5.
  - `no embed.js script is an error`.
  - `commented-out embeds are ignored` — Review Focus 1.
  - `single quotes and a query string on embed.js are read` — Review Focus 2.
  - `fields inside template data-each and role templates are not checked` — Review Focus 3.
  - `absolute data-href is a warning; root-relative missing file is a warning` — Review Focus 4.
  - `the CLI prints ✓/!/✗ lines and exits 1 on errors` — via `buildProgram().parseAsync([... "check", file])` with `fetch` stubbed (`vi.stubGlobal`), capturing stdout, and `--json` prints the result object.
- [ ] **Step 2: Run** `npx vitest run cli/test/check.test.ts` — FAIL.
- [ ] **Step 3: Implement** `cli/src/commands/check.ts` and register it in `buildProgram` (`registerCheck(program)` after `registerDeploy`).
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(cli): femtocms check verifies page embeds without a browser`.

---

### Task 3: `femtocms guide news`, the dev pointer, and README

**Files:**
- Create: `cli/src/commands/guide.ts`
- Modify: `cli/src/index.ts` (register), `cli/src/commands/deploy.ts` (`devSummaryLines`), `README.md`
- Test: `cli/test/guide.test.ts`, existing dev-summary assertions in `cli/test/deploy.test.ts` if they compare the whole summary

**Interfaces:**
- Consumes: `PRESETS` (Task 1); `runCheck` (Task 2); `findLocalDir`, `readLocalState` from `cli/src/deploy/local.ts`.
- Produces:
  ```ts
  export const GUIDE_TOPICS: string[];                       // ["news"]
  export function guideText(topic: string, siteUrl: string, isLocal: boolean): string;  // throws on unknown topic
  export function guideHtml(siteUrl: string): { list: string; article: string };      // the two HTML snippets the guide prints
  export function registerGuide(program: Command): void;
  ```

Guide content (`news`), in this order, English, ≤ 60 lines, plain Markdown:
1. Start the local site in the background: `femtocms dev` (it keeps running; it prints the API URL and admin key). Stop it by sending SIGTERM or SIGINT to the femtocms process (the local server stops with it).
2. `femtocms collections create --preset news` (fields: title, photo, body — list them from `PRESETS.news`). One line on adding a field later with `collections update news --file …`.
3. Add entries: `femtocms entries create news --set title="…" --set body="…" --slug … --publish` (use the real flags from `entries create`).
4. The list snippet for the landing page and the article page `news.html` — exactly `guideHtml(siteUrl)`: list = `<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>`; article = `<article data-femtocms-entry="news" data-document-title data-prevnext></article>`; each followed by `<script src="<siteUrl>/embed.js" defer></script>`.
5. CSS hooks: `.fcms-list .fcms-item .fcms-link .fcms-date .fcms-title` (list), `.fcms-entry .fcms-body .fcms-prevnext .fcms-prev .fcms-next` (article); built-in styles are low-priority `:where()` rules, so the site's CSS wins.
6. Verify without a browser: `femtocms check index.html` (it follows the link to news.html).
7. Publishing is done by a person: `femtocms deploy` (do not run it yourself); then replace the local URL in the pages.

URL: `registerGuide` uses the local site of the current folder (`findLocalDir(process.cwd())` + `readLocalState`) → `http://127.0.0.1:<port>`, `isLocal = true`; otherwise `http://127.0.0.1:8787` and `isLocal = false`, and the text adds one line: replace it with the API URL `femtocms dev` prints. `femtocms guide` with no topic prints the topic list; an unknown topic is an error naming the topics.

- [ ] **Step 1: Write the failing tests** in `cli/test/guide.test.ts`:
  - `the news guide fits in 60 lines and mentions every step` — `guideText("news", "http://127.0.0.1:8787", true)` has ≤ 60 lines and contains `femtocms dev`, `SIGTERM`, `--preset news`, `entries create news`, `--publish`, `data-femtocms="news"`, `data-femtocms-entry="news"`, `femtocms check index.html`, `femtocms deploy`, `.fcms-item`, and every field name of `PRESETS.news`.
  - `the guide's HTML passes check` — write `<html><body>${list}</body></html>` to index.html and `${article}` to news.html in a temp folder from `guideHtml("http://127.0.0.1:8787")`, run `runCheck([index.html])` with a fake API whose `news` collection has exactly `PRESETS.news.fields` and one published entry → `ok: true` and no error items.
  - `the guide uses the given site URL` — `guideText("news", "http://127.0.0.1:9999", true)` contains `http://127.0.0.1:9999/embed.js`; with `isLocal=false` it contains the "replace it" line.
  - `an unknown topic is an error naming the topics`.
  - In `cli/test/deploy.test.ts`: the dev summary contains `Next: femtocms guide news`.
- [ ] **Step 2: Run** `npx vitest run cli/test/guide.test.ts cli/test/deploy.test.ts` — FAIL.
- [ ] **Step 3: Implement** `guide.ts`, register it, and add to `devSummaryLines` just before the "When you are ready to publish" line: `"Next: femtocms guide news shows the steps to add news to a page."` followed by `""`.
- [ ] **Step 4: README.** In the CLI section add short entries for `femtocms guide news`, `femtocms check <file...>` (what it checks, exit code), and `collections create --preset news` (fields). Keep the existing collection-definition example. English only.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck`, `npm run build` — PASS. Smoke: `node dist/cli/index.js guide news | head`.
- [ ] **Step 6: Commit** `feat(cli): femtocms guide news, and dev points to it`.
