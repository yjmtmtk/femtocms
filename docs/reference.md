# femtocms reference

The full reference for femtocms. Start with the [README](../README.md): it covers running femtocms locally, adding news to a landing page and putting the site on the internet.

## Cloudflare login and the tools femtocms uses

- **Local work needs no login.** You need a Cloudflare login only for `deploy`, `init`, `upgrade` and `destroy`. femtocms uses Cloudflare's `cf` CLI for this, and `cf` keeps its own login. In a terminal, those commands start `cf auth login` for you when you are signed out; without a terminal (an AI agent, CI) they stop and ask you to run `cf auth login` first. A `wrangler` login is not reused.
- **Which tools:** femtocms uses an installed `cf` 1.x if there is one on your `PATH`, and `npx -y cf@1` otherwise. The same goes for `wrangler` 4.x, which only runs the local server. Both are downloaded into the npx cache on first use, never into your project. The `FEMTOCMS_CF` and `FEMTOCMS_WRANGLER` environment variables set the command to run instead.
- **If npm refuses `npx cf@1`:** a `min-release-age` setting in your `.npmrc` can make npm reject a version that was released only days ago (the error mentions `ETARGET` or `notarget`). Install `cf` yourself (`npm install -g cf@1`) or point `FEMTOCMS_CF` at it.
- **Sites made with 0.1.0** keep working. They were created with `wrangler`; run `npx femtocms@latest upgrade` once to move them to `cf`.


## Without the embed: plain `fetch`

Published entries of a public collection are readable without a key, with CORS enabled. Copy and paste:

```html
<ul id="news"></ul>
<script>
  fetch("https://femtocms.<your-subdomain>.workers.dev/api/news?limit=5&sort=-publishedAt")
    .then((res) => res.json())
    .then(({ items }) => {
      const ul = document.getElementById("news");
      for (const item of items) {
        const li = document.createElement("li");
        li.textContent = `${new Date(item.publishedAt).toLocaleDateString()} ${item.data.title}`;
        ul.appendChild(li);
      }
    });
</script>
```

Use `textContent` (as above), not `innerHTML`, for plain-text fields. Markdown fields come back twice: the source in `data.<field>` and rendered HTML in `html.<field>` (raw HTML inside the Markdown is escaped).

## Concepts

### Collections

A collection is a content type, for example `news`, `works`, `faq` or `site`.

| Property | Meaning |
|---|---|
| `name` | Identifier: lowercase letters, digits and hyphens, starting with a letter, up to 40 characters. Cannot be changed later. `collections`, `media`, `trash`, `keys`, `export`, `import`, `reset` and `openapi.json` are reserved. |
| `label` | Display name. |
| `description` | What the collection is for. Written for AI: assistants read it before writing content. |
| `kind` | `list` (many entries, the default) or `single` (exactly one entry, for site settings or LP copy). |
| `public` | Whether published entries can be read without a key (default `true`). |
| `fields` | The field definitions. |

### Fields

Every field has `name` (a letter, then letters, digits or underscores; `id`, `slug` and `status` are reserved), `type`, and optionally `label`, `description` (for AI), `required` and `default`.

| Type | Holds | Options |
|---|---|---|
| `text` | One line of text | `maxLength` |
| `textarea` | Plain multi-line text | `maxLength` |
| `markdown` | Markdown body. Read back as source and as HTML | `maxLength` |
| `number` | A number | `min`, `max`, `integer` |
| `boolean` | true / false | none |
| `datetime` | ISO 8601 date-time | none |
| `select` | One or several choices | `options`, `multiple` |
| `image` | A reference to an uploaded media file. Read back as `{ id, url, width, height, alt, mimeType }` | `multiple` |
| `reference` | A reference to an entry of another collection (read back as its id, or the entry itself with `expand`; `null` when the entry is missing or in the trash) | `collection`, `multiple` |
| `list` | A repeated group of small items (FAQ Q&A, price rows). One level of nesting | `fields` |
| `json` | Free-form JSON (escape hatch) | none |

A definition file for `femtocms collections create --file news.json` (YAML works the same way). `kind` and `public` can be left out:

```json
{
  "name": "news",
  "label": "News",
  "description": "Announcements on the landing page: a short title, an optional photo and a markdown body.",
  "fields": [
    { "name": "title", "type": "text", "required": true, "maxLength": 80 },
    { "name": "category", "type": "select", "options": ["info", "event", "closed"] },
    { "name": "photo", "type": "image" },
    { "name": "body", "type": "markdown" }
  ]
}
```

