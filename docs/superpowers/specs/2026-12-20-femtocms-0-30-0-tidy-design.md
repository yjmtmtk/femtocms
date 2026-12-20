# femtocms 0.30.0 design: one dependency out, seams tidied

Against main 0f008d0 (0.29.0 released). Sources: the approved draft (design0300) and the audit (findings F3, F4, F6, F7,
F8, F9, F12, F13). Owner decisions (binding, they override the draft):

1. Keep `yaml`, but only for Markdown front matter in `entries create/update --file` (no change there). Collection
   definitions are JSON only: a `.yaml`/`.yml` file, or a file that is not JSON, is refused with a message naming JSON.
2. Drop `@clack/prompts`: deploy's three questions become the existing non-interactive paths only. `cf auth login` and
   the workers.dev registration (both hand the terminal to `cf`) stay.
3. Q2 = A: a feed item's description is the `description` field when it has a value, else the body HTML as today.
4. Q3 = A: an `href` placeholder that names nothing is refused, including an update that renames or removes a field
   `href` uses while `href` stays as it was.
5. Q4 = A: the headline is `title`, then the slug, then the id, everywhere. One table of field names in §Fields.
6. `check` compares entry links with `href` (warnings only); no fallback that adds links.
7. "database version" in user-facing text (internal names, the settings key and CHANGELOG history unchanged);
   `/api/me` `limits` → `caps` with no alias; "HTTP API" wording.
8. Docs: visitor column; short notes for the MCP admin reach (F3), expiry and limits held by keys (F4), signed media
   links and preview links as credentials of their own (F9); one prune line about private files.
9. Version 0.30.0, CHANGELOG `## 0.30.0 (2026-12-20)`, action-needed notes in cli/assets/upgrade-notes.json.

Philosophy: very small, remove before add; never silently ignore a mistaken input; refinement over compatibility.

No migration, no database version change (stays 14). `femtocms/render` does not change.

---

## 1. Deploy and destroy never ask (`@clack/prompts` removed)

### 1.1 Today (verified on 0f008d0)

`@clack/prompts` is loaded only in cli/src/commands/deploy.ts (`Prompter`, `CANCELLED`, `clack()`, `clackPrompter`,
lines 34-65). Three questions:

| # | Where | Question | Non-terminal path today |
|---|---|---|---|
| a | `pickAccount` (deploy.ts:81-95), called from `provision` | choose the Cloudflare account when the login reaches several and neither `--account`, `CLOUDFLARE_ACCOUNT_ID` nor the saved site's account decides | throws `Several Cloudflare accounts are available. Pass --account <id> (or set CLOUDFLARE_ACCOUNT_ID).` + the list |
| b | `provision` → `ensureBucket(run, bucket, accountId, waitEnter, log, timing)` (cli/src/deploy/cloudflare.ts:136-188) | "Press Enter once R2 is enabled" (loops) | provision's callback throws `R2 is not enabled on this Cloudflare account. Enable it at https://dash.cloudflare.com/<id>/r2/overview, then run the command again` |
| c | `runDestroy` (deploy.ts:390-412) | type the Worker name | requires `--confirm <worker-name>`; a mismatch logs `The input did not match. Nothing was deleted`, returns `false`, exit 0 |

`ProvisionOpts.prompt` flows through `DeployOpts` (deploy-local.ts:17, `Omit<ProvisionOpts, "name">`). The CLI actions
pass `prompt: clackPrompter` (deploy.ts:719, :751).

### 1.2 Change

- **(a)** `pickAccount` loses its `prompt` parameter. Several accounts with no decider always throws the existing text
  (unchanged): `Several Cloudflare accounts are available. Pass --account <id> (or set CLOUDFLARE_ACCOUNT_ID).\n<list>`.
  `terminal` stays in its options object (it is used by `loggedInAccounts` for `cf auth login`).
- **(b)** `ensureBucket` loses the `waitEnter` parameter: `ensureBucket(run, bucket, accountId, log, timing)`. When R2
  is not enabled it throws, instead of logging and waiting:
  `R2 is not enabled on this Cloudflare account. Enable it at https://dash.cloudflare.com/<accountId>/r2/overview (it works within the free tier, but Cloudflare may ask you to add a payment method), then run the command again`
  (the log line it printed before is folded into this message and removed). The function no longer loops for R2; the
  loop stays only for the recently-deleted-bucket retry. Its doc comment says it stops with the URL.