Changing the schema: adding a field leaves existing entries without a value (or with the `default`); removing a field keeps the stored data but stops returning it; changing a type or name is a remove plus an add, with no automatic conversion.

### Entries, drafts and publishing

An entry has an `id` (`e_...`), an optional `slug`, a `status` (`draft` or `published`), `data` (the field values), and `createdAt`, `updatedAt`, `publishedAt`. Fetch by id or by slug.

- New entries are **drafts**. Types, lengths and ranges are validated on every write, so an AI can fill a draft in step by step.
- **`required` is enforced when you publish**, not when you save a draft. The error lists the missing fields.
- Setting a field to `null` clears it.
- Failed writes return a structured error, `{ "error": { "code", "message", "issues": [{ "path", "message", "expected", "received" }], "hint" } }`, so the caller can fix the input itself. Messages are in English; branch on `code`, whose values are fixed, rather than on the message text.
- Drafts are visible only with an admin or member key, or with a time-limited preview token (see `preview`).

### Trash

Every delete (entries, media, collections) **moves the item to the trash**. Deleting a collection moves its entries with it. Trashed items disappear from the API, the embed and previews: an image or reference field whose target is missing or in the trash reads as `null` (a `multiple` field leaves it out of the array), and a trashed image's URL returns 404.

- Restore with `trash restore <id>`; the item comes back as it was (draft or published).
- `trash empty` and `trash delete <id>` remove things for good (D1 rows and R2 files) and require the **site name** as confirmation. Items stay in the trash until you empty it.
- The site name is the `--name` you gave `deploy` or `init` (default `femtocms`). Both print it, and `GET /` returns it as `site`.
- While an entry is in the trash its slug stays reserved, so it can be restored.

### Revisions

When a save changes an entry's content, the version it replaces is kept as a **revision**. Revisions are kept on update, publish, unpublish, a `PUT` on a `single` collection, a restore, and on import when it overwrites an entry. A save that changes nothing keeps nothing. A revision holds the entry's data, slug, status and publication date, who saved that version (`authoredBy`), who replaced it (`replacedBy`) and when (`replacedAt`).

- **Retention:** per entry, the newest 20 revisions are kept, plus the newest one from each author. So after an overwrite spree the original author's version is still there. Deleting an entry for good deletes its revisions.
- **Who can see them:** admin and member keys can list and read the revisions of any entry, including one in the trash (not while its collection is in the trash).
- **Who can restore:** a restore needs the same permission as editing the entry in its current state (see [Keys and permissions](#keys-and-permissions)). Other member keys can only list and read. An entry in the trash must be restored from the trash first.
- **Restore** brings back the revision's data, slug and publication date (the date only when the revision has one). It never changes the status: a published entry stays published, a draft stays a draft. The version it replaces is kept as a revision, so a restore can be undone.
- **Not exported:** `export` does not include revisions.
- **Size:** about 25 revisions per entry. 200 entries of 5 KB come to about 25 MB, well within D1's 500 MB free database size.

### Keys and permissions

There are three kinds of key (the prefix shows the kind):

- **admin** (`fcms_admin_...`): can do everything.
- **read** (`fcms_read_...`): reads the published entries of every collection, private ones included, but not drafts. For a website's server.
- **member** (`fcms_member_...`): for a teammate or their AI. It can read everything, drafts included, and writes only what its permissions allow.

A member key carries some of five permissions:

| Permission | Allows |
|---|---|
| `write_drafts` | Create drafts and edit your own drafts. |
| `edit_others` | Edit drafts that someone else created (or that have no creator). |
| `publish` | Create published entries, publish and unpublish. |
| `edit_published` | Edit published entries. |
| `upload_media` | Upload media and change its alt text. |

The CLI has two presets: **contributor** (`write_drafts`, `upload_media`) and **editor** (all five). `femtocms keys list` shows the kind of each key: `admin`, `read`, `contributor`, `editor`, or `custom` when the permissions match neither preset. The API stores and receives the expanded permission list; only the CLI knows the preset names.

There is no Author role: use contributor when posts should be reviewed, editor when you trust the person to publish.

**Every member key can** read all collections (private ones too) and all entries including drafts, create preview URLs, list and read media, and list the trash. **No member key can** delete media, create, change or delete collections, delete permanently, empty the trash, restore collections or media from the trash, manage keys, export, import or reset, or replace a media file (`PUT /api/media/:id`).

The write rules (an admin key always passes):

| Action | Needs |
|---|---|
| Create a draft | `write_drafts` or `publish` |
| Create a published entry | `publish` |
| Edit a draft | Your own draft (its `createdBy` is your key's name): `write_drafts`. Any other draft, including one with no `createdBy`: `edit_others`. |
| Edit a published entry | `edit_published` |
| Publish or unpublish | `publish` |
| Restore a revision | The same as editing the entry in its current state |
| Trash or restore a draft | The same as editing that draft |
| Trash or restore a published entry | `edit_published` and `publish` |
| Request or withdraw a review | The same as editing that draft (drafts only) |
| `PUT` on a `single` collection | The create rule if there is no entry yet, otherwise the edit rule for its current status, plus `publish` if the `PUT` changes the status |

A refused write returns `forbidden` with a hint. For `publish` the hint is: `This key cannot publish. Call request_review and ask someone whose key can publish.`

**Review requests.** A contributor cannot publish, so when a draft is ready it asks for a review. The entry stays a draft with `reviewRequested: true`; someone whose key can publish looks at it (list the drafts waiting with `status=pending`, open the preview URL) and publishes it. Publishing clears the flag; edits keep it. Withdraw a request with `withdraw-review`.

`createdBy` is the name of the key that created the entry. It never changes, and it is empty for entries made before 0.3.0, for imported entries and for entries made without a key. `updatedBy` is the name of the key that last changed the entry's content (the importing key for imported entries). Entries show `createdBy`, `updatedBy` and `reviewRequested` only to admin and member keys.

Keys have no expiry; to take one away, see [Security notes](#security-notes).

## CLI

`npx femtocms <command>`. Add `--json` to any command for machine-readable output, `--profile <name>` to pick a saved site, and `--local` to use the local site started by `dev` in this folder.

| Command | What it does |
|---|---|
| `dev [--port <n>]` | Runs the site on this machine at `http://127.0.0.1:8787` (or `--port`), with no Cloudflare account. Data lives in `.femtocms/` (git-ignored automatically). The first run creates an admin key. Stop it with Ctrl-C; when it runs in the background (for example started by an AI agent), send SIGTERM or SIGINT to the `femtocms` process, which also stops the local server it started. |
| `deploy [--name <name>] [--account <id>] [--domain <host>] [--cors-origins <a,b>]` | Creates production on Cloudflare (with `cf`) and saves the connection; a person runs it, not an AI. The first time, and only while production is empty, it copies the local content to production. It lists files that still contain `127.0.0.1:<port>` but never edits them. Afterwards, commands from this folder talk to production. The options mean the same as for `init`, so `deploy` also runs from CI. |
| `init [--name <name>] [--account <id>] [--domain <host>] [--cors-origins <a,b>]` | Creates production directly, without a local site first: deploys femtocms to your Cloudflare account and saves the connection. `--name` (default `femtocms`) names the Worker, D1 database, R2 bucket and the profile, so one account can hold several sites. `--domain` attaches a custom domain (the domain must be on Cloudflare). `--cors-origins` limits which browser origins may call the API (see [Caching](#caching)). Running `init` again keeps the saved `--domain` and `--cors-origins` unless you pass them. If your login can reach several Cloudflare accounts, `init` asks which one to use; `--account <id>` (or the `CLOUDFLARE_ACCOUNT_ID` environment variable) picks it up front, so `init` also runs from an AI agent or CI. |
| `upgrade [--cors-origins <a,b>]` | Applies new database migrations, then deploys the Worker bundled with the installed package (with `cf`; also moves a site made with 0.1.0 over to `cf`). |
| `reset [--confirm <site name>]` | Moves all content (entries, media, collections) to the trash; API keys are kept. Nothing is deleted for good: `trash empty --confirm <site name>` does that. |
| `destroy [--confirm <worker-name>]` | Deletes the Worker, D1 database and R2 bucket (see [Uninstall](#uninstall)). It asks you to type the Worker name; `--confirm <worker-name>` gives it up front for AI agents and CI (a mismatch deletes nothing). |
| `login --url <url> --key <key> [--name <profile>]` | Saves an existing site on this machine. |
| `logout [--name <profile>]` | Removes a saved profile. |
| `keys create --name <name> [--role admin\|read\|contributor\|editor] [--allow <a,b>] [--deny <a,b>]` / `keys list` / `keys revoke <id>` | Manage API keys (default role `read`). `--allow` and `--deny` add or remove permissions on a contributor or editor preset; the key must keep at least one. `keys list` shows each key's kind and permissions. See [Keys and permissions](#keys-and-permissions). |
| `invite <name> [--role contributor\|editor] [--allow <a,b>] [--deny <a,b>]` | Creates a member key (default `contributor`) on the current connection and prints an English message to send to the teammate: the MCP command with the new key, what the key can do, the site's collections, the workflow, and how to keep the key private. The message contains only the new key. It warns when the connection is the local site, which a teammate cannot reach: run it against your deployed site. With `--json` it returns `key`, `info` and `message`. |
| `collections list \| get <name> \| create \| update <name> \| delete <name>` | Manage schemas. `create` takes `--file` (JSON or YAML), or `--name`, `--label`, `--kind` and repeated `--field name:type[:required]`, or `--preset news` (a `news` collection with `title` (text, required, up to 80 characters), `photo` (image) and `body` (markdown); other flags override the preset). |
| `check <file...>` | Reads landing-page HTML files the way `embed.js` would and asks the site's public API, without a browser, whether the embeds will show anything: the `embed.js` script is reachable, the collection and its fields exist, there are published entries, and `data-href` links lead to an article page (which is checked too). Prints what passed and what did not; the exit code is 1 when a problem is found. Warns while a page still points at the local server. |
| `guide [topic]` | Prints short, copy-pasteable steps for a task and writes nothing. `femtocms guide news` shows how to add news to a landing page: start `dev`, create the collection with `--preset news`, add entries, the list and article-page HTML, CSS classes, `check`, and `deploy`. It uses the URL of the local site in this folder. Without a topic it lists the topics. |
| `entries list <collection>` | Options `--limit`, `--offset`, `--sort`, `--filter k=v`, `--fields`, `--expand`, `--status draft\|published\|pending\|all`, `--after <id\|slug>`, `--before <id\|slug>`. Lists published entries by default; `pending` lists the drafts waiting for review. |
| `entries get <collection> [id]` | One entry by id or slug (omit the id for a `single` collection). |
| `entries create <collection>` / `entries update <collection> <id>` | Body from `--data <json>`, `--file post.md` (YAML front matter becomes fields, the body goes to `--body-field`) or `--set k=v`. Also `--slug`, `--published-at <iso>`, `--publish`. |
| `entries delete \| publish \| unpublish <collection> <id>` | Trash, publish, or turn back into a draft. |
| `entries request-review \| withdraw-review <collection> <id>` | Ask for a review of a draft, or take the request back. |
| `entries revisions <collection> <id> [revisionId]` / `entries restore-revision <collection> <id> <revisionId>` | List an entry's earlier versions (newest first), show one with its data, or bring one back. See [Revisions](#revisions). |
| `media upload <file> [--alt <text>] [--filename <name>]` / `media upload --url <url> [--alt <text>] [--filename <name>]` | Upload a local file, or let the server download a URL (up to 20 MB per file). |
| `media update <id> --alt <text>` / `media list` / `media delete <id>` | Change the alt text, list, or trash media. |
| `preview <collection> <id> [--ttl <seconds>]` | Prints a time-limited preview URL for a draft (default 24 hours, up to 2592000 seconds = 30 days). |
| `trash list \| restore <id> \| delete <id> \| empty` | Trash management. `delete` and `empty` take `--confirm <site name>`. |
| `export [--out <dir>]` / `import <dir> [--replace --confirm <site name>]` | Backup and migration, see [Export and import](#export-and-import). |

Connection details are saved in `~/.config/femtocms/config.json` (mode 0600), one profile per site. A command picks its site in this order: the environment variables `FEMTOCMS_URL` and `FEMTOCMS_KEY` (handy in CI), then `--profile`, then `--local` (the local site started by `dev`), then a `femtocms.json` in the current directory (or a parent), then a `.femtocms/` folder there (the local site, or production once you have run `deploy`), then the current profile.

## HTTP API

Base: `https://<your-site>/api`, JSON in and out. The machine-readable spec, generated from your current collections, is served at **`/api/openapi.json`**.

- Authenticate with `Authorization: Bearer <key>`. The key kinds (admin, read, member) and what each can do are in [Keys and permissions](#keys-and-permissions).
- Published entries of public collections need no key.
- Collections: `GET/POST /api/collections`, `GET/PATCH/DELETE /api/collections/:name`.
- Entries: `GET/POST /api/:collection`, `GET/PATCH/DELETE /api/:collection/:idOrSlug`, `POST /api/:collection/:id/publish`, `POST /api/:collection/:id/unpublish`, `POST /api/:collection/:id/preview`, `POST /api/:collection/:id/review` (request a review of a draft), `DELETE /api/:collection/:id/review` (withdraw it). A `single` collection uses `GET/PUT /api/:collection`.
- Revisions (admin and member keys, see [Revisions](#revisions)): `GET /api/:collection/:id/revisions` (`{ items }`, newest first), `GET /api/:collection/:id/revisions/:revisionId`, `POST /api/:collection/:id/revisions/:revisionId/restore` (returns the entry).
- List parameters: `limit` (default 10, max 100), `offset`, `sort` (`-publishedAt`; the default is newest published first), `filter[field]=value` or `filter[field][gte]=1000` (operators `eq ne lt lte gt gte contains in`), `fields`, `expand` (one level; the entry then lists the replaced fields in `expanded`), `status` (`draft`, `published`, `pending`, `all`; admin and member keys only, default `published`; `pending` is the drafts with a review request), `after` / `before` (an entry id or slug: only the entries after / before it in this sort order, so `limit=1` gives the next / previous one; ties are broken the same way as the list, and `total` counts what is past the cursor). The response is `{ items, total, limit, offset }`.
- Media: `POST /api/media` (multipart `file`, or JSON `{ url }` / `{ base64, filename }`), `GET /api/media`, `PATCH /api/media/:id` (`{ alt }`), `DELETE /api/media/:id`; files are served from `/media/:id/:filename`.
- Trash: `GET /api/trash`, `POST /api/trash/:id/restore`, `DELETE /api/trash/:id?confirm=<site>`, `DELETE /api/trash?confirm=<site>`.
- Admin only: `GET/POST/DELETE /api/keys`, `GET /api/export`, `POST /api/import`, `POST /api/reset`.
- `GET /` returns a small JSON description of the site (name, version, API, MCP and OpenAPI URLs).
- Errors: a write that finds the entry changed between its read and its write (another request got there first) fails with `conflict` (409). Read the entry again and retry. Writes that depend on the entry's current status or permissions (edit, publish, unpublish, review, delete, restore a revision) can return it.

## MCP tools

The MCP endpoint is `https://<your-site>/mcp` (Streamable HTTP, stateless) and needs an admin or member key (a read key cannot connect). A member key sees only the tools its permissions allow. Destructive tools carry MCP's `destructiveHint` so clients can ask for confirmation.

| Group | Tools |
|---|---|
| Collections | `list_collections`, `get_collection`, `create_collection`, `update_collection`, `delete_collection` |
| Entries | `list_entries`, `get_entry`, `create_entry`, `update_entry`, `delete_entry`, `publish_entry`, `unpublish_entry`, `get_preview_url`, `request_review`, `withdraw_review`, `list_revisions`, `get_revision`, `restore_revision` |
| Media | `upload_media` (from a URL or base64), `update_media` (alt text), `list_media`, `delete_media` |
| Trash | `list_trash`, `restore_from_trash`, `delete_permanently`, `empty_trash` |
| Keys | `create_key`, `list_keys`, `revoke_key` |
| Data | `export_data`, `import_data`, `reset_site` |

`list_entries` also takes `status` `pending`. `delete_*` tools only move items to the trash. `delete_permanently`, `empty_trash`, `reset_site` and `import_data` in replace mode require `confirm` set to the site name.

## Embed

```html
<div data-femtocms="news" data-limit="5" data-href="/news/{slug}"></div>
<script src="https://<your-site>/embed.js" defer></script>
```

| Attribute | Meaning |
|---|---|
| `data-femtocms` | Collection name (required). |
| `data-limit` | Number of entries, 1 to 100 (default 5). |
| `data-sort` | Order, as in the API's `sort`: field names separated by commas, `-` for descending, e.g. `order` or `-price,title` (default `-publishedAt`, newest first). |
| `data-fields` | Comma-separated fields to show, in order. Default `publishedAt,title`. `publishedAt`, `createdAt` and `updatedAt` are shown as dates. A data field is shown as text when its value is a string or a number (text, textarea, number, datetime, a single select, and the Markdown source), and an image field as an `<img>`; other values (lists, multiple selections, references, JSON) are skipped. |
| `data-href` | Link template such as `/news.html?slug={slug}` or `/news?id={id}`; any field name works in braces and values are URL-encoded. Without it, items are not links. femtocms does not serve article pages itself; use the [article embed](#article-page) on your own page. |
| `data-locale` | Locale for dates (default: the page's `<html lang>`). |
| `data-empty` | Message shown when there are no entries. |
| `data-filter` | Only entries that match, e.g. `category=menu` or `category=event&price[gte]=1000` (same operators as the API's `filter`: `eq ne lt lte gt gte contains in`). |
| `data-pager` | `pages`: page links under the list, driven by `?page=N` in the page URL (`data-limit` entries per page). `more`: a "Load more" button that appends the next `data-limit` entries. |
| `data-page-param` | URL parameter for `pages` (default `page`). Use different names when a page has two paged lists. |
| `data-prev-label`, `data-next-label`, `data-more-label` | Button texts (defaults follow the locale: `‹ 前へ` / `次へ ›` / `もっと見る` for Japanese, `‹ Prev` / `Next ›` / `Load more` otherwise). |

The script renders `<ul class="fcms-list">` with `<li class="fcms-item">`; links are `.fcms-link`, the title is `.fcms-title`, dates are `<time class="fcms-date">`, other fields are `.fcms-field` plus `.fcms-field-<name>`, images are `.fcms-image`, and the empty message is `.fcms-empty`. Page links are `<nav class="fcms-pager">` with `.fcms-pager-prev`, `.fcms-pager-next`, `.fcms-pager-page`, `.fcms-pager-current` (`aria-current="page"`) and `.fcms-pager-gap` (…); the load-more button is `button.fcms-more`. The built-in CSS is minimal and uses `:where()`, so any rule you write wins. When the script is loaded from another host, set `window.FEMTOCMS_BASE = "https://<your-site>"` first. Call `window.femtocms.refresh()` to render again, for example after inserting new elements.

### Article page

Make one page on your site (for example `news.html`) and paste:

```html
<div data-femtocms-entry="news" data-empty="Article not found"></div>
<script src="https://<your-site>/embed.js" defer></script>
```

and point the list at it with `data-href="news.html?slug={slug}"`. The page reads `?slug=` from its own URL, fetches that published entry and renders `<article class="fcms-entry">` with the title (`<h1 class="fcms-title">`), the date (`<time class="fcms-date">`) and every Markdown field as HTML (`<div class="fcms-body fcms-field-<name>">`).

| Attribute | Meaning |
|---|---|
| `data-femtocms-entry` | Collection name (required). |
| `data-slug` | Show this slug or id instead of reading it from the URL. |
| `data-param` | URL parameter that holds the slug or id (default `slug`). |
| `data-fields` | Fields to show, in order. Default: `title`, `publishedAt`, then every Markdown field. Markdown fields are rendered as HTML, other fields as in the list. |
| `data-heading` | Element for the title: `h1` to `h6` (default `h1`). |
| `data-document-title` | Present: set the page's `<title>` to `<article title> \| <current title>`. |
| `data-locale` | Locale for dates. |
| `data-empty` | Message shown when the entry does not exist, is a draft, or no slug was given. |
| `data-prevnext` | Present: below the entry, link to the entry published just before it (`a.fcms-prev`, older) and just after it (`a.fcms-next`, newer) inside `<nav class="fcms-prevnext">`. |
| `data-href` | Link template for those links (e.g. `/news/{slug}`). Default: this page with `?slug=` swapped. |
| `data-filter` | Limits which entries count as previous / next, e.g. `category=menu`. |

Without a slug, a `single` collection shows its one entry, so `<div data-femtocms-entry="about"></div>` works for an About page. Drafts are not shown. To check a draft on your real page design, add the token from `femtocms preview` (or the MCP tool `get_preview_url`) to the page URL: `news.html?slug=<slug>&preview=<token>`. Markdown HTML is produced by the CMS with raw HTML escaped and unsafe links removed; it is the only markup the script inserts. The content is rendered by JavaScript, so search engines may not index it as well as server-rendered pages.

### Templates: your own markup

Put one `<template>` inside a list (`data-femtocms`) or an article page (`data-femtocms-entry`). The script then renders a copy of it for each entry instead of its built-in markup.

```html
<div data-femtocms="news" data-limit="6" data-pager="more">
  <template>
    <a class="card" data-href="news.html?slug={slug}">
      <span class="badge" data-class="category"></span>
      <time data-field="publishedAt"></time>
      <img data-field="thumbnail">
      <h3 data-field="title"></h3>
      <p data-if="author.name">by <span data-field="author.name"></span></p>
    </a>
  </template>
</div>
```

| Attribute | Meaning |
|---|---|
| `data-field="name"` | Fills in the value. Strings and numbers go in as text; multiple selections are joined with ", ". An `<img>` gets the image's `src`, `alt`, `width`, `height` and `loading="lazy"` (attributes written in the template win), and an `<img>` with no image is removed. A `<time>` gets a `datetime` attribute and a readable date. Markdown fields get the HTML the CMS rendered, also for expanded references (`author.body`). Only entries the API returned get this: an object of the same shape stored inside a `list` or `json` value goes in as text. |
| `data-if="name"` | Removes the element when the value is empty, `false`, `null` or an empty array (`0` is kept). `data-if="!soldOut"` inverts it. |
| `data-class="name …"` | Adds the value as a class: `category-menu` when `category` is `menu`, or just `soldOut` when the value is `true`. Characters other than letters, digits, `_` and `-` are dropped. |
| `data-href="…{name}…"` | Builds the `href`. `{slug}` (falls back to the id), `{id}` and any field name work; values are URL-encoded. Only `http(s)` and relative URLs are set. |
| `<template data-each="name">` | Repeats for each item of a `list` field or a multiple image / reference field. Inside, names refer to that item (nesting works). `data-field="."` is the item itself, e.g. `<img data-field=".">` for an image gallery. |

Names can also be `id`, `slug`, `status`, `publishedAt`, `createdAt` and `updatedAt`. Writing through a reference field, like `author.name`, makes the script add `expand=author` automatically. Only reference fields directly on the entry can be expanded; a reference inside a `list`, or two steps away, comes out empty with a console warning.

Copies go into `<ul class="fcms-items">` when the template's content is an `<li>`, otherwise into `<div class="fcms-items">`; put grid or other layout rules on `.fcms-items`. With a template, the element's `data-fields`, `data-href` and `data-heading` are not used; paging, "load more", `data-filter`, `data-empty` and `data-document-title` work as usual. Values always go in as text, so HTML inside your data is shown as-is and never interpreted.

#### Pager template

A list with `data-pager` can hold a second template, `<template data-pager>`. It replaces the built-in pager and is placed below the list inside `<div class="fcms-pager-custom">`. It uses the same `data-field`, `data-if`, `data-class` and `<template data-each>` as the entry template, plus `data-page` for links and `data-more` for the button.

```html
<div data-femtocms="news" data-limit="10" data-pager="pages">
  <template> …one entry… </template>
  <template data-pager>
    <nav class="pager">
      <a data-page="prev">←</a>
      <template data-each="pages">
        <span data-if="gap">…</span>
        <a data-if="!gap" data-page data-field="number" data-class="current"></a>
      </template>
      <a data-page="next">→</a>
      <p><span data-field="total"></span> items</p>
    </nav>
  </template>
</div>

<div data-femtocms="news" data-limit="6" data-pager="more">
  <template> …one entry… </template>
  <template data-pager>
    <button data-more>Load more (<span data-field="remaining"></span> left)</button>
  </template>
</div>
```

| Values | |
|---|---|
| with `pages` | `current` (this page), `totalPages`, `total` (all items), `hasPrev`, `hasNext`, `pages` (the page numbers to show; each has `number`, `current` and `gap`) |
| with `more` | `loaded` (items shown), `total`, `remaining` |

`data-page="prev"`, `"next"`, `"first"`, `"last"`, and a bare `data-page` inside `data-each="pages"`, get the link to that page (keeping the page URL's other parameters). When there is no previous or next page, the `href` is removed and `aria-disabled="true"` is set, so CSS can dim or hide it. The link to the current page gets `aria-current="page"`. Clicking an element with `data-more` loads the next batch (a link does not navigate); it is `disabled` while loading, and the whole pager is removed once everything is shown. Nothing is shown when everything fits on one page.

#### Previous / next template

`<template data-prevnext>` replaces the built-in previous / next links (having the template is enough; `data-prevnext` is optional then). Inside, `prev` is the older entry and `next` the newer one, so `data-field="prev.title"` or `data-if="next"` work, and `data-page="prev"` / `"next"` sets the link (or `aria-disabled="true"` when there is none). The filled template goes below the entry inside `<div class="fcms-prevnext-custom">`. Only published entries look for neighbours. Entries with the same publish time are stepped through in list order.

```html
<div data-femtocms-entry="news">
  <template> …the entry… </template>
  <template data-prevnext>
    <nav>
      <a data-if="prev" data-page="prev">← <span data-field="prev.title"></span></a>
      <a data-if="next" data-page="next"><span data-field="next.title"></span> →</a>
    </nav>
  </template>
</div>
```

#### Loading, empty and error states

Anything you put inside the element besides templates (say `<p>Loading…</p>`) shows until the content arrives. `<template data-empty>` replaces the `data-empty` message when a list has no entries or an entry is not found, and `<template data-error>` is shown when loading fails (without it, the element is left as it was and the error goes to the console). Templates are told apart by their attribute, not their order.

```html
<div data-femtocms="news">
  <p>Loading…</p>
  <template> …one entry… </template>
  <template data-empty><p>No news yet. <a href="/">Back to top</a></p></template>
  <template data-error><p>Could not load the news.</p></template>
</div>
```

## Caching

- **workers.dev (default):** public reads get `Cache-Control: public, max-age=60` and an `ETag` (so conditional requests return 304). With only a few entries, reading D1 on every request is fast enough.
- **Custom domain (`deploy --domain` or `init --domain`):** responses are additionally stored in the Cloudflare edge cache. The cache key includes a content version that increases with every write, so stale content is never served and no purge is needed.
- Requests with a key, or with `?preview=`, are `private, no-store`.
- Media files (`/media/...`) are `public, max-age=31536000, immutable`. `embed.js` is cached for 5 minutes.
- CORS for `/api/*` and `/media/*` allows every origin by default. To allow only your own sites, pass `--cors-origins https://www.example.com,https://example.com` to `deploy`, `init` or `upgrade` (the list is saved in the profile and deployed as the Worker's `CORS_ORIGINS` variable; `upgrade` without the flag keeps the saved list, and `--cors-origins ""` allows every origin again). CORS only limits browsers: anyone can still read public content with a non-browser client.

## Export and import

```sh
npx femtocms export --out ./backup          # data.json (schemas, entries, media info) + media/ (the files)
npx femtocms import ./backup                # merge: add or overwrite by id
npx femtocms import ./backup --replace --confirm <site name>   # move existing data to the trash first
```

Entry and media ids are preserved, so references and image URLs keep working in the new deployment. API keys are never exported or imported.

`import` first uploads the files in `media/` (`PUT /api/media/<id>`) and then sends `data.json`, which the server validates as a whole before writing anything to D1. If that validation fails, the uploaded files stay behind under their ids; running the import again overwrites them. With `--replace`, the CLI checks `--confirm` against the site name (`GET /` → `site`) before uploading anything.

## Upgrade

```sh
npx femtocms@latest upgrade
```

Applies any new database migrations, then deploys the Worker bundled with that version of the package to your account, using `cf`. A site you created with femtocms 0.1.0 (with `wrangler`) moves to `cf` this way and keeps working.

## Uninstall

```sh
npx femtocms destroy
```

After you type the Worker name, femtocms empties the site (everything is moved to the trash and the trash is emptied, which deletes the R2 files), then deletes the R2 bucket, the Worker and the D1 database, and removes the saved profile. This cannot be undone. Take an `export` first if you may need the data. If the bucket still holds files that belong to no media (for example from an interrupted upload), `destroy` stops before deleting the Worker and the database, keeps the profile, and tells you how to remove those files (`cf r2 objects delete <key> --bucket-name <bucket> --force` or the dashboard) before you run it again. Only the CLI can do this: the running CMS has no permission to manage your Cloudflare account.

## Security notes

- **Keys:** the server stores only the SHA-256 hash of each key. The admin key is shown by `dev` (on every start of the local site), and once by `deploy`, `init` or `keys create`; keep it secret and out of web pages. The last active admin key cannot be revoked, so an AI cannot lock you out. Give a member key only to the person it was made for; if one leaks, revoke it with `femtocms keys revoke <id>`.
- **Public reads are public:** published entries of `public: true` collections (the default) are readable by anyone, which is what lets a landing page call the API from the browser. Put anything private in a collection with `public: false` and read it with a read key from your server, never from the browser.
- **Drafts** are visible only with an admin or member key, or a preview token. Preview tokens are signed, expire (24 hours by default, up to 30 days) and give read access to one entry.
- **URL import:** an admin key, or a member key with `upload_media`, can make the Worker fetch any http(s) URL (`upload_media` with `url`, `media upload --url`). On a local `dev` site that others can reach, that includes services on your machine, so don't expose local `dev` to others.
- **Destructive operations** (permanent delete, emptying the trash, reset, replace-import) require the site name as `confirm`; every other delete is recoverable from the trash.
- The CLI sends `cf` and `wrangler` their arguments without a shell, and the saved config is readable only by you (0600).