- **(c)** `runDestroy` loses `prompt` and `terminal`. Without `confirm`: throws
  `<warning>\nTo delete it, pass --confirm <workerName> (the Worker name). Nothing was deleted`. With a `confirm` that,
  trimmed, is not the Worker name: throws
  `--confirm "<given>" does not match the Worker name "<workerName>". Nothing was deleted` (non-zero exit through
  `guarded`; before, exit 0 with `{ destroyed: false }`). `runDestroy` returns `Promise<void>`; the CLI action prints
  `{ "destroyed": true }` with `--json` after it returns.
- Remove `Prompter`, `CANCELLED`, `clack()`, `clackPrompter`, `ProvisionOpts.prompt`, and every `prompt:` argument.
  `terminal` stays on `ProvisionOpts`/`runUpgrade` (for `cf auth login` and workers.dev).
- Texts: `accountHelp` ends `…with several accounts and neither, the command lists them and stops)`. `destroy`
  description: `Delete the Worker, D1 database and R2 bucket on Cloudflare (requires --confirm <worker-name>)`;
  `--confirm <worker-name>` help: `The Worker name, to confirm (nothing is deleted if it does not match)`. The
  `ProvisionOpts.account` comment: "…else a login with several accounts stops with the list".
- package.json: remove `@clack/prompts` from `dependencies`; package-lock.json updated by `npm uninstall`;
  tsup.config.ts:6 comment names `commander, yaml`.

### 1.3 Docs

docs/reference.md: the deploy account sentence ("otherwise it asks") → "otherwise it lists them and stops: pass
`--account <id>`"; the destroy sentences (`destroy` table row and §destroy "After you type the Worker name (or pass
`--confirm <worker-name>`)") → "With `--confirm <worker-name>` (required; nothing is deleted without it or when it does
not match)". The intro bullet "deploy, upgrade and destroy may be run by an AI" stays. README.md: R2 "prints the
dashboard link and waits" → "prints the dashboard link and stops; run `deploy` again once R2 is enabled". Any other
"asks"/"type the Worker name" wording about these three questions in README, reference, guide.ts or CLI help goes.

### 1.4 Tests

cli/test/deploy.test.ts: delete `fakePrompt` and every `prompt:` argument; the account cases with `select:` become
"several accounts, no decider → throws naming `--account` and listing both", with `terminal: true` too; saved and
single account still pass. R2 not enabled → throws with the dashboard URL even with `terminal: true` (no Enter).
destroy without `confirm` → throws naming `--confirm` and nothing is deleted (with `terminal` gone); mismatch → throws
`does not match`, nothing deleted. The dependency test expects `["commander", "yaml"]` and that `@clack/prompts` is
not in `dependencies`.

### 1.5 Breaks

| Who | What | Action |
|---|---|---|
| A person at a terminal whose login reaches several accounts, first deploy of a name | stops with the list instead of a menu | `deploy --account <id>`; a saved site keeps its account |
| First deploy on an account without R2 | stops instead of waiting | enable R2, run `deploy` again (D1 is reused by name) |
| `destroy` at a terminal | no name prompt | `destroy --confirm <worker-name>` |
| Scripts reading `{ destroyed: false }` | a mismatch now exits non-zero | check the exit code |

---

## 2. Collection definitions are JSON only

### 2.1 Today

cli/src/commands/content.ts `readDefinition` (:32-43): `.json` → `JSON.parse`, anything else → `parseYaml`. Messages at
:54/:61 say "(JSON or YAML)"; help at :816/:823 "Definition file (.json / .yaml / .yml)". `yaml` is also used for front
matter (`splitFrontMatter`, :308-321): that stays exactly as it is.

### 2.2 Change

- `readDefinition(path)`: when `extname(path).toLowerCase()` is `.yaml` or `.yml`, throw before reading:
  `<path> is YAML. Collection definitions are JSON only: write the same keys as JSON (femtocms guide news prints an example)`.
  Any other file is read and parsed with `JSON.parse`; a parse error throws
  `<path> is not valid JSON (collection definitions are JSON only): <reason>`. So YAML content in a `.txt` file is
  refused too. The existing "is not an object" check after parsing stays.
- :54 → `Pass --file with the collection definition (JSON) to create`; :61 → `Pass --file with the collection
  definition (JSON) to update with`. Help at :816/:823 → `Definition file (JSON)`. The doc comment of `readDefinition`
  says JSON only.
- `yaml` stays in package.json (front matter). Nothing else imports it.

### 2.3 Docs

reference.md: the definition-file sentence drops "(YAML works the same way)"; the `collections` CLI row says
"(JSON; `femtocms guide news` prints one for news)". The `entries create --file` row (front matter) is unchanged. No
guide/preset text mentions YAML (verified).

### 2.4 Tests

cli/test/commands.test.ts: the `def.yaml` case becomes: `.yaml` and `.yml` (also `.YML`) are refused naming JSON and send
no request; a `def.txt` holding JSON is accepted; a `.json` file with invalid JSON says `is not valid JSON`; a `.txt`
holding YAML text is refused with `is not valid JSON`. Front-matter tests unchanged.

---

## 3. `href`: placeholders must name something; `check` compares entry links

### 3.1 Today

- `href` is validated for shape only (collection-def.ts:286-294, `hrefProblem` in worker/src/core/href.ts). Its
  placeholders are `/\{([A-Za-z][A-Za-z0-9_]*)\}/`: `{author.slug}` is not matched and stays literal in every link;
  `{nosuchfield}` expands to empty.
- `updateCollection` (collections.ts:582-588) only warns when an update renames or removes a field `href` uses.
- `check` (cli/src/commands/check.ts) checks `data-href` targets on disk (`checkLink`) but never compares them with the
  collection's `href`, though it already fetches `/api/collections/<name>`, whose public answer includes `href`.

### 3.2 Placeholder rule (worker)

Every `{…}` in an `href` must be an entry property (`id`, `slug`, `status`, `publishedAt`, `unpublishAt`, `createdAt`,
`updatedAt`) or a top-level field name of the resulting definition, and no `{` or `}` may stand outside such a pair.

- New pure function in href.ts: `hrefUnknown(href: string, fieldNames: string[]): string[] | "unbalanced"`:
  - Scan `/\{([^{}]*)\}/g`; each inner text that is neither an entry property nor in `fieldNames` is unknown (kept in
    order, once each, as written, e.g. `author.slug`, `` (empty)).
  - After removing every matched pair, a remaining `{` or `}` → `"unbalanced"`.
- Messages (issue `path: "href"`, `received: <href>`, error `validation_failed` "Invalid collection definition"):
  - unknown names: `href names something the collection does not have: {author.slug}, {nosuch}. href takes the collection's top-level field names and the entry properties id, slug, status, publishedAt, unpublishAt, createdAt, updatedAt`
  - unbalanced: `href has a "{" or "}" outside a placeholder such as {slug}`
  - on update, when `href` is not in the update (or is the same string as stored) and an unknown name is a field this
    update renames: `href uses {<from>}, and this update renames that field to "<to>": change href in the same update to use {<to>}`;
    when it is a top-level field this update removes: `href uses {<field>}, and this update removes that field: change or clear href in the same update`.
    One issue per such field; other unknown names still get the generic message.
- Where it runs:
  - `createCollection` and `import` (both through `parseCollectionInput(…, "create", …)`): checked against the
    definition's own top-level field names, when `href` is a string and shape-valid. Import refuses an export whose
    definition breaks it, like any other invalid definition.
  - `updateCollection`: when the update has `href` or `fields`, the resulting `href` (the update's, else the stored one)
    is non-null, and shape-valid, it is checked against the resulting top-level field names (`nextFields`), before
    anything is written. An update with neither `href` nor `fields` (label only) is not checked.
- The two warnings at collections.ts:582-588 (and `hrefFields` there if unused) go; the tests that expect them are
  replaced by refusal tests. `hrefFields` stays if sitemap.ts still uses it.

### 3.3 `check` warnings (CLI)

An **entry link** is a list embed's own `data-href` attribute, or the `data-href` of an element at item level in its
item `<template>` (not inside `data-each`, not a nested embed), whose placeholders are exactly one, and that one is
`{slug}` or `{id}`. Other links (`{code}`, `{category}`, `{url}`, dotted, none, several) are not compared.

With the collection's public answer (`href` string or null) from the request `checkApi` already makes:

- href is a string and the link is absolute (`http://`/`https://`), protocol-relative (`//…`) or root-relative (`/…`):
  compare after dropping a `#fragment` from both. Absolute: the whole link with the whole href. Protocol-relative: the
  link with href minus its scheme (`https:`/`http:`). Root-relative: the link with href minus its origin
  (`/^https?:\/\/[^/?#]*/`; an empty rest is `/`). Different → `warn`:
  `data-href "<link>" links "<collection>" entries to another address than the collection's href (<href>). Feeds, the sitemap and canonical URLs use href: make them the same`
- href is null: `warn`
  `"<collection>" has no href: its feed items have no links, the sitemap leaves it out, and its article pages get no path-style URLs. Set href (collections update) to the address its pages link to`
- A relative link (`news.html?slug={slug}`) is not compared (the page's own URL is unknown) and says nothing about href.
- Each message once per file (`once` in `checkApi`). Only when the site is reachable and the collection was read.
- The absolute-URL "not checked" warning of `checkLink` stays as it is.

### 3.4 Docs

reference.md `href` row (§Collections): "the same placeholders as the embed's `data-href` (…)" → "placeholders:
`{slug}` (the id when the entry has none), `{id}`, `{status}`, `{publishedAt}`, `{unpublishAt}`, `{createdAt}`,
`{updatedAt}`, and top-level field names; values are URL-encoded. A placeholder that names nothing (`{author.slug}`, a
missing field) is `validation_failed`, and so is an update that renames or removes a field `href` uses unless it changes
`href` too." Embed `data-href`: one sentence "Entry links should name the same address as the collection's `href`;
`femtocms check` warns when they differ, and when a linked list's collection has no `href`." The `check` section lists
the two new warnings in one line if it enumerates warnings.

### 3.5 Tests

Worker (collections or http tests): create with `{author.slug}`, `{nosuch}`, `{}` and a stray `}` → `validation_failed`
on `href` with the exact messages; `{slug}`, `{publishedAt}` and a top-level field pass. Update: renaming the field
`href` uses without changing `href` → refused with the rename message, nothing written (definition unchanged); same
update with `href` changed to the new name → saved; removing the field `href` uses → refused with the removal message;
label-only update on a collection is not checked. Import of a definition with an unknown placeholder → refused.
CLI check.test.ts: matching root-relative link → no warning; `/news.html?slug={slug}` vs href
`https://example.com/news/{slug}` → warn; trailing-slash difference → warn; `{id}` vs `{slug}` → warn; absolute match
→ no warning; `/contact/?item={code}` → not compared; relative link → not compared; template-level `data-href` compared;
href null on a linked list → warn; message once per file.

---

## 4. One headline rule and one field-name table

### 4.1 Today

| Role | Used by | Rule today | Where |
|---|---|---|---|
| Headline | page title, `og:title`, built-in heading | `data.title` | render (unchanged) |
| Headline | feed item `<title>` | `title` (type text) → first text field → slug → id | worker/src/core/feed.ts `itemTitle` |
| Headline | trash list `title`, revisions list `title`, activity `label` (public collections) | first text field → slug → id | revisions.ts `entryTitle` (used by trash.ts:40, revisions.ts:160, activity.ts `entryLabel`); activity.ts `ENTRY_TITLE_SQL` (used by trash.ts:50, :746) |
| Summary | `og:description`, meta description | `description` (trimmed, non-empty) → 120-char excerpt of the first Markdown field | render/head.ts (unchanged) |
| Summary | feed item `<description>` | HTML of the first `markdown` field | feed.ts |

### 4.2 Change

- `entryTitle(data, slug, id)` (revisions.ts; the `fields` parameter goes): `data.title` when it is a non-empty string,
  else `slug ?? id`. Callers updated (trash.ts, revisions.ts, activity.ts `entryLabel`).
- `ENTRY_TITLE_SQL` (activity.ts): in a public collection
  `CASE WHEN json_type(e.data, '$.title') = 'text' AND json_extract(e.data, '$.title') <> '' THEN json_extract(e.data, '$.title') END`,
  then `e.slug`, then `e.id`; in a private one `e.id`; cut to `LABEL_MAX` as today. Its doc comment updated.
- feed.ts: `itemTitle` is removed; the item title is `entryTitle(e.data, e.slug, e.id)`. Item description: when
  `e.data.description` is a string whose trim is non-empty, that trimmed text (XML-escaped, as plain text); else the
  first Markdown field's HTML as today; else none.
- `titleWarnings` (collections.ts) text:
  `Collection "<name>" has no field named "title": the page title (data-document-title), og:title, the built-in markup's heading, feed item titles and the names in the trash, revisions and activity log use "title" (without it, the slug or the id). To use them, rename the headline field in collections update: { "name": "title", "renamedFrom": "<its name>", … }.`
- Activity rows already written keep their labels.

### 4.3 Docs: the table

In reference.md §Fields, replace the paragraph "**A `title` field.** …Feeds keep their fallback (the first text field)."
with:

**Field names the site reads.** A few top-level field names have a meaning beyond the field itself:

| Name | Means | Read by | Without it |
|---|---|---|---|
| `title` | the headline | the page title (`data-document-title`), `og:title`, the built-in markup's heading, feed item titles, and the names in the trash, revisions and the activity log (the activity log shows the id for entries of a private collection) | the slug, then the id (pages keep their own title and get no `og:title`) |
| `description` | the summary | `og:description`, `<meta name="description">`, feed item descriptions | from the first `markdown` field: a 120-character excerpt (head tags), its HTML (feeds) |
| the first `image` field with a value | the picture | `og:image` | no `og:image` |
| the first `markdown` field | the body | the built-in article markup, the fallbacks above, `entries --file` | — |

A collection (list or single) without `title` gets a warning on `collections create` and on each `collections update`
that changes its fields, saying to rename the headline field with `renamedFrom`; `femtocms check` warns about a
`data-document-title` on an entry embed of such a collection.

§Feeds: the two item bullets become "Item title and description: `title` and `description`, see
[Field names the site reads](#fields)." (link anchor as the document's headings allow). §Server rendering head tags:
where it restates the og/description rules, point at the same table instead.

### 4.4 Tests

feed.test.ts: `title` wins; no `title` → slug, then id (a first text field `name` is no longer used); `description`
→ item `<description>` (escaped); no `description` → body HTML as before; blank `description` → body HTML. Trash,
revisions and activity tests that rely on the first text field are updated; a collection with `sku` first and `title`
second labels by `title` in all three; a collection without `title` labels by slug, then id. Warning text test updated.

### 4.5 Breaks

Feed item titles and trash/revisions/activity names for collections whose first text field is not `title` or that have
no `title`. The femtocms-site `uses` feed carries `description` instead of the whole body. CHANGELOG "Changed"; one
action-needed note (feed descriptions and names).

---

## 5. Wording: database version, `/api/me` `caps`, HTTP API

### 5.1 Database version (text only)

- cli/src/deploy/schema-check.ts: `a newer schema version` → `a newer database version`; `schema version <n>` →
  `database version <n>`; `its schema is not version <n>` → `its database is not version <n>`; `See "Schema version" in
  docs/reference.md` → `See "Database version" in docs/reference.md`.
- deploy.ts:556 `(local schema: …)` → `(local database: …)`.
- reference.md: heading `## Schema version` → `## Database version` and every link to `#schema-version`; "schema
  version" → "database version"; "schema 11", "schema 14" (and "schema 9/12" if user-facing) → "database version 11",
  "database version 14"; "the database schema (…)" in CLI errors stays only if it refers to tables (it does: keep).
- Unchanged: `settings.schema_version`, `SCHEMA_VERSION`, `schemaState`, the local runner's `{ schema }`, code comments,
  CHANGELOG history and existing upgrade notes. After this, "schema" in user-facing text means collection definitions.

### 5.2 `/api/me` `caps`

- `GET /api/me` → `{ user, plan, caps: { list, batch } }` (routes.ts:357-358). No `limits` key, no alias.
- Internal rename so code and docs share the word, and "limits" stays the key write limits of core/limits.ts:
  `PlanLimits` → `PlanCaps`, `PLAN_LIMITS` → `PLAN_CAPS`, `limitsOf` → `capsOf` (worker/src/core/plan.ts and every
  user: routes.ts, mcp/server.ts, collections.ts, any other grep hit, tests).
- CLI (content.ts:208-211): reads `me.caps.batch`; comment says `caps.batch`; the fallback (smallest size when absent)
  stays, so a 0.30 CLI against an older Worker still works.
- reference.md: `limits.list` → `caps.list`, `limits.batch` → `caps.batch`, and the `/api/me` answer description.

### 5.3 HTTP API

reference.md:1050 "public REST API" → "public HTTP API"; code comments worker/src/render/lib.ts:2 and render/html.ts:3
"REST API" → "HTTP API". No other "REST" in README, reference, guide.ts, MCP texts or CLI help (verified).

### 5.4 Tests

worker/test/http.test.ts `/api/me` expects `caps` and no `limits`; plan tests use the new names; commands.test.ts batch
size tests read `caps.batch` (and an answer with only `limits` falls back to the smallest size); schema-check tests use
the new wording.

---

## 6. Docs about roles and links (reference.md only)

- **Visitor column.** §Users and roles: one sentence before the table, "A request with no key is a **visitor**."; the
  table gets a first column `visitor (no key)`, `yes` only in the first row, whose label drops "(what a visitor without a
  key reads)". Other rows leave that column empty.
- **F3, MCP admin reach.** The paragraph "**Over MCP, an admin has a manager's reach for people.** …" moves to a bullet
  right under the role table and is cut to:
  "**Over MCP an admin reaches people as a manager does**: `invite_user`, `update_user` and `remove_user` act only on
  managers, editors and contributors and give only those roles, for every caller. MCP has no tools to list, create or
  revoke keys (`invite_user` makes one only for the managers, editors and contributors it invites), nor for export,
  import, reset or the webhook. An admin does those with the CLI or the HTTP API, so a new admin key lands in a terminal,
  never in a chat. `list_users` still lists everyone."
  (Verify the "no tools for keys, export, import, reset, webhook" claim against worker/src/mcp/server.ts and drop any item
  that is wrong.) The admin cell in the table keeps its link, pointing at this bullet.
- **F4, expiry and limits.** At the end of "**The model.**": "Expiry and write limits belong to the key, not the user: a
  user's keys may differ, and a new key starts without them unless given. When rights must differ, give each holder its
  own user."
- **F9, links that are credentials.** A bullet after the F3 bullet: "**Preview tokens and signed media links are
  credentials of their own.** They open what they name until they end (previews up to 30 days, media links up to 7
  days), even after the key that made them is revoked or its user is removed or narrowed. A preview opens nothing while
  its entry is in the trash; a media link ends for good when its file is trashed (see [Private files](#private-files))."
  Security notes: the "Drafts" bullet's preview sentence and the "Private files" bullet link to it.
- **Prune.** In §Trash "**Unused media.**", one sentence after the sentence about trashed collections' private files:
  "Files private to a live collection count the same way: one that no entry holds is unused."
- No recipes an AI could derive. F6 (own-upload delete) needs nothing.

---

## 7. Release

- Version 0.30.0: package.json, package-lock.json (root `version` and `packages[""].version`), cli/test/deploy.test.ts
  version test.
- CHANGELOG `## 0.30.0 (2026-12-20)` at the top, in the style of 0.29.0: an intro line, then `### Changed`, `### Removed`,
  `### Added`, `### Decisions`, `### Action needed` as needed. It names: JSON-only definitions; deploy/destroy flags and
  the non-zero mismatch; `@clack/prompts` removed (runtime dependencies `commander` and `yaml`); `href` placeholder
  refusal; `check` link warnings; headline rule and feed descriptions; database version wording; `/api/me` `caps`; doc
  notes.
- `### Action needed` bullets, each also an entry in cli/assets/upgrade-notes.json with `"version": "0.30.0"`,
  `"render": false`, `"php": false` and the identical text (cli/test/upgrade-notes.test.ts ties them):
  1. `Collection definitions are JSON only: a .yaml or .yml definition file is refused. Convert such files to JSON with the same keys (femtocms guide news prints an example). Markdown front matter in entries --file is still read.`
  2. `deploy and destroy no longer ask questions: pass --account <id> when your Cloudflare login reaches several accounts (a site deployed before keeps its account), enable R2 and run deploy again when it says R2 is not enabled, and run destroy --confirm <worker-name>. A --confirm that does not match now exits with an error.`
  3. `GET /api/me answers caps instead of limits ({ user, plan, caps: { list, batch } }). Update scripts that read limits, and have teammates update the CLI: an older CLI sends entries batch in batches of 25.`
  4. `A collection href whose placeholder names nothing ({author.slug}, a missing field) is now refused, and so is an update that renames or removes a field href uses without changing href. Fix such an href in the same update. An export or a local site holding such an href is refused by import and by deploy's first move: fix href first with collections update (add --local for the local site).`
  5. `Feed item titles and the names in the trash, revisions and activity log now use the title field, else the slug, else the id (no longer the first text field), and a feed item's description is the description field when it has one. Rename the headline field to title (collections update with renamedFrom) where it has another name.`
- Full gate green: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## 8. Out of scope

Activity log by role, `message`, key origin restrictions, key `usage` → `used`, moving expiry/limits to users, renaming
`settings.schema_version`, a `data-href` fallback to `href`, any change to `femtocms/render` or PHP.
