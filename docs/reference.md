# femtocms reference

The full reference for femtocms. Start with the [README](../README.md): it covers running femtocms locally, adding news to a landing page and putting the site on the internet.

## Cloudflare login and the tools femtocms uses

- **Who does what** (the steps that need a person, and why publishing waits for the owner): see the [README](../README.md#quickstart-news-on-your-landing-page-in-5-minutes), just above its Quickstart.
- **Local work needs no login.** You need a Cloudflare login only for `deploy`, `upgrade` and `destroy`. femtocms uses Cloudflare's `cf` CLI for this, and `cf` keeps its own login. In a terminal, those commands start `cf auth login` for you when you are signed out; without a terminal (an AI agent, CI) they stop and ask you to run `cf auth login` first, and a person approves the login in the browser.
- **Which tools:** femtocms uses an installed `cf` 1.x if there is one on your `PATH`, and `npx -y cf@1` otherwise. `cf` 1.x is used only for `deploy`, `upgrade` and `destroy`. The local site runs on miniflare `5.20261208.1`, fetched with `npx -y -p miniflare@5.20261208.1` on first use, about 217 MB installed, never into your project. `FEMTOCMS_CF` sets the cf command, and `FEMTOCMS_MINIFLARE=<path to an installed miniflare package>` runs the local site offline or with a copy installed elsewhere.
- **If npm refuses `npx cf@1` or miniflare:** a `min-release-age` setting in your `.npmrc` can make npm reject a version that was released only days ago (the error mentions `ETARGET` or `notarget`). Install `cf` yourself (`npm install -g cf@1`) or point `FEMTOCMS_CF` at it. For miniflare, install it once (`npm install -g miniflare@5.20261208.1`) and set `FEMTOCMS_MINIFLARE` to its package folder.
- **Custom domain:** femtocms has no option for it (neither has `cf`), and keeps it: `deploy`, `upgrade` and `webhook` leave it in place, and `destroy` removes it with the Worker (checked on real Cloudflare). The domain's zone must be in the same Cloudflare account. Add it in the dashboard (the Worker's Settings, Domains & Routes), or from a terminal with Wrangler (its own login: `npx wrangler login`) and a temporary config that holds only this, in an empty folder:

  ```json
  {
    "name": "<Worker name, e.g. femtocms or the deploy --name>",
    "account_id": "<account id>",
    "workers_dev": true,
    "routes": [{ "pattern": "<host, e.g. www.example.com>", "custom_domain": true }]
  }
  ```

  Save it as `wrangler.json` and run `npx wrangler triggers deploy` there. It changes only the Worker's triggers and creates the domain's DNS record. Keep `"workers_dev": true`: with routes and without it, Wrangler turns the workers.dev address off, and femtocms's commands use that address. With no `triggers` in the file, the minute Cron Trigger of a [rebuild webhook](#rebuild-webhook) is left as it is. Delete the folder afterwards. Then set each collection's `href` to the new host, so [canonical URLs](#article-pages) name it. The canonical follows the new host at once; a `deploy` is needed only when the `href` path changes (the route table is built at deploy).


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

Use `textContent` (as above), not `innerHTML`, for plain-text fields.

**Markdown fields.** By default a Markdown field comes as its Markdown source in `data.<field>`. This is what you read, edit and save back. There is no `html`.

With `html=1`, a Markdown field comes only as HTML in `html.<field>`, and `data.<field>` is left out. Use it only to show content. Never save HTML into a Markdown field. The same holds for `GET /api/<collection>/<id-or-slug>`.

The HTML is safe to insert with `innerHTML`: raw HTML in the Markdown is escaped, and script URLs are dropped. Links to this site's media are absolute URLs of the current file versions. In the source, leave such links as they are.

The page embed (`embed.js`) and `femtocms/render` ask for HTML themselves. Templates need no change. A list embed also asks only for the fields its markup reads (see [What an embed asks for](#what-an-embed-asks-for)), so a title-and-date list renders no bodies.

The latest 20 news, with their bodies. One request is enough: 20 is within every plan's maximum.

```js
async function latest(base) {
  const page = await (await fetch(`${base}/api/news?html=1&sort=-publishedAt&limit=20`)).json();
  return page.items; // item.data.title is text (use textContent); item.html.body is HTML
}
```

**Reading a whole collection.** A page holds up to the site's list maximum (see [Workers plan](#workers-plan); `GET /api/me` gives it as `caps.list`). `hasMore` says whether another page follows, and `nextOffset` where it starts (`total` counts every match, but only with `?total=1`, and costs a read of every match). To load all of a public collection, for example for a search index in the browser, follow `nextOffset` and ask only for the fields you need with `fields=` (the entry's `id`, `slug`, `status` and dates always come with it). Every order ends with the id, so pages do not overlap:

```js
async function loadAll(base, collection, fields) {
  const items = [];
  for (let offset = 0; ; ) {
    const page = await (await fetch(`${base}/api/${collection}?fields=${fields}&limit=1000&offset=${offset}`)).json();
    items.push(...page.items);
    if (!page.hasMore) return items;
    offset = page.nextOffset;
  }
}
// const products = await loadAll("https://cms.example.com", "products", "title,code");
```

Ask only the fields you need. The loop asks for 1,000 and follows `nextOffset`, so it works on both plans: a site with a smaller maximum answers smaller pages. Each page reads `offset + limit + 1` rows (D1 counts them). Very large entries (tens of KB each) make a page of 1,000 large: use a smaller `limit` or `fields` for them.

Each page is cached for 60 seconds like any public read. Do it once per visit (or keep the result in `localStorage`), not on every keystroke.

## Concepts

### Collections

A collection is a content type, for example `news`, `works`, `faq` or `site`.

| Property | Meaning |
|---|---|
| `name` | Identifier: lowercase letters, digits and hyphens, starting with a letter, up to 40 characters. Cannot be changed later. `collections`, `media`, `trash`, `keys`, `users`, `me`, `export`, `import`, `reset`, `usage`, `webhook`, `render`, `activity`, `true` and `false` are reserved (`true` and `false` are the values of a media item's `private`, so `private=false` never names a collection). |
| `label` | Display name. |
| `description` | What the collection is for. Written for AI: assistants read it before writing content. |
| `kind` | `list` (many entries, the default) or `single` (exactly one entry, for site settings or LP copy). |
| `public` | Whether published entries can be read without a key (default `true`). While a collection owns [private files](#private-files), live or in the trash, switching it to `true` is `409 conflict`. |
| `restricted` | Whether the collection is closed to `"*"` (default `false`; a boolean, else `422 validation_failed` on `restricted`). In a restricted collection a role table's `"*"` gives no role: only users whose table names the collection, managers and admins reach it (see [Role table](#role-table-a-role-per-collection)). Create a department's private collection with `restricted: true`, then name it in the roles of the people who work in it. It takes effect at the next request, so a new restricted collection has no open window. A switch answers with a `warnings` entry that names the users who gain or lose access through `"*"` (at most 20 names, then `and <n> more`; active users only, managers and admins left out), so the admin can give them an entry right away. It is logged as `collection.update` with `restricted` in `detail.changed`. A collection that is not public may be restricted, and so may a public one (visitors still read its published entries; a `"*"` user then reads as a visitor there and cannot write). |
| `fields` | The field definitions. |
| `href` | Optional. Where an entry's page lives on your site, as an absolute `http(s)` URL template such as `https://example.com/news/{slug}` or `https://example.com/news.html?slug={slug}`: placeholders: `{slug}` (the id when the entry has none), `{id}`, `{status}`, `{publishedAt}`, `{unpublishAt}`, `{createdAt}`, `{updatedAt}`, and top-level field names; values are URL-encoded. A placeholder that names nothing (`{author.slug}`, a missing field) is `validation_failed`, and so is an update that renames or removes a field `href` uses unless it changes `href` too. At most 500 characters. Used for the links in the collection's [feed](#feeds). `null` in an update clears it. |

### Fields

Every field has `name` (a letter, then letters, digits or underscores; `id`, `slug` and `status` are reserved), `type`, and optionally `label`, `description` (for AI), `required`, `default`, `unique`, `index` and `balance`.

| Type | Holds | Options |
|---|---|---|
| `text` | One line of text | `maxLength`, `pattern` |
| `textarea` | Plain multi-line text | `maxLength`, `pattern` |
| `markdown` | Markdown body. Read back as source and as HTML (see [Markdown](#markdown)) | `maxLength`, `pattern` |
| `number` | A number | `min`, `max`, `integer`, `balance` |
| `boolean` | true / false | none |
| `datetime` | ISO 8601 date-time | none |
| `select` | One or several choices | `options`, `multiple` |
| `image` | A reference to an uploaded image (media whose type is `image/*`; a PDF or other file fails the write). Read back as the media object `{ id, url, stableUrl, version, filename, mimeType, size, width, height, alt, private, createdAt }` (`private`: `false`, or the collection a [private file](#private-files) belongs to) | `multiple`, `maxSize` |
| `file` | A reference to any uploaded media file (PDF, ZIP, audio, video; an image too). Read back as the same media object | `multiple`, `accept`, `maxSize` |
| `reference` | A reference to an entry of another collection (read back as its id, or the entry itself with `expand`; `null` when the entry is missing or in the trash) | `collection`, `multiple` |
| `list` | A repeated group of small items (price rows, opening hours, a FAQ with plain-text answers). One level of nesting; no `markdown` inside (it would show as raw text: use `textarea`, or a collection of its own, for Markdown answers) | `fields` |
| `json` | Free-form JSON (escape hatch) | none |

A `datetime` stores an instant: a date written without a time (`2026-12-20`) becomes midnight UTC. For a calendar date (a birthday, a joining date), use a `text` field with `pattern` `\d{4}-\d{2}-\d{2}` (the anchors are added for you), so the date is kept as written.

`pattern` is a regular expression the whole value must match, checked on every write (MCP, HTTP, CLI, import): `[a-z0-9-]+` accepts `spring-sale` but not `Spring Sale`. The anchors are added for you and the `u` flag is on; there are no other flags. An empty value is not checked (use `required` to forbid it). A pattern is at most 200 characters. Pair it with `maxLength` and avoid nested repeats such as `(a+)+`, which can make matching slow. Rules that need judgment (tone, how long in sentences, what to avoid) belong in the field's `description` instead: the AI reads it before writing.

`accept` (on `file` fields) limits the media types a field takes: a list whose entries are `type/subtype` (`application/pdf`), `type/*` (`image/*`) or a file extension (`.zip`), compared case-insensitively against the media's type or the end of its file name. Without it, any file is accepted. It is checked when an entry is written (create, update, publish, restore of a revision), not when a file is replaced, so replacing a PDF with another type is allowed (the response carries a `warning`).

`maxSize` (on `file` and `image` fields, any role) is the largest file the field takes, in bytes. It is checked on every write that puts media into the field (create, update, publish, restore of a revision) and on uploads that name the field with `for` (see [Uploading](#uploading)); it is not checked when a file is replaced. A larger file fails the write with `validation_failed`, a larger upload with `413`. A form's key can upload only into a field that has it (see [Submitter](#submitter-the-key-of-a-public-form)). Lowering it does not touch stored files: an unchanged file over the new limit makes the next write of that entry fail, as with `accept`.

`unique: true` (on `text` and `number` fields at the top level, not inside a `list`) means no two entries of the collection may hold the same value, for example a product code. It is checked on every write (create, update, publish, restore of a revision, import); entries in the trash count, as with slugs. An empty value is not checked, and the comparison is exact (text is case-sensitive). A duplicate fails with `validation_failed` (`already used by another entry`, with a hint naming the entry that holds the value); if two writes race for the same value, the second gets `conflict`. Each unique field is indexed (by an index of its own, or by a field `index` on the same name, which serves the check too), so the check stays fast on a large catalog. An index of its own covers every entry of the site, so turning `unique` on writes one row per entry of the site, in every collection (see [Workers plan](#workers-plan)). Turning `unique` on (or changing a unique field's type) keeps the values the entries already have and warns when some repeat, for example `"sku" is now unique, but 3 values are each held by more than one entry (7 entries, trash included), for example "A-1" (e_x1, e_x2). These entries are refused on their next save until only one holds each value, and export keeps each value only on the oldest entry (listed in dropped).` (`1 value is held by more than one entry` when only one repeats). The example is the first repeated value in sort order (a number shown bare), with up to 5 of the entries holding it, oldest first. Until the duplicates are fixed or cleared, `export` (and so `deploy`'s first transfer) keeps such a value on the oldest entry and leaves it out of the newer ones, listing it with the other dropped values.

`index` (on a top-level field a list can filter with `=`) makes lists that filter on the field fast on a large collection. `"index": true` serves a list that filters on the field in the default order (newest first); `"index": { "sort": "-recommended,-publishedAt" }` serves one that filters on it and sorts by exactly that value, written as the list's `sort=` (or `data-sort`). An index serves lists that filter on the field in its order, and lists sorted first by a field's value (they read every match); other orders run as before. Indexes are shaped for public lists (what pages show). A missing index never fails a list: it only reads more rows.

- **Which to pick:** the order of the list that filters on the field: `true` for the default order, `sort` for a list with `sort=`. If lists filter on it in several orders, pick the one where the filtered value is rare. A related-items list `data-filter="category={category}" data-sort="-recommended"` wants `"index": { "sort": "-recommended" }` on `category`.
- **Refused** with `validation_failed`: a type other than `text`, `textarea`, `markdown`, `number`, `boolean`, `datetime`, `select`, `image`, `file` and `reference`, or one that is `multiple`; a field inside a `list`; a field named like a built-in list key (`createdAt`, `updatedAt`, `publishedAt`, `unpublishAt`, `slug`), whose filter reads the entry's own value; a `sort` that names no keys or a key the collection's lists cannot sort on; more than 5 fields with an index in one collection. `"index": false` means no index.
- **Cost:** building an index writes one row per entry, in any collection, that holds a value under the field's name, and each later write of such an entry writes one more row per index (Workers Free allows 100,000 row writes a day, see [Workers plan](#workers-plan)). `collections create` and `update` warn when building wrote 1,000 rows or more.
- **When D1 refuses to build one** (the daily write limit, a statement time limit): the definition is saved, the operation succeeds with a warning naming the index, and lists work without it, only slower. Every later collection change, `upgrade` and `deploy` try again. On Workers Free, a collection too large for the day's row writes cannot be indexed: remove its `index`.
- **Kept for you:** `collections create` and `update` build and drop indexes to match the definitions, and emptying the trash drops those that only the deleted collections needed. `deploy`, `upgrade` (`Indexing fields`) and `dev` build any index that is missing.

`balance` (on a top-level `number` field with `integer: true`) makes the collection a ledger: `"balance": { "by": "event", "min": 0 }` keeps the sum of the field, per value of `event`, at 0 or more. Every write that would take a sum out of its range is refused. See [Ledgers](#ledgers).

A definition file for `femtocms collections create --file news.json`. `kind` and `public` can be left out:

```json
{
  "name": "news",
  "label": "News",
  "description": "Announcements on the landing page: a short title, an optional photo and a markdown body.",
  "fields": [
    { "name": "title", "type": "text", "required": true, "maxLength": 80 },
    { "name": "category", "type": "select", "options": ["info", "event", "closed"] },
    { "name": "color", "type": "text", "maxLength": 7, "pattern": "#[0-9a-f]{6}", "description": "Accent colour as #rrggbb" },
    { "name": "photo", "type": "image" },
    { "name": "body", "type": "markdown" }
  ]
}
```

**Changing the schema.** Adding a field leaves existing entries without a value (or with the `default`). Changing a field's type or rules keeps every stored value as it is, with no conversion: a type change is not a removal. Nothing is refused (a `balance` is the exception, see [Changing a balance](#ledgers)), but the update says how many stored values no longer fit. When a field that was there before (the same name, or renamed with `renamedFrom`) changes its `type`, `maxLength`, `pattern`, `min`, `max`, `integer`, `options` or `multiple`, or a `list` changes those on a sub-field it keeps, the update checks the stored values (the trash included) against the field's whole new definition, and the answer's `warnings` has one line per field that has values which no longer fit, in definition order:

```
"sku": 12 entries (trash included) hold a value that does not fit its new definition (does not match the pattern; too long), for example e_x1 (slug "spring-sale"), e_x2, e_x3, e_x4, e_x5. Each such entry is refused on its next save until the value is fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).
```

- It names up to 5 entries, the first with its slug. For a field inside a list, the line names the list (`"items"`) and gives what is wrong with its items. A loosened rule finds nothing.
- The check reads at most 1,000 entries that hold a value of the changed fields on Workers Free, 20,000 on Paid, oldest first, and stops earlier once the values it read add up to 500,000 characters of JSON (10,000,000 on Paid; see [Workers plan](#workers-plan)). When it stops, the line starts `"sku": at least 12 entries of the first 1,000 values checked (trash included) hold a value …`, and a changed field whose values read all fit gets a line too: `"sku": the first 1,000 values checked (trash included) fit its new definition; the remaining values were not checked.` (for one value: `the first value checked … fits`). A changed field none of whose values was read says `"sku": its stored values (trash included) were not checked against its new definition (the check stopped before it reached one), so some may not fit.`
- `required`, `accept`, `maxSize` and a reference's `collection` are not checked here: an entry is checked against them the next time it is written. A change of only a `label` or `description` reads nothing.
- If the check itself fails, the update is saved all the same, and the answer warns `The update was saved, but its stored values could not be checked (<message>).`
- An entry holding a value that no longer fits is refused on its next save (also when only another field changes, and when it is published) until the value is fixed or cleared. `export`, and so `deploy`'s first transfer, leaves out any stored value that does not pass the current definition and warns about it (`export` names the first 10 and lists all of them in data.json; `deploy` names all of them), so fix or clear such values before exporting.
- To start a field afresh, without its values, remove it in one update (see **Removing a field** below) and add it again in the next. Removing a field and adding one of the same name in the same update is a type or rule change, not a removal.

**Renaming a field.** In a `collections update` (`PATCH /api/collections/<name>`, MCP `update_collection`), give the field its new name and `renamedFrom: "<old name>"`. Every stored value moves to the new name, in all entries of the collection (the trash included) and in their revisions, in the same database batch as the new definition, so nobody sees a half-moved collection:

```json
{ "fields": [ { "name": "title", "renamedFrom": "name", "type": "text", "required": true }, { "name": "body", "type": "markdown" } ] }
```

- Values keep their type: a string stays a string, a number a number, a list or object stays structured. The answer lists `renamed` (`{ from, to, entries }`, `entries` being how many entries held a value).
- `renamedFrom` is not stored, and once the old name is gone it is ignored, so running the same definition file twice is safe; remove a stale `renamedFrom` before a later edit adds a new field with the old name. Without `renamedFrom`, the old name is a removed field (its values are deleted, see below) and the new name an added one.
- A rename that does not add up (neither the old nor the new name is a field, the new name is already a field while the old one still is, two fields from one name, the old name still in the list) is `validation_failed` and nothing moves. To swap names, go through a name nobody uses. `renamedFrom` works on top-level fields only, not inside a `list`.
- A rename writes every entry and revision row of the collection that holds the field (see [Workers plan](#workers-plan) for the daily write allowance). If D1 cannot finish the batch (`payload_too_large`) nothing changes and the hint describes a step-by-step rename.
- Pages that name the old field are not changed: update them, then run `femtocms check`. An `href` that uses the old name must change in the same update (`validation_failed` otherwise).

**Removing a field.** Removing a field deletes its values from every entry of the collection (the trash included), in the same database batch as the new definition, so entries hold only the fields their collection defines. A field that holds a value in any entry (a stored `null` does not count) is not removed silently: the update is refused with `conflict`, naming each field and how many entries hold a value. If it was a rename, use `renamedFrom`. To remove it, send `allowRemove: ["<field>", ...]` in the same update (CLI `--allow-remove <field>`, repeatable; a field inside a list is written `list.sub`); a name the update does not remove is ignored:

```json
{ "fields": [ { "name": "title", "type": "text" }, { "name": "items", "type": "list", "fields": [ { "name": "name", "type": "text" } ] } ], "allowRemove": ["body", "items.sku"] }
```

- **Each entry keeps its content as a revision.** Every entry that held a value gets a [revision](#revisions) of its content before the removal (`replacedBy` you, `replacedAt` the removal's time); its `updatedAt` and `updatedBy` do not change. An entry with no value (or only `null`) gets none.
- **The answer lists `removed`**, the removed fields that held a value, named as `allowRemove` names them, with how many entries held one: `"removed": [{ "field": "body", "entries": 12 }, { "field": "items.sku", "entries": 3 }]`. It is absent when none did. The `collection.update` row of the [activity log](#activity-log) has the same list in `detail.removed`.
- **A field without values** needs no `allowRemove` and writes no revision; stored `null`s under it are cleared.
- **Inside a list,** removing a sub-field rewrites each list without it, keeping the items and their order; an item that is not an object stays as it is. Removing the whole list removes it as any field.
- **Undo:** add the field again (the same name, a type its values fit), then restore, for each entry, the revision whose `replacedBy` is you and whose `replacedAt` is the removal's time (`entries revisions <collection> <id>`, then `entries restore-revision`; MCP `list_revisions`, `restore_revision`). That brings back the whole entry as it was then, so later edits to it go too; to bring back only the field, read the revision and write the value with `update_entry` (CLI `entries update`). It works while the revision is kept (the newest 20 per entry, plus each author's newest), not after an export and import. An entry in the trash is restored from the trash first. A later rename onto the removed name clears that name in the revisions too, and with it these copies.
- **Cost:** 4 row writes per entry holding a value (its revision, the revision's 2 index rows, and the entry), plus 1 per [index](#fields) on the field: 10,000 entries come to about 40,000 of Workers Free's 100,000 daily row writes (see [Workers plan](#workers-plan)). If D1 cannot finish the batch, the update is `payload_too_large` (`The update did not finish in one database batch, so nothing was changed`) and nothing changes. Remove step by step instead: clear the field a few entries at a time (`save_entries`, CLI `entries batch`, with `{"<field>": null}`; for a field inside a list, write the list without it), then remove it: a field without values needs no `allowRemove`.

**Field names the site reads.** A few top-level field names have a meaning beyond the field itself:

| Name | Means | Read by | Without it |
|---|---|---|---|
| `title` | the headline | the page title (`data-document-title`), `og:title`, the built-in markup's heading, feed item titles, and the names in the trash, revisions and the activity log (the activity log shows the id for entries of a private collection) | the slug, then the id (pages keep their own title and get no `og:title`) |
| `description` | the summary | `og:description`, `<meta name="description">`, feed item descriptions | from the first `markdown` field: a 120-character excerpt (head tags), its HTML (feeds) |
| the first `image` field with a value | the picture | `og:image` | no `og:image` |
| the first `markdown` field | the body | the built-in article markup, the fallbacks above, `entries --file` | — |

A collection (list or single) without `title` gets a warning on `collections create` and on each `collections update` that changes its fields, saying to rename the headline field with `renamedFrom`; `femtocms check` warns about a `data-document-title` on an entry embed of such a collection.

**Warnings.** A response may carry `warnings`, an array of strings, next to the object it returns (a collection or an entry), only when there is something to say; the object itself is unchanged. The CLI prints each as `Warning: <text>` on stderr (not with `--json`, which has them in the output); MCP and HTTP return them. Read them: the write has succeeded.

### Markdown

`markdown` fields are rendered to HTML by the CMS (`html.<field>` with `html=1`, the article body, feeds), the same way everywhere. Reads without `html=1` give only the Markdown source (see [Markdown fields](#without-the-embed-plain-fetch)).

- **Supported:** CommonMark, plus GFM tables and strikethrough with `~~` (`~~old price~~`).
- **Emphasis next to Chinese, Japanese and Korean.** `**…**`, `*…*` and `~~…~~` work right next to CJK text and punctuation with no space (`会場は**「まあぶオートキャンプ場」**です` is bold), following the [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) specification; `__…__` and `_…_` do not work right next to CJK letters (`__「重要」__です` stays text), so use `**` in CJK text.
- **Not supported:** bare URLs, `www.` addresses and e-mail addresses are not turned into links; task lists are text (`- [x] done` is a list item reading `[x] done`); a single `~` does not strike through (`10~20` keeps its tilde); footnotes (with a `[^1]: note` line, `[^1]` becomes a link reading `^1` to a page that does not exist and the note is not shown; write notes as plain text, such as `※1`).
- **Line breaks.** A single newline is a line break (`<br>`) in paragraphs, list items and quotes, a blank line starts a new paragraph, and code blocks keep their lines as written. So text wrapped at a fixed width breaks at every wrap: join those lines.
- **Links.** Write links as `[text](url)` or `<url>` (`<https://example.com>`, `<info@example.com>`).
- **Safety.** Raw HTML is shown as text, not as markup. A link or image whose URL has a scheme other than `http`, `https`, `mailto` or `tel` is dropped and its text kept (entities such as `&colon;` are decoded before this check). Image alt text is plain text.
- **Rules that surprise writers.** A line like `[注1]: 補足` is a link definition and does not appear on the page (write `\[注1]: 補足` to keep it). A line of `---` (or `===`) right under a line of text makes that text a heading; for a rule, leave a blank line before `---`. A line that starts with four spaces is a code block after a blank line; right after a line of a paragraph it continues the paragraph.

### Media and files

Upload a file once, then put its id in an `image` or `file` field. The media object is `{ id, url, stableUrl, version, filename, mimeType, size, width, height, alt, private, createdAt }` (`width` and `height` only for images that femtocms can measure; `private` is `false` for a public file, else the name of the collection a [private file](#private-files) belongs to, which also has `urlExpiresAt` and a `stableUrl` of `null`).

- **Two addresses.** `url` is `<site>/media/<id>/<filename>?v=<version>`: the bytes of that version never change, so it is served `public, max-age=31536000, immutable`. Use it on pages. `stableUrl` is the same path without `?v=` and always serves the newest version, `public, max-age=60`: use it for print, QR codes and links that must never change, and write it in Markdown (see below). Both carry an `ETag` (`"<id>-v<version>"`) and answer `If-None-Match` with `304`. The file name in the path is not used to find the file, so an old link keeps working after a rename. A `?v=` for a version that is gone serves the newest one, with the short cache. Hand-written page HTML that uses a bare `stableUrl` gets the 60-second cache: for an image that will not be replaced, take `url`.
- **Range requests.** Media answers single byte ranges (`206`, `416`), `If-Range` and `HEAD`; several ranges get the whole file. Images, PDF, audio, video and plain text are shown inline; every other type, and SVG, is sent as a download (`nosniff` always).
- **Replace.** `media replace <id> <file>` (HTTP `POST /api/media/<id>/replace`, MCP `replace_media`) puts a new file under the same id: entries keep pointing at it, and the `url` they read back carries the next version number, so pages pick it up without being edited. Nothing is rewritten and no webhook is sent. An image can be replaced only by an image (image fields rely on that); other files may change type, and the response then carries a `warning` naming the new type. The `alt` text stays as it is: a replace does not take `alt` (use `media update`). Replace needs an editor, manager or admin key, as does restoring a version (an editor without `"*": editor`: only for files private to the collections where it is an editor, see [Role table](#role-table-a-role-per-collection)).
- **Versions.** Each replace is a version; the newest 10 are kept (older ones are deleted, and so are their files in R2). `media versions <id>` (HTTP `GET /api/media/<id>/versions`, MCP `list_media_versions`) lists them newest first with the `url` of each. `media restore <id> --version <n>` (HTTP `POST /api/media/<id>/versions/<n>/restore`, MCP `restore_media_version`) makes version `n` current again as a new version, so a restore can itself be undone. A version that is no longer kept is `not_found`. `export` and `deploy` move the current version only.
- **Markdown.** Write `stableUrl` (or `/media/<id>`) in Markdown. When the CMS renders it (`html.<field>`, the article body, feeds), every link or image that points at a media item of this site, absolute on the site's origin or root-relative, is rewritten to that item's current `url`, whatever file name or `?v=` was written, so a replaced file reaches Markdown bodies and keeps the year-long cache. Links to other sites, to ids that do not exist or are in the trash, and the stored Markdown source are left as written. For example, with media `m_8fk2a1b3c4d5` (`menu.pdf`), this Markdown in a `markdown` field:

  ```markdown
  [Download the menu](/media/m_8fk2a1b3c4d5)
  ![Spring menu](/media/m_8fk2a1b3c4d5/menu.pdf)
  ```

  is read back with `html=1` in `html.<field>` with both addresses replaced by the item's current `url` (`/media/m_8fk2a1b3c4d5/menu.pdf?v=3`), and keeps following the file when it is replaced.
- **Same bytes, same file.** Uploading bytes that a live media item already holds as its current version returns that item with `200` and `existing: true` instead of a copy (`201`); its own `alt` and file name stay. `?new=1` (CLI `--new`, MCP `upload_media` with `new: true`) always makes a new item, for example to give a second copy its own `alt`. A replace, an upload in parts and `PUT /api/media/<id>` are not deduplicated. So running an upload again after a failure is safe (the CLI prints `Already uploaded: <id> (same file)  <url>`). The item keeps its own upload time, so `media prune` may list it right away if no entry uses it yet: save the entry before pruning.
- **Deleting media.** `media delete <id...>` (HTTP `POST /api/media/delete` `{ ids, force?, permanent? }` giving `{ trashed }`, or `{ deleted }` with `permanent`; MCP `delete_media` with `ids`, `force` and `permanent`) moves 1 to 100 items to the [trash](#trash), all or nothing; to clear unused files in bulk, use `media prune` (editor, manager or admin; see **Unused media** below). An editor, manager or admin moves any media it may open (an editor in some collections only: see [Role table](#role-table-a-role-per-collection)). A contributor moves only media it uploaded that no entry uses: anything else (someone else's upload, media with no recorded uploader, media an entry uses, `force`) is `forbidden`, naming the ids, and nothing moves. For an editor and above it refuses (`conflict`) media that a live entry of a live collection uses (in a field, a list item or a Markdown link), listing up to 5 uses per media as `collection/slug-or-id`, so no page loses its file by accident; unknown or already trashed ids, and ids that are not media ids, are `not_found`. Revisions and trashed entries do not count here (they do for `prune`), because the question is whether a page breaks. `--force` (`force: true`) moves them anyway; `trash restore` brings them back.
- **Deleting your own upload for good.** `media delete <id...> --permanent` (`permanent: true`, giving `{ deleted }`) deletes media for good, skipping the trash: the database rows, every kept version and its files in R2, and any unfinished upload session for it. Any role that uploads may do it, but only for media it uploaded itself (the uploader is recorded from database version 11; media uploaded before and still holding its first version keeps that version's uploader, and media with no recorded uploader, such as media imported from an export made before 0.28.0, can only go through the trash) and only while no entry, entry in the trash, revision or collection definition (a field's `default`) mentions it; otherwise nothing is deleted (`forbidden` for media that is not yours, `conflict` naming the mentions). It takes ids that are live or already in the trash, cannot be combined with `force` (`validation_failed`) and cannot be undone. It moves the items to the trash first, then deletes their files, then their rows: if that fails part way, they stay in the trash, and running it again (or emptying the trash) finishes. It is for a photo uploaded by mistake: once deleted, its URL answers 404 (copies of a `?v=` URL that browsers and any cache in front of the site already hold may stay with them, and the address without `?v=` may answer from a cache for up to 60 seconds). The activity log records `media.delete` without the file name.

#### Uploading

- **Raw body (any size the zone plan's request limit allows).** `POST /api/media?filename=<name>[&alt=<text>][&private=<collection>][&for=<collection>.<field>]` with the file as the body. `Content-Length` is required; `Content-Type` is optional (without it, or when it is generic such as `application/octet-stream`, the type comes from the extension of `filename`). The body is streamed into R2, and femtocms sets no size limit of its own: Cloudflare's request body limit of the zone's plan is the cap (100 MB on Free and Pro). The CLI stays below it by itself. `?filename=` wins over the Content-Type: a `.json` or `.html` file is uploaded as itself.
- **Upload sessions, for larger files.** `POST /api/media/uploads` `{ filename, size, mimeType?, alt?, replace?, importId?, private?, for? }` (`importId`: the id a file of `femtocms import` is stored under, admin on an empty site; `alt` is refused beside `replace`) gives `{ uploadId, partSize, partCount }` (parts are 32 MiB, at most 10,000); `PUT /api/media/uploads/<uploadId>/parts/<n>` sends part `n` as a raw body (exactly `partSize` bytes, the last part the rest; parts may go in any order or in parallel); `GET /api/media/uploads/<uploadId>` lists the parts stored (to resume); `POST /api/media/uploads/<uploadId>/complete` gives the media object; `DELETE` aborts. A session expires after 24 hours, only the user who started it can use it, and its unfinished bytes count in `usage`.
- **CLI.** `media upload <file>` streams a file up to 64 MiB in one request and uses a session above that, with progress on a terminal; it prints how to continue the upload (`--resume <uploadId>`, same file) when the session starts and again if the upload fails, so a killed process (Ctrl-C, a command timeout) can still be resumed.
- **Private and `for`.** `private=<collection>` (JSON `"private": "<collection>"` in an upload session) stores the file as [private](#private-files) to that collection. The collection must exist and not be in the trash (else `400`, `There is no collection "<name>"`), have `public: false` (else `400`, `Collection "<name>" is public, so it cannot own private files`) and be a collection where the caller has a role (else `403`); nothing is stored when it is refused. The string `false` always means a public file (a query string and a session body can only send strings: `private=false` is the same as leaving `private` out), and `true` is always refused (`400`, `private is false (a public file) or the name of the collection the file belongs to`), because no collection can be named `true` or `false`. `private` is a `400` in the body of a `{ url }` or `{ base64 }` upload (send it in the query), and in a replace. `for=<collection>.<field>` names the top-level `file` or `image` field the file is meant for, and checks its `maxSize`, `accept` and image type before a byte is stored (`413` or `400`). It also decides where the file belongs: private to that collection when it is not public, public when it is. `private` given with `for` must name the same collection (`400` otherwise, and always for a public one), so a file meant for `applications.cv` never ends up public because `private` was left out. `for` works with a raw body and a session, not with `{ url }` or `{ base64 }`; it is what lets a form's key upload (see [Submitter](#submitter-the-key-of-a-public-form)).
- **From a URL.** `media upload --url <url>` (JSON `{ url }`) makes the server fetch the file and stream it into R2, also without a size limit of femtocms's own. A `*.workers.dev` URL cannot be fetched (Cloudflare answers 404 to a Worker that fetches workers.dev). When the other server sends no `Content-Length`, the Worker reads the body chunk by chunk, and a large file can exceed the [CPU time of a request](#workers-plan): download it and use `media upload <file>` instead.
- **Base64 (buffered).** JSON `{ base64, filename }` is held in memory, so the 20 MB limit applies to it only (MCP `upload_media` and `replace_media` with `base64`).

R2's free storage is 10 GB. `usage` counts every kept version and every unfinished upload (until its session expires after 24 hours; reading usage cleans up expired ones, and a reset aborts them all) and sets `storageWarning` at 8,000,000,000 bytes (80 %); the CLI then says so, so check with the owner before uploading large video. Old versions go on their own (10 are kept), and `media prune` lists files that nothing uses.

#### Private files

Every file is public by default: anyone who has its address can open it, and the address never ends. A CV, a quote for one client or internal minutes should stay with the people concerned, so a file can be **private**: it belongs to one collection with `public: false`, as that collection's entries do, and opens only for those who read an entry that holds it, for its editors and for whoever uploaded it (below). The collection is set at upload (`private=<collection>` on `POST /api/media`, `"private": "<collection>"` in an upload session, `media upload --private <collection>`, MCP `upload_media` with `private`, or `for=<collection>.<field>` of a collection that is not public; see [Uploading](#uploading)) and never changes. The media object's `private` is that collection's name.

- **Who can open it.** A key whose role in the file's collection is reader or above (by its own entry or by `"*"`), and one of these holds:
  1. its role there is **editor or above** (a manager or an admin too);
  2. it **uploaded** the file (`createdBy`; a file with no recorded uploader belongs to nobody);
  3. a **live entry of that collection that it can read holds** the file: a reader reads published entries that are live (not scheduled, not expired), a contributor published entries and the drafts it created. "Holds" means the entry's stored data mentions the file's id anywhere: a field, a list item, a Markdown link. Trashed entries and revisions do not count: a file that only they mention opens for editors and the uploader. A file that no entry holds yet (a receipt uploaded before its claim is saved) opens for its uploader and for editors.

  So a reader no longer opens a file that only a draft, a scheduled or an expired entry holds, and a contributor opens the files of its own drafts and of published entries, never of another's draft. Visitors (no key) and submitter keys never, not even the submitter that uploaded it. While the collection is in the trash, its files open for nobody. The rule is the same for the media URL with a key, `media list`, `media get`, the item routes, versions, the trash, the source of a copy, making a link (`media url`), the `url` of a private file in an entry, `html=1` links in Markdown and the errors that name media. A signed link keeps working as it was issued: only making a new link asks the rule.
- **Everyone else gets the answer of a missing file.** `404` on the media URL (never `401`, so existence is not revealed), absent from lists, `not_found` on the item routes, with the same hint for a file that is missing and one the caller may not open.
- **An entry holds only its own collection's private files, and a write adds one only if the writer may open it.** An `image` or `file` field (a field `default` too) takes public files and files private to the entry's collection. Any other id is `validation_failed`, `media not found (missing, in the trash, private to another collection, or a file you may not open)`, the same for every caller on every write (create, update, batch, `PUT`, restore of a revision), so learning an id grants nothing. On those writes the private ids that the new data mentions (in a field, a list item or a Markdown link) and the stored data did not are checked: an id the writer may not open is refused on its path (a list item's own path for a `multiple` field), as a missing file is. Ids already stored stay, and so do values that come from a field `default` (an admin chose them). A submitter may add only files it uploaded itself, besides public files: its form flow (upload, then a draft naming that id) is unchanged.
- **What the CLI prints.** `media upload --private`, `media replace` and `media copy --private` of a private file print the id, the version and `private to <collection>`, then `A link that ends: femtocms media url <id>`; they never print the signed link. `--json` prints the answer unchanged, with its `url`. Run `media url <id>` for a link.
- **The answer.** Its `url` is a link that ends after 1 hour, `urlExpiresAt` says when, and `stableUrl` is `null` (a stable private link would never end). Each item of `GET /api/media/<id>/versions` of a private file carries its own signed `url` and `urlExpiresAt`.
- **Opening with a key.** `GET /media/<id>/<name>` with `Authorization: Bearer <key>` opens the file for a key that may open it (the key must be active and not expired; reads count against no limit). The answer is `Cache-Control: private, no-store`; Range, `HEAD`, `ETag` and inline or download work as for public media. A site's server holds the key and hands the bytes on. A private file is never written to a shared cache.
- **Links that end.** A link is the media URL of one version plus `exp` and `sig` (signed with the site's preview secret): it opens the file without a key until `exp`, with `Cache-Control: private, max-age=<seconds left>`. It lasts 1 hour by default and at most 7 days. `media url <id> [--expires <12h|7d|seconds>]` (MCP `get_media_url`, HTTP `POST /api/media/<id>/url` `{ expires? }`) gives `{ id, url, expiresAt }`; it is for staff who may open the file. `expires` is `<n>h`, `<n>d` or whole seconds, from 1 second to 7 days, else `validation_failed` on `expires`; a public file has no link (`400`: its URL never ends). A link opens the version it was made for: a later replace does not end it while that version is kept (the newest 10), a version that is gone is `404` (never the newest in its place), and trashing or deleting the file, or trashing its collection, ends every link for good: a restore does not bring them back, only links made afterwards open. To end every link to a file, trash it and restore it. Anyone who holds a link can open the file until it ends, so hand it only to the person who should see it.
- **Markdown.** A `/media/<id>` link in an entry read with `html=1` by a key that may open the file becomes a 1-hour link. For anyone else it stays as written and leads to 404.
- **Previews.** A preview token (`/preview/<token>`, `?preview=`, `POST /api/render` with `preview`) opens the private files in the `image` and `file` fields of the entry it previews, as 1-hour links: a quote with its PDF. Files of other entries on the same page stay closed.
- **Who may change it.** A private file follows the caller's role in its collection. An editor, manager or admin who may open it has an editor's rights on it, even on a file someone else uploaded: alt text, replace, versions, making it public (or copying it into public media), the trash (with `force`). For an editor in that collection without `"*": editor` that holds only for files private to the collections where it is an editor: on public media, which every collection shares, it has a contributor's rights (see [Role table](#role-table-a-role-per-collection)). A contributor keeps a contributor's rights. Deleting for good without the trash stays with the uploader (`media delete --permanent`).
- **Making it public.** `PATCH /api/media/<id>` `{ "private": false }` (`media update <id> --public`, MCP `update_media` with `private: false`) makes a file public for good: it leaves its collection and keeps its id and URL. It needs an editor's rights on the file (above), and is logged as `media.update`. It is one way: a public file was served publicly, and copies may sit in caches for a year, so any other `private` on `PATCH` is `validation_failed` (`private can only be false here (make a private file public)`), with a hint that names copy. The string `"false"` is read as `false` here too. A replace keeps the item's collection and refuses `private` and `for` with `400`. Making a file public sends no rebuild webhook: a site fed by it shows the file after the next entry save or rebuild.
- **Copying.** `POST /api/media/<id>/copy` `{ "private": "<collection>" }`, or `{ "private": false }` for a public copy (`media copy <id> --private <collection> | --public`, MCP `copy_media`), answers `201` with a new item: a new id and URL, the source's current version only (its bytes, `filename`, `mimeType` and `alt`) as version 1, the caller as its uploader, never deduped. The source stays as it is. The bytes are copied inside Cloudflare (R2 to R2, a large file in parts), so a large file never crosses the client's network. It needs a key that may open the source (else the answer of a missing file) and may upload into the target: a private target is checked as an upload's `private` (above). The string `"false"` is a public copy, `true` and `"true"` are `validation_failed`, and a target that cannot own files (missing, in the trash or public) is `400 bad_request` with the message an upload gives. A public copy of a public file takes any staff; a public copy of a private file needs the same rights as making it public (an editor's rights on the file, above), else `403 forbidden` with a hint to copy it into another collection. So a contributor may copy a private file it opens into another collection it may upload into, but not into public media; a submitter may not copy. One write against a key's limits, logged as `media.copy`. Uses:
  - one file in two collections: copy it into the second;
  - hiding a file that was public: copy it private, put the copy into the entries, then delete the old one (copies of its URL that caches already hold may stay with them);
  - a hired applicant's CV: copy it from `applications` to `staff`, then keep or delete the original as the application requires.
- **The collection's life cycle.** A collection that owns private files, live or in the trash, cannot be made public (`409 conflict`, naming how many; make each public, or copy it elsewhere and delete it). Trashing the collection closes its files for everyone and ends every link to them; they are part of its trash item, not listed on their own. Restoring it opens them again (old links stay dead). Emptying the trash deletes them for good with it (rows, versions and R2 files, logged as `trash.empty` by id), so no file outlives its collection.
- **Same bytes.** Only public uploads dedupe, and only against public items; a private upload is always a new item.
- **Activity log.** A private item is named by its id, not its file name (names are personal). Making it public logs the id too; later rows use the name. A copy logs `media.copy` on the new item, with the source's id in `detail` (`from`).
- **Copies of the site.** `export` and `deploy` carry private files with their collection, their uploader and whether a form uploaded them (so the sweep still takes an unused one); keep an export folder like a password (see [Export and import](#export-and-import)).

### Entries, drafts and publishing

An entry has an `id` (`e_...`), an optional `slug`, a `status` (`draft` or `published`), `data` (the field values), and `createdAt`, `updatedAt`, `publishedAt`, `unpublishAt`. Fetch by id or by slug.

- A new entry is a draft unless you give `status: "published"`. Publishing checks the required fields. Types, lengths and ranges are validated on every write, so an AI can fill a draft in step by step.
- **`required` is enforced when you publish**, not when you save a draft. The error lists the missing fields. A submitter is the exception: its draft is all it ever sends, so a submitter's create checks the required fields too (`validation_failed`, naming each).
- A field you send replaces that field whole: a whole text, a whole list, a whole JSON value. Send only the fields you change. Never send back values you got through `expand`, or HTML you got with `html=1`.
- `null` clears a field. A required field cannot be cleared on a published entry (or one the same write publishes). A unique field can be cleared.
- Contributors save drafts. Editors, managers and admins also publish and edit published entries.
- **References the public cannot see.** When a write leaves an entry published, every reference in it is checked: one to an entry the public cannot see (a draft, scheduled, expired, or in a collection that is not public) gets a `warnings` entry naming the field path and the id. The write still succeeds; publish the target too, or change the reference. The warning is left out when the entry's own collection is `public: false`: no public page shows that entry either. Public collections keep it.
- **Scheduling:** publish with a future `publishedAt` (CLI `entries publish --at`, MCP `publish_entry`'s `publishedAt`, or the publish request body). Include a time zone offset (e.g. `2026-12-12T09:00:00+09:00`); without one the time is UTC. The entry stays hidden from the public and read keys until then and appears by itself (up to a minute later, because of the public cache). Staff keys see it; `filter[publishedAt][gt]=<now>` lists what is scheduled.
- **Expiring:** `unpublishAt` takes a published entry down at a set time (a campaign, a "closed today" notice). Set it when you publish (CLI `entries publish --until`, MCP `publish_entry`'s `unpublishAt`, or the publish request body) or with an update (`null` clears it; CLI `--unpublish-at`, where `none` clears it). From then on the public and read keys no longer see the entry, in lists, single reads, references, the feed and the embed (up to a minute later, because of the public cache). Nothing runs at that time: the status stays `published` and staff keys still see it; `filter[unpublishAt][lte]=<now>` lists what has expired. It must be later than `publishedAt`, and publishing with an `unpublishAt` that has already passed is refused. Unpublishing keeps it.
- Failed writes return a structured error, `{ "error": { "code", "message", "issues": [{ "path", "message", "expected", "received" }], "hint" } }`, so the caller can fix the input itself. Messages are in English; branch on `code`, whose values are fixed, rather than on the message text.
- **Who reads drafts.** An editor, manager or admin reads every draft of the collections where it has that role. A **contributor** reads the published entries of its collections and **the drafts it created** (`createdBy`, whichever of its keys), never another's draft or a draft with no creator. That turns a collection into an inbox: where departments are contributors and HR is editor, each sender sees only what it sent and HR sees all. For a contributor `status=draft` lists its own drafts, `pending` its own drafts with a review request and `all` the published entries and its own drafts; stats, `expand`, embeds, previews, revisions, the trash list, usage counts, the activity log and private files follow the same rule, and another's draft reads as one it cannot see (`404 not_found`, `null` in a reference, left out of a `multiple`), as for a reader. An update, trash, restore, revision restore or review request of another's draft is `404` too (it was `403`), because the draft is not visible; a restore from the trash answers `"<id>" not found in the trash`, exactly as for an id that is not there, live or trashed. A `PUT` of a single collection over another's draft keeps the `403` `A contributor can only edit drafts they created`: a single always exists, and a `PUT` is not a write by id. A reader, a visitor and a submitter read no drafts; a time-limited preview token opens the entry it names (see `preview`). A [ledger](#ledgers)'s balance is the exception: it counts every line.
- **Asking for drafts without the right is refused.** `status` `draft`, `pending` or `all`, on a list or on [stats](#stats), from a caller whose role in that collection reads no drafts (a visitor, a reader, a submitter, or no role) is `403 forbidden` (`401 unauthorized` without a key), never answered with published entries: `Drafts are not visible to you in "<collection>", so status=<status> cannot be used`, with the hint `Your role in "<collection>" is reader: you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "<collection>".` (no role: `You have no role in "<collection>": ...`; a submitter: `A submitter key reads what a visitor reads: ...`; without a key: `status=<status> needs a key with the contributor role or above in "<collection>"`). `status=published`, or no `status`, is allowed for everyone. A private collection the caller cannot see stays `404 Collection "<collection>" not found`. The HTTP API, the CLI and MCP give the same answer. An embed never sends `status`: it reads published entries only, and a `data-filter` on `status` (`status=draft`) is a filter on the built-in field, so it shows nothing for drafts. A script that sent `status=all` with a reader key drops it, or sends `status=published`.
- **Publishing in a private collection releases the entry inside the company.** In a collection with `public: false`, publishing makes the entry readable by everyone who reads that collection: readers see it from then on. A draft is "in preparation" for readers, who cannot tell it from nothing. Publish only what all of them may read.
- **Conflicts name only entries the caller can read.** A `unique` value or a slug held by an entry the caller cannot read (another contributor's draft, a trashed one) gets the submitter's answer: `422 validation_failed` `Use another value.`, or `409 conflict` `slug "<slug>" is already in use in collection "<collection>"` with `Use a different slug.`; no holder id, slug or trash state is named. A holder it can read is named as before. Refusals that name entries (deleting media, trashing a collection) do the same: they name the entries the caller can read and count the rest as `an entry you cannot read` or `<N> entries you cannot read` (and `a field default you cannot read`, `<N> field defaults you cannot read`).
- **Changing a slug is safe:** the old slug keeps leading to the entry (see [Former slugs](#former-slugs)).

#### Saving many entries at once

`POST /api/<collection>/batch` (MCP `save_entries`, CLI `entries batch <collection> --file <items.json>`) creates and updates many entries of a list collection in one request:

```http
POST /api/products/batch
Content-Type: application/json

{ "items": [
  { "id": "e_0001abcd0001", "data": { "price": 1030 } },
  { "slug": "p-2001", "create": true, "data": { "title": "New product", "code": "P-2001", "price": 500 }, "status": "published" },
  { "slug": "p-0007", "data": { "price": 2060 }, "status": "published", "publishedAt": "2027-01-01T09:00:00+09:00" }
] }
```

- `POST /api/<collection>/batch` takes `{ items }`: up to the site's batch maximum (see [Workers plan](#workers-plan); `GET /api/me` gives it as `caps.batch`), and at most 10 MB. More is refused: send them in batches of the site's size (the CLI does this). Each request is all or nothing. A series of requests is not.
- Each item names its entry by `id`, or by `slug`. A slug no entry holds is an error, unless the item has `"create": true`. With it, the item creates a new entry with that slug, or updates the entry that holds it. `result` (`created`, `updated` or `unchanged`) says which. To change an entry you know, use its `id`.
- An item takes `id` or `slug`, `create`, `data`, `status` (`"draft"` or `"published"`), `publishedAt` and `unpublishAt`; any other property is refused. `data` is merged into the stored data as `PATCH` merges it. With `id`, a `slug` renames the entry. `status: "published"` on a draft publishes it (as `publish`: required fields, the publish time, scheduling); `"draft"` on a published entry unpublishes it. An item that changes data and status together is one save with one revision. The permissions are those of the single write each item stands for, and the same entry named twice is refused. `single` collections are refused: use `PUT /api/<name>`.
- The answer is `{ items: [{ id, slug, result, status }], warnings }`, in request order. An item that changes nothing is not written and comes back `unchanged`.
- If any item fails, nothing is saved: the answer (`422 validation_failed`) lists each failing item in `error.items` and each problem in `error.issues` (`items[3].data.price`). Fix those items and send the whole batch again. Do not change values a person gave you to make a batch pass: tell them which item and field failed.
- `warnings` is an array of texts, each starting with `items[<i>] (<slug or id>):`. A warning does not stop the save.
- A slug or unique value that another entry holds now is refused, even if the same batch moves it away from that entry: to swap two values, use two batches through a temporary value. If another write changes one of the entries while the batch is being saved, nothing is saved and the answer is `409 conflict`: read the entries again and send the batch again.
- A request that timed out, or failed with `503` and `retrySafe: false`, may have been saved. Compute new values once, before you write, and keep them. Then send the same batch again, which is safe: items already saved come back `unchanged`. Never send values computed from a new read after a partial run (a price raised by 3 % would be raised twice).
- **When your writes change what a list matches, read first, then write.** Publishing drafts changes what `status=draft` matches, and changing prices changes a `sort=price` order. Paging with `offset` while you write skips entries. Collect all the ids first, then write.
- An item cannot reference an entry the same batch creates: create it in an earlier batch.
- Each saved entry writes about 8 rows; unchanged items write nothing.
- **CLI.** `entries batch <collection> --file <items.json>` (`-` reads stdin) takes a JSON array of items, the shape of `items` above, and sends it in batches of the site's size (smaller when a batch would pass 10 MB); each batch is all or nothing, the file as a whole is not. It stops at the first batch that fails, prints the failing items numbered by their place in the file, and says which were saved: fix the file and run the same command again. A `503` is resent up to 3 times.

### Former slugs

When an entry's slug changes, the old one is kept as a **former slug** of that entry, so links that used it keep working.

- **Reading:** `GET /api/<collection>/<slug>` (and MCP `get_entry`) with a slug no entry holds now returns the entry that last left it, with its current `slug`. A client can tell from the answer: the key it asked with is neither the entry's `id` nor its `slug`.
- **Rendered pages redirect:** pages femtocms renders (`deploy --site`, PHP hosting, `femtocms/render`) answer an article URL with a former slug with a `301` to the entry's current URL (path-style or `?slug=`) on the host that was asked, keeping the visitor's other query parameters (not on PHP hosting). One hop, however many times the slug changed. A `?preview=` URL renders instead. embed.js on a `?slug=` page shows the entry and replaces `slug` in the address bar with the current one.
- **The holder wins:** a former slug reserves nothing. Any entry may take it as its own slug; from then on it is that entry's. If that entry later leaves it or is deleted for good, the old URL leads to the entry that left it last, or nowhere.
- **Visibility is unchanged:** a draft, a scheduled or expired entry, or one in the trash is `not_found` by a former slug for anyone who cannot see it by its current slug; there is no redirect that would reveal a new slug.
- **Writes are not resolved:** update, publish, unpublish and delete by a former slug are `not_found`; use the id or the current slug.
- **Preview links** (`preview`, staff only) may name an entry by a former slug too; the token always carries the entry's id.
- **Kept until** the entry is deleted for good (emptying the trash); moving it to the trash keeps them. `export` writes them as `formerSlugs` (newest first) and `import` brings them back, so a rebuild or `deploy`'s first transfer keeps old URLs working.

### Trash

Every delete (entries, media, collections) **moves the item to the trash**. The one exception is `media delete --permanent`, which deletes your own unused upload for good (see below). Deleting a collection moves its entries with it, and its [private files](#private-files) are part of its item: they close, come back with it, and are deleted for good with it. Trashed items disappear from the API, the embed and previews: an image or reference field whose target is missing or in the trash reads as `null` (a `multiple` field leaves it out of the array), and a trashed media file's URL returns 404.

- Restore with `trash restore <id>`; the item comes back as it was (draft or published).
- `trash empty` removes everything in the trash for good (D1 rows and R2 files). It is for a manager or admin and asks for no confirmation: the trash is the undo of every delete before it, and emptying it is the deliberate second step, as in WordPress. Items stay in the trash until someone empties it. There is no way to delete a single item for good, with one exception: the person who uploaded media may delete it for good while nothing mentions it (`media delete --permanent`, see [Media and files](#media-and-files)), so a mistake loses only a file its uploader still has.
- **The trash list** (`trash list`, `list_trash`) shows the entries of the collections where the caller is a contributor or editor that it could read while they were live: a contributor sees published entries and its own drafts (a published entry an editor trashed stays visible to it, as it was before the trash), an editor all of them.
- Who restores: entries follow the edit rule ([Users and roles](#users-and-roles)); media, an editor, manager or admin, and a contributor only media it uploaded that no entry uses (so restoring never puts a file back on a page); collections, an admin.
- While an entry is in the trash its slug stays reserved, so it can be restored.

**Unused media.** `media prune` (and the MCP tool `prune_media`) finds media that no entry uses. Media is *in use* when an entry's stored data, or one of its kept [revisions](#revisions), mentions its id anywhere: an image or file field, an image or file in a list, or a Markdown link or image. So restoring a revision never meets an image that prune took away; revisions are bounded per entry, so this keeps a bounded amount of media. The website's own HTML is not looked at, so an image that only a hand-written page uses counts as unused. Media less than 1 hour old is never listed, so an upload made just before its entry is saved is safe. Entries in the trash (or in a trashed collection) still count as users, with their revisions, so restoring them does not break an image; to prune their media too, a manager or admin empties the trash first. Files [private](#private-files) to a trashed collection are part of its trash item: prune neither lists nor moves them, and `usage` counts them as trashed. Files private to a live collection count the same way: one that no entry holds is unused. Without `--apply` it only lists; with `--apply` it checks again at that moment, moves what is unused then to the trash and lists what actually moved. `trash restore` brings one back, and `trash empty` (manager or admin) frees the R2 space but permanently deletes everything in the trash, not only these files. `usage` shows how much the database and the media take up.

**Form uploads.** A file a submitter's key uploaded (see [Submitter](#submitter-the-key-of-a-public-form)) is not listed or moved by `prune` while it is private: the sweep owns it. Once it is made public it is ordinary media. A form upload that nothing uses (no entry, live or in the trash, no kept revision, no field `default` mentions it) and that is over 1 hour old is deleted for good (rows, versions and R2 objects), at most 20 per run, after each submitter upload and on `media prune --apply`; a dry run deletes nothing. It walks the form uploads with a cursor, so used ones never block it, and an orphan may wait one lap. The sweep writes no activity rows. The prune answer carries `swept`, the ids deleted for good (`[]` on a dry run; the CLI prints `Deleted for good <n> form upload(s) no entry used.`), and `usage` counts what waits as `media.orphans` (CLI row `form uploads`), apart from `unused` and `recent`. Prune needs `"*": editor`, a manager or an admin.

### Revisions

When a save changes an entry's content, the version it replaces is kept as a **revision**. Revisions are kept on update, publish, unpublish, a `PUT` on a `single` collection, a restore, and when a [removed field](#fields) deletes a value from the entry. A save that changes nothing keeps nothing. The upgrade to database version 14 (0.29.0) kept one too, for each entry that still held values of fields removed earlier: the entry as it was before the upgrade, with `replacedBy` null. A revision holds the entry's data, slug, status, publication date and `unpublishAt`, who saved that version (`authoredBy`), who replaced it (`replacedBy`; both are user names), when (`replacedAt`) and why (`message`: the reason the save that replaced it gave, or `null`; so the reason for the current version is in the [activity log](#activity-log), `activity --target <id>`, not in a revision).

- **Retention:** per entry, the newest 20 revisions are kept, plus the newest one from each author. So after an overwrite spree the original author's version is still there. Emptying the trash deletes the revisions of the entries it removes.
- **Who can see them:** contributor, editor, manager and admin keys can list and read the revisions of any entry they can read, including one in the trash (not while its collection is in the trash). For a contributor that is a published entry (its revisions stay readable, the versions from before it was published too) and its own drafts: another's draft is `404`, as the entry is.
- **Who can restore:** a restore needs the same right as editing the entry in its current state (see [Users and roles](#users-and-roles)): an editor, manager or admin for any entry, a contributor only for their own draft. An entry in the trash must be restored from the trash first.
- **Restore** brings back the revision's data, slug, publication date and `unpublishAt` (the dates only when the revision has a publication date). It never changes the status: a published entry stays published, a draft stays a draft. But it brings back that version's publication date, so a future one hides a published entry again until then. The version it replaces is kept as a revision, so a restore can be undone.
- **Fields the collection no longer has** are left out of a restore (top-level fields, and sub-fields of a list), and the answer warns, for example `This revision holds values for fields the collection no longer has: body, items.sku. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.` A value whose field came back with another type fails as any write does (`validation_failed`). A rename onto the name of a removed field clears that name in the revisions too, so the copies kept by the removal are gone.
- **Not exported:** `export` does not include revisions, so a rebuild starts every entry's history afresh.
- **Size:** about 25 revisions per entry: 200 entries of 5 KB come to about 25 MB, well within the [D1 database size](#workers-plan).

### Ledgers

Some numbers change from many hands at once: stock, the seats left at an event, points. Reading the number, computing a new one and writing it back loses changes when two requests overlap. In a test, 20 buyers each took one item from a stock of 10: every request answered `200`, and the stock ended at 9. Nineteen sales were lost without an error.

A **ledger** keeps no such number. Each change is an entry of its own, a **line** (`+30` seats opened, `-2` seats booked by one guest), and the **balance** is the sum of the lines. Add or trash lines rather than overwrite them, so the lines are also the history. (Updating a line is allowed, and it is checked too.) femtocms refuses any line that takes the balance out of its range, even when many lines arrive at once.

**Defining one.** A ledger is an ordinary `list` collection. One top-level `number` field with `integer: true` carries `balance`:

```json
{
  "name": "reservations",
  "public": false,
  "fields": [
    { "name": "event", "type": "reference", "collection": "events" },
    { "name": "seats", "type": "number", "integer": true, "balance": { "by": "event", "min": 0 } },
    { "name": "name", "type": "text", "maxLength": 100 }
  ]
}
```

- `balance.by` (optional) names a top-level `reference` or `select` field of the same collection, not a `multiple` one. Each value of it is a **group** with its own balance (here, each event). Without `by`, the whole collection is one group (a points bank, say).
- `balance.min` and `balance.max` are integers. Give at least one of them. With both, `max` may not be below `min`.
- **Refused** with `validation_failed`, naming the path: `balance` on a field of another type, inside a `list`, or without `integer: true`; neither `min` nor `max`; `max` below `min`; a `by` that names no field, the field itself, a field of another type, or a `multiple` field; a second `balance` field in the collection; a `single` collection.
- The balance has its own index, built and dropped with the definition. It does not count toward the 5 field indexes of a collection.

**Which way the signs go.** The balance is what is left (stock on hand, seats free, points held). A line that adds to it is positive, a line that takes from it is negative, and `min: 0` then means "never sell what is not there". In JSON write `10` and `-7`: a leading `+` is not JSON, and `"+10"` (a string) is refused by a `number` field. Show people the amounts without the sign ("received 10, shipped 7"); the sign lives in the ledger.

**Example: stock.** A `products` collection, and a private ledger of stock moves, one line per receipt, shipment, return or count correction:

```json
{
  "name": "stock-moves",
  "description": "Stock moves, one line each. qty: received +, shipped -, returned by a customer +, returned to the supplier -, a count correction by the difference. The stock is the balance; never store it as a number.",
  "public": false,
  "fields": [
    { "name": "product", "type": "reference", "collection": "products", "required": true },
    { "name": "qty", "type": "number", "integer": true, "required": true, "balance": { "by": "product", "min": 0 } },
    { "name": "kind", "type": "select", "options": ["received", "shipped", "returned", "count"] },
    { "name": "note", "type": "text", "maxLength": 200 }
  ]
}
```

```sh
femtocms entries create stock-moves --data '{"product":"e_abc","qty":10,"kind":"received"}'
femtocms entries create stock-moves --data '{"product":"e_abc","qty":-7,"kind":"shipped"}'
femtocms entries create stock-moves --data '{"product":"e_abc","qty":-5,"kind":"shipped"}'
# 409: This would take the balance of qty for product "e_abc" below 0 (it is 3)
femtocms entries balance stock-moves e_abc   # 3
```

Every status counts, so the lines need no publishing. Each line keeps `createdAt` and `createdBy`, so the lines answer "what moved, when, by whom" (`entries list stock-moves --json`, or the [activity log](#activity-log)). The `description` tells the AI which way the signs go; a server or program that writes lines sets the sign itself.

**What a line is.** A line is any entry of the collection that is not in the trash, whatever its status: draft, published, scheduled, or past its `unpublishAt`. An entry with no amount counts as 0. In a ledger with `by`, a line with an amount must name its group: an amount without a `by` value is `validation_failed` on `data.<by>`. A group with no lines has a balance of 0.

**Status as the state of a booking.** Every status counts, so the status can carry the state of a line:

- A draft is a provisional booking (仮予約). A submitter can only create drafts, so a form makes exactly that.
- Publishing it confirms the booking (本予約). `publishedAt` says when, and the [activity log](#activity-log) says who.
- Moving it to the trash cancels the booking, and its seats come back.

Drafts and published lines both hold their seats. So confirming never fails for lack of room, and the ledger cannot be overbooked. A draft does not expire by itself: staff cancel the bookings that will not be confirmed. "Published" says nothing about visitors here: in a collection with `public: false`, published lines show nothing to visitors. Who sees a line follows the collection's `public` and the keys, as everywhere else.

**The check.** Every write that changes a group's sum checks each group it touches:

- creating a line (one entry, a batch, a submitter's form);
- updating a line: a new amount, or a new `by` value (then both the old and the new group);
- moving a single line to the trash, restoring it from the trash, and restoring a revision of it.

Restoring a line from the trash is refused with `validation_failed` when the ledger cannot count it: an amount without a `by` value (`data.<by>`), or an amount that is not an integer (`data.<field>`). Such a line was written before the balance was added. A trashed entry cannot be edited, so to bring it back: remove the balance, restore the line, fix it, and add the balance again.

The check runs in the same database transaction as the write and reads the end state, so writes that arrive together cannot slip past it. A batch is judged by its end state, not item by item: `[-1, +10]` on a balance of 0 passes (it ends at 9), and two `-1` lines on a group with 1 left are judged together and refused. Publishing and unpublishing change no sum. Trashing or restoring a whole collection checks nothing (the ledger leaves or comes back as a whole), and neither does emptying the trash (lines in the trash already count as gone).

**A refusal** is `409 conflict`, and nothing is saved. `(it is <n>)` is the balance before the write.

| Case | `message` | `hint` |
|---|---|---|
| Below `min` | `This would take the balance of seats for event "e_abc" below 0 (it is 1)` | `Only 1 left for e_abc.`, or `Nothing is left for e_abc.` when the balance is already at `min` or below |
| Above `max` | `This would take the balance of seats for event "e_abc" above 30 (it is 29)` | `There is no room above 30 for e_abc.` |
| Below `min` by removing or lowering a positive line (trashing the opening `+30` line) | the same as below `min` | `Lines still use it.` |
| A ledger without `by` | `This would take the balance of points below 0 (it is 3)` | the same hints, without `for <group>` |
| The caller cannot read the collection (a submitter on a `public: false` ledger) | `No room left for this line` | `Nothing was saved.` |

- The last row names no group and no balance, so a form key learns nothing about other bookings.
- A batch refusal also carries `error.items: [{ index, code: "conflict", message, hint }]`, with the index of the first item that touches that group.
- `409 conflict` `The balance changed while this was being saved` means the write was refused, but other lines changed the balance before femtocms could say which group: read the balance again, and send the same line again if there is room. `409 conflict` `The collection changed while this was being saved` means the balance (or another part of the definition) was changed during the write: read the collection again and retry. Trashing a line that another request changed meanwhile gives the usual `409 conflict` (`The entry changed while it was being saved`): read it again and retry.
- **To remove lines that net to zero**, trash them pair by pair, the return (the line that adds back) first and then its checkout, or leave them. Trashing every checkout first shows phantom stock in between.
- **Do not change the amount to make a line pass.** Tell the person (sold out, full). The balance shows what is left; booking a smaller amount is the person's decision.
- A write that a key's [write limits](#key-expiry-and-write-limits) let through counts even when the balance refuses it.

**Reading the balance.** `GET /api/<collection>?balance=1` answers one item per group:

```json
{ "items": [{ "event": "e_abc", "seats": 3 }, { "event": "e_def", "seats": 0 }], "limit": 10, "offset": 0, "hasMore": false }
```

- Without a filter it lists every group that has lines (a line with an amount and a group), ordered by the group value. `limit` and `offset` page the groups as in a list, with `nextOffset` when `hasMore` is true. Without `by` the answer is one item, `{ "items": [{ "points": 12 }], ... }` (none with an `offset` of 1 or more).
- `filter[<by>]=<value>` (or `filter[<by>][eq]=<value>`; for a `reference`, the value is the entry's id) answers that group, and `filter[<by>][in]=a,b` answers those groups (1 to 50 values): one item per value asked, ordered by value, with 0 for a group that has no lines. `offset` skips into that list, so `filter[event]=e_abc&offset=1` answers `items: []`.
- Any other parameter is `400 bad_request`: `sort`, `fields`, `expand`, `html`, `total`, `status`, and any other filter or operator. So no one can probe drafts by their other fields. `balance=0` is a plain list, and a collection without a balance is `400`.
- **Who may read it:** anyone who can list the collection: a visitor of a public collection, a reader key (give it `--roles <ledger>=reader`), staff. **A balance counts every line; a reader or contributor sees only the lines it may list** (a reader the published lines, a contributor those and its own drafts), so a total may not match the lines it can list. The balance is the number the rule is checked against: a contributor booking a checkout needs the true room, and a sum shows no line.
- **Caching:** without a key the answer is cached like any public read (`public, max-age=60`), so it may lag by up to a minute. With a key it is `private, no-store`.
- The CLI has `femtocms entries balance <collection> [value]`, and MCP has `get_balance` (its `group` is the group's value, such as an event's id, not the field name).
- `?balance=1` is not [`?stats=`](#stats): a balance always counts drafts and groups by `by`, while stats follow `status` and do not group.

**Cost.** No total is stored. Each check and each read visits every line of the group in the balance index. That is fine for thousands of lines per group.

**Changing a balance.** Adding a `balance`, moving its `min` or `max`, or changing its `by` is checked against the lines already written:

- If the lines break the new balance, the update is refused with `409 conflict`, naming up to 5 groups and their balances (`The lines already break this balance: event "e_abc" is at -2 (below 0)`). Nothing changes.
- Lines with an amount but no `by` value block the change too (`409 conflict`, naming up to 5 of them). Set their `by`, or clear their amount, first.
- So do lines whose amount is not an integer (`409 conflict`, `Lines have a seats that is not an integer: …`, naming up to 5). They can only date from before `integer: true` was set. Set them to whole numbers, or clear them, first.
- The save is guarded against lines written meanwhile. If lines written during the save break the new balance, the answer is the same `409 conflict` (`The lines already break this balance: …`). If the save's check failed but a new read finds nothing broken (other lines mended it), the answer is `409 conflict` `The lines changed while the balance was being saved`: send the update again.
- Removing a `balance` is always allowed.
- **Renaming the `by` field:** send the field's new name with `renamedFrom`, and set `balance.by` to the new name in the same update. A `balance.by` that still names the old name is `validation_failed` (`"item" is renamed to "product" in this update: set balance.by to "product"`). Removing the `by` field without changing the `balance` is `validation_failed` too.

**Import.** An import is refused, and nothing is imported, when a group would end out of range (see **Ledgers** in [Export and import](#export-and-import)).

**Where the keys live.** femtocms checks only what nobody else can: the range of the sum under writes that arrive together. The rules of a single line (a party of 1 to 4, no positive lines from the public) belong to the business. So:

- **The key that writes lines lives on a server** that checks each line before sending it: the site's own Worker, PHP, a Node route, a back-office program. Never in a page: anyone can read a key in a page and send any amount (`+100` seats, or `-50` to take them all).
- **Any key that reads the ledger lives on the server too.** A reader key of the ledger also reads its published lines, which are confirmed bookings with names. The server reads the balance and shows the visitor only that.
- Make the ledger `public: false`, so lines with names stay private. A public ledger's balance and published lines are readable by anyone.
- The page posts to the site's own server, which sends the line and answers a `409` as "full". `femtocms guide form --reservations` prints the whole setup: an `events` collection, a `reservations` ledger, and a submitter key and a reader key, both with a role in it only and kept on the server.

### Stats

An AI asked for a total ("December's sales", "the average price") would otherwise page through every entry and add the numbers up itself, which costs more with every entry. `GET /api/<collection>?stats=<field>[,<field>…]` answers count, sum, average, minimum and maximum of number fields in one read, over the entries a list with the same `filter` and `status` would match:

```
GET /api/<collection>?stats=amount,qty&filter[date][gte]=2026-12-01&status=published
```

```json
{
  "entries": 128,
  "stats": {
    "amount": { "count": 128, "sum": 452000, "avg": 3531.25, "min": 500, "max": 28000 },
    "qty":    { "count": 120, "sum": 310, "avg": 2.5833333333333335, "min": 1, "max": 9 }
  }
}
```

- `stats` names 1 to 10 distinct top-level fields of type `number`, comma-separated (spaces and empty items are trimmed). The answer keeps them in the order asked. An empty value, more than 10 names, a name given twice, a name that is not a field (built-in names such as `createdAt` included) and a field of another type are each `400 bad_request`, naming it; for an empty value, an unknown name or a field of another type, the hint lists the collection's number fields.
- `entries` is the number of entries the filters match (the count `total=1` gives).
- Per field: `count` is the matched entries whose value is a number (an empty value does not count), `sum` their sum (`0` when `count` is 0), `avg` is `sum / count`, and `min` and `max` the smallest and largest. `avg`, `min` and `max` are `null` when `count` is 0.
- Only values stored as JSON numbers count. A value stored as text (left from before the field was a number) or a boolean is not counted, and does not change `sum`, `min` or `max`.
- With `stats` come only `filter[...]` (every operator a list takes) and `status`. Every other list parameter (`limit`, `offset`, `sort`, `fields`, `expand`, `total`, `html`, `balance`) and any other name is `400 bad_request` (`"limit" cannot be used with stats`); a second `stats` is `400` too. Names that start with `_` are ignored.
- **Who sees what:** exactly the list's. A visitor sees only public collections and their published, live entries (scheduled and expired ones left out); where its user has no role a key reads as a visitor (nothing of a private collection); `status` works as on the list: `draft`, `pending` and `all` are for callers who read drafts (a contributor's stats count its own drafts), and a caller who reads none is refused (`403`, or `401` without a key; see [Entries](#entries-drafts-and-publishing)), never answered with published entries. A collection the caller does not reach (a [restricted](#role-table-a-role-per-collection) one, for a `"*"` caller) is `Collection "<name>" not found`.
- **Caching:** without a key the answer is cached like a list (`public, max-age=60`); with a key it is `private, no-store`.
- A `single` collection is `400` (stats are for lists).
- **Numbers:** `avg` and sums of non-integers are computed in 64-bit floating point. Sums of integers are exact up to 2^53; a sum past the 64-bit integer range is still answered, as a floating-point number.
- **Cost.** One statement reads every matching row, like `total=1`. A [field index](#fields) on a filtered field narrows the rows, but the sum still visits each matching row. That is fine for tens of thousands of entries.
- The CLI has `femtocms entries stats <collection> <field>[,<field>…]` (`--filter`, `--status`), and MCP has `get_stats` (`collection`, `fields`, `filter?`, `status?`).

### Activity log

The site keeps a log of who did what, when, why, and through which connection. Revisions hold what an entry contained; the log holds only who did what and the reason the writer gave. A row is written together with the change it records, so a change never happens without its row, and a save that changes nothing logs nothing.

- **What is recorded:** entries (`entry.create`, `entry.update`, `entry.publish`, `entry.unpublish`, `entry.trash`, `entry.restore` from the trash, `entry.restore_revision`, `entry.request_review`); collections (`collection.create`, `collection.update`, `collection.trash`, `collection.restore`); media (`media.upload`, `media.replace`, `media.restore_version`, `media.update` when a private file is made public (`detail` `{"public": true}`) or its alt text changes (`{"alt": true}`, never the text; both in one call give one row `{"alt": true, "public": true}`), `media.copy` (on the new item, `detail` `{"from": "<source id>"}`), `media.trash` (`media prune` too), `media.restore`, `media.delete` for `media delete --permanent`, with no `label`, so the file name of a photo deleted for good is not kept; earlier rows of the same item keep theirs); `trash.empty`; people (`user.add`, `user.update`, `user.remove`, `key.create`, `key.revoke`, `key.update` when a key's [where rule](#where-a-key-may-be-used-from) changes (`detail` `{"user", "where"}`, `where` the new rule or `null`), `key.connect` when an OAuth approval makes an app key, `key.redeem` when an invitation is exchanged (`detail` `{"user"}`, written as the key it became), `key.reuse` when a used invitation is exchanged again (`detail` `{"user"}`; at most one row an hour per key, which is how a manager learns of a stolen invitation), `key.rotate` when a key gets a new secret (`detail` `{"user", "kept", "revoked"}`, the number of its children kept or revoked, and the writer's message), `key.refuse` when a key is used from a place its rule does not allow (`detail` `{"ip", "host"}`; at most one row an hour per key)); the site (`webhook.set`, `webhook.clear`, `site.import`, `site.reset`). A save that publishes or unpublishes is `entry.publish` or `entry.unpublish`, whichever way it was sent (a `PUT`, a batch item). A batch logs one row per item it changed. An upload that finds the same file already stored (`existing: true`) logs nothing, and nor does an alt-text edit to the same text.
- **One row per item, or one per operation.** Emptying the trash logs a row for every item it deletes for good, the entries of a trashed collection too, so `target=<entry id>` still finds what happened to an entry after it is gone. An operation that takes other items along logs one row with the count in `detail`: trashing or restoring a collection, removing a user (their keys), `keys create --replace`, revoking a key (its child keys), and `site.reset`.
- **Not recorded:** reads, sign-ins, failed or refused requests (a key's use from a place its rule does not allow is the one refusal that is, at most once an hour), preview URLs, the sweep that deletes unused form uploads, `deploy`, `upgrade` and `destroy` (Cloudflare's audit log has those), scheduled times passing, and the owner key that `deploy` and `dev` create (the key list shows when it was made).
- **A row** is `{ id, at, action, targetType, targetId, collection, label, user, userId, keyId, connection, message, detail }`. `user` is the caller's name at the time. `connection` is the calling key's label (for an app key, the app's name), else its prefix. `message` is the reason the writer gave (see **Message** below), or `null`. `label` is the target's title, name, file name, or key label or prefix at the time (for an entry of a `public: false` collection, its id: such a collection holds what visitors send; for a private file, its id), up to 200 characters, so the row reads after the target is renamed or gone; `collection` is the entry's collection, or the collection's own name on its own rows (so `collection=news` finds both), or, on a media row, the collection of the file (`null` for a public file), so `collection=news` finds the files private to `news` too. Media rows written before 0.31.0 took the collection of their file when the upgrade ran; a row whose file was already gone shows `collection: null` and only managers and admins see it. `detail` is small JSON or `null`: on `user.add` the user's role table and invite permission (`{"roles":{"news":"editor"},"canInvite":true}`, `canInvite` only when given; `restored: true` when a removed user came back); on `user.update` only what changed, each as `from` and `to`: `roles` (the whole tables), `name`, `canInvite`, `invitedBy` (`{"invitedBy":{"from":"u_...","to":null}}` when an admin made an invitee independent), plus `widerInvitees` (the names of the invitees who now have more than the user, after a delegate was narrowed; see [Delegated invites](#delegated-invites)); rows written before 0.36.0 keep `role` and `collections` (the log is never rewritten); how many entries or keys went along, the app of a `key.connect` (its name, as the app key's label), the counts in an imported file (`site.import`). It never holds entry data, a key or its hash, or a request body; a webhook row holds only the URL's origin. Setting the webhook logs `webhook.set` every time (setting it resets its delivery state); `webhook.clear` logs only when a URL was set, and `site.reset` only when something moved.
- **Who reads it:** everyone with a key but a submitter, with `femtocms activity`, `GET /api/activity` or MCP `list_activity` (readers have no MCP). A row is visible to whoever can read its target, and everyone also reads the rows about their own keys and their own user.

  | Caller | Rows | `keyId`, `connection` | Answer |
  |---|---|---|---|
  | visitor (no key) | none | | `401 unauthorized` |
  | submitter | none | | `403 forbidden` |
  | reader | only the rows about their own keys (`key.create`, `key.revoke`, `key.update`, `key.connect`, `key.redeem`, `key.reuse`, `key.rotate`, `key.refuse`: their child keys and app keys are their own keys) and the `user.*` rows about themselves (who added them, every change of their table). No entry, collection or media rows | shown on those rows when written with one of their own keys | `200` |
  | contributor, editor (the strongest role of their table) | the rows above, plus, in the collections where they are an editor, every entry, collection and media row; in the collections where they are only a contributor, the rows whose target they may read: rows they wrote themselves, `collection.*` rows of that collection, `entry.*` rows of an entry that is published or was created by them, `media.*` rows of a file they may open; media rows about public files; no other user, key, webhook or site rows, and no row whose file was gone at the upgrade to 0.31.0. Where they are only a contributor, rows of an entry or a file deleted for good show only to the user who wrote them. Through `"*"`, only collections that still exist (live or in the trash) count: the rows of a collection deleted for good (the trash emptied), restricted or not, leave the view, unless their table names that collection. A [delegate](#delegated-invites) also sees the `user.*` and `key.*` rows of the users they invited (and of their keys), while they hold `canInvite` and the user is still their invitee | `null`, except on the rows about their own keys and their own user that were written with one of their own keys | `200` |
  | manager | every row, what admins did included, but not `key.create`, `key.revoke`, `key.update`, `key.connect`, `key.refuse`, `key.redeem`, `key.reuse` or `key.rotate` of a key whose user is outside a manager's reach (an admin, the owner, a reader-only table, a submitter), and the rows above | `null` on rows by those users (the rule of `keys list`, by the users' current tables) | `200` |
  | admin | every row | shown | `200` |

  An admin on a child key (an app's key, or one made with `keys create --child`) sees the same as a manager, on every channel, and also the rows about the admin's own keys, which a manager's reach leaves out. A delegate's own keys show too: the `key.refuse` of their child key is theirs to read. A caller whose table has no `"*"` of contributor or above reads each of its collections on its own, so the database rows its page reads grow with the size of the table and of the page (about 1,600 rows for a 50-row page over 100 collections); with such a `"*"` the log is walked once, leaving out the collections the table lowers. `user` and `userId` show on every row a caller sees. A filter that names something outside the caller's rows (a `collection` where the caller is not a contributor or editor, a user or key id as `target`) gives an empty page, never a `403`; an unknown `user` name is `not_found` for every role. The log holds no content, so a trashed entry's rows stay visible to those who may read the entry, and an editor of the collection keeps the rows of an emptied trash (a contributor, only those it wrote). A collection deleted for good leaves no row to say whether it was restricted, so its rows show only to a table that names it, to managers and to admins; this also takes the history of an ordinary collection deleted for good from `"*"` editors and contributors. A role table holds names, so a recreated collection with the same name shows the old one's rows. **A residual:** the rows about your own user keep the table as it was written, so a `user.update` row's `detail.roles` may name a restricted collection that you no longer reach (you were named in it when the row was written).
- **Filters:** `since` (at or after) and `until` (before), ISO 8601 dates or date-times, as in `2026-12-17` or `2026-12-17T09:00:00+09:00`, and nothing looser such as `7` or `Dec 17` (the CLI also takes `30m`, `12h`, `7d`, `2w` before now); `user` (a name in any case or a user id, removed users too); `action` (one action, or an area ending in a dot for all of its actions: `entry.`, `collection.`, `media.`, `trash.`, `user.`, `key.`, `webhook.`, `site.`); `collection`; `target` (an id of any kind). Newest first, paged with `limit` (default 50, up to the site's list maximum) and `offset`; the answer is `{ items, limit, offset, hasMore }`, plus `nextOffset` when `hasMore` is true.
- **Message.** Every write may carry a message: the reason for the change, in one line, like a git commit message. It is shown in the log and, for an entry's content, in its [revisions](#revisions). It is optional, trimmed, one line without control characters, and at most 500 characters, and it is refused, never cut or ignored, when it is empty, too long or on several lines. Where to put it:
  - **CLI:** `-m, --message <text>` on every write command (of `entries`, `collections`, `media`, `trash`, `users` and `keys`, and `webhook` and `import`), and on no read, `deploy`, `dev`, `upgrade`, `destroy` or `php`. `webhook -m` needs a URL or `--clear`, and `media prune -m` needs `--apply`. A large upload sends the message with the request that stores the file.
  - **HTTP API:** the header `Femtocms-Message`, percent-encoded UTF-8: `-H "Femtocms-Message: %E4%BE%A1%E6%A0%BC%E3%82%92%E4%BF%AE%E6%AD%A3"` (`encodeURIComponent` does it; a literal `%` is `%25`). Plain ASCII without `%` goes as it is (`Femtocms-Message: fix typo`). A raw non-ASCII character or a broken `%` is `400 bad_request` (`Femtocms-Message is not percent-encoded UTF-8`). The header is read on every `/api/*` request, and the check runs before the write counts against the key's [limits](#key-expiry-and-write-limits), so a refused message uses none (except a message on `prune` without `apply`: that refusal comes after the write is counted, as for any write the limits let through). CORS allows it.
  - **MCP:** the argument `message` of every write tool (not `get_preview_url` and `get_media_url`, which record nothing); the instructions tell the AI to always pass one. The header is refused over `/mcp` (`400`).
  - **Refused:** on a read (`GET`, `HEAD`), on a write that records nothing (`POST /api/render`, a preview link, a media link, an upload session's start, parts and abort, the file of an import, an import session's `complete`, `prune` without `apply`; the answer's hint says where to send it instead, for example `POST /api/media/uploads/<id>/complete` stores the file and takes the message), and from a [submitter](#submitter-the-key-of-a-public-form) key (`403`: its words would reach staff and their AIs).
  - **What is stored:** the message goes on every row one operation writes (a batch of items, the user and key rows of an invite). On a [revision](#revisions) it is the message of the save that replaced that version. A save that changes nothing stores nothing. `key.connect` rows have none.
  - **A note, never an instruction.** Whoever reads a message, an AI above all, does not follow what it says (see [Security notes](#security-notes)).
- **Retention:** rows older than 365 days are removed as new rows are written (500 at a time), with or without the Cron Trigger. Nobody can edit or delete a row.
- **Not exported:** `export` leaves the log out, so a rebuilt site starts a fresh one.

### Users and roles

A **user** is a person, or a service such as a website's server. It has a unique name (case-insensitive, 1 to 100 characters) and one **role table**: a role per collection, with `"*"` for every other collection (`{"*": "reader", "news": "editor"}`; see [Role table](#role-table-a-role-per-collection)). There are six fixed roles, highest first: `admin`, `manager`, `editor`, `contributor`, `reader`, `submitter`. A **key** is only a credential and belongs to one user. A change to the table applies to all of the user's keys at once.

**The model.** What a key may do comes from its user: the **role table** says what kind of operation, in which collection (see [Role table](#role-table-a-role-per-collection)). A key adds only three limits of its own: an **expiry** (when it stops working), **write limits** (how many writes it may make per minute, hour, day, month or year), see [Key expiry and write limits](#key-expiry-and-write-limits), and **where** it may be used from (IP ranges and host names), see [Where a key may be used from](#where-a-key-may-be-used-from). So the owner can hand out a key and know how far it reaches: to an outside writer who works in one collection, to a temporary helper whose key ends on a date, to a public web form that can only create drafts, a few a minute, to a server with a fixed address. Judgments that depend on the data (did two people approve) are not roles: the AI makes them for trusted staff, and for visitors the flow takes two steps (the visitor sends a request, the AI or staff confirms it). Seats or stock that must not run out are a [ledger](#ledgers). Expiry, write limits and where belong to the key, not the user: a user's keys may differ, and a new key starts without them unless given (a key that has a where rule passes it on, see below). When rights must differ, give each holder its own user.

A role is how far an operation reaches:

- **contributor**: what no page shows (their own drafts and uploads).
- **editor**: what pages show, through operations that can be undone (publish, unpublish, trash and restore, replace).
- **manager**: what cannot be undone (emptying the trash), and people. The one exception is open to every role that uploads: deleting your own upload for good while nothing mentions it.
- **admin**: the shape of the site (collections and restoring them, import, export, reset, webhook), and admin, reader and submitter users and keys.

The trash undoes deletes and revisions undo edits; that is why editors may do everything that is undoable. Media is reachable by URL as soon as it is uploaded, so "what no page shows" means not shown on any page, not secret.

A request with no key is a **visitor**. A role applies in the collections its table gives it; in a collection the table gives no role, the user reads what a visitor reads and every write is refused. What names no collection (using `/mcp`, the media list, the activity log's view, child keys, being invited) follows the strongest role of the table.

| | visitor (no key) | reader | submitter | contributor | editor | manager | admin |
|---|---|---|---|---|---|---|---|
| Read published entries of public collections | yes | yes | yes | yes | yes | yes | yes |
| Read published entries of private collections (`public: false`) | | yes | | yes | yes | yes | yes |
| Read drafts and review requests | | | | their own drafts only | yes | yes | yes |
| Media list, trash, revisions, usage; create preview URLs | | | | yes (of what they may read: published entries and their own drafts) | yes | yes | yes |
| Use `/mcp` | | | | yes | yes | yes | yes |
| Create a draft | | | yes (a list collection its table names, nothing else) | yes | yes | yes | yes |
| Create an entry as published | | | | | yes | yes | yes |
| Edit, trash or restore a draft; request a review | | | | own only | any | any | any |
| Edit a published entry; publish or unpublish; trash or restore a published entry | | | | | yes | yes | yes |
| Restore a revision | | | | same rule as editing the entry in its current state | yes | yes | yes |
| Upload media (with its alt text) | | | | yes | yes | yes | yes |
| Change the alt text of existing media | | | | | yes (without `"*": editor`: only files private to the collections where it is an editor, see [public media](#role-table-a-role-per-collection)) | yes | yes |
| Move media to the trash; restore it | | | | own only, and only while no entry uses it | yes (`force` for media in use; without `"*": editor`: as a contributor for public media) | yes | yes |
| Prune media | | | | | with `"*": editor` | yes | yes |
| Delete your own upload for good while nothing mentions it | | | | yes | yes | yes | yes |
| Empty the trash | | | | | | yes | yes |
| List users | | | | | | yes | yes |
| Add, change and remove the users they invited, and list and revoke their keys ([Delegated invites](#delegated-invites)) | | | | with `canInvite` | with `canInvite` | | |
| Read the activity log | | yes (only the rows about their own keys and their own user) | | yes (rows about what they may read, and their own key and user rows; no other people, key or site rows; `keyId` and `connection` only on their own rows) | yes (same, and every row of the collections where they are an editor) | yes (admins', readers' and submitters' keys and connections hidden) | yes |
| Add a user; change a user's role table; remove a user; create, list and revoke other people's keys; invite; give `canInvite` | | | | | | users within a manager's reach, and only such tables ([below](#role-table-a-role-per-collection)) | yes (the owner's keys: the owner only; a child key: see the first note below the table) |
| Rotate, list and revoke your own keys; make child keys ([Your own keys](#your-own-keys)) | | rotate, list and revoke (no child keys) | | yes | yes | yes | yes |
| Restore a collection from the trash | | | | | | | yes |
| Collections, export, import, the rebuild webhook | | | | | | | yes |

- **A child key reaches at most what a manager reaches for people, other people's keys, the webhook and the activity log**, on every channel (CLI, HTTP API, MCP). A child key is an app's key (every app connected through an MCP sign-in page holds one) or one made with `keys create --child`. On a child key an admin adds, changes, removes and invites only managers, editors and contributors and gives only those roles (`403` `A child key reaches only managers, editors and contributors`), and reads the activity log as a manager. A child key of any role manages no keys but invitations, and never invites its own user: it does not list, make, change or revoke anyone's keys, its own included (`403` `A child key cannot manage keys`), and it has no webhook, export or import (an export holds every user and key hash, an import makes users and keys). A root key acts per its role on every channel: an admin's own key sent as a header to `/mcp` reaches admins too. MCP has no tools for other people's keys, the webhook, export, import or reset (a missing tool, not a different permission); MCP's four key tools act on the caller's own keys only. `list_users` lists everyone for a manager's or admin's key, and the users they invited for a delegate's.
- **Preview tokens and signed media links are credentials of their own.** They open what they name until they end (previews up to 30 days, media links up to 7 days), even after the key that made them is revoked or its user is removed or narrowed. A preview opens nothing while its entry is in the trash; a media link ends for good when its file is trashed (see [Private files](#private-files)).
- **Own** means the draft was created by the same user, whichever of their keys was used. A draft with no creator belongs to nobody, so only an editor, manager or admin can edit it.
- A `PUT` on a `single` collection follows the create rule when the entry does not exist yet, and the edit rule when it does.
- **reader** is for a website's server that reads non-public collections. A reader never sees drafts and gets 403 on `/mcp`.
- **submitter** is for a public web form. Its key usually sits on the site's server; a page with no server may hold it, since anyone can read it and it is built for that. It reads only what a visitor without a key reads, and it creates drafts in the list collections its table names and does nothing else. See [Submitter](#submitter-the-key-of-a-public-form).
- **A delegate** is a contributor or editor with `canInvite`: a department head who brings in their own team, within their own roles. See [Delegated invites](#delegated-invites).
- **manager** is an editor who also looks after people: the person in charge on the client's side of a site that someone else built (see [From build to handover](#from-build-to-handover)).
- Differences from WordPress: a contributor can upload media; there is no Author role (use contributor when posts should be reviewed, editor when you trust the person to publish); only a manager or admin deletes for good (by emptying the trash), except that anyone may delete their own upload for good while nothing mentions it, and the trash never empties itself.
- **Own media** means the same user uploaded it. `media list` (and MCP `list_media`) shows who uploaded each item (`createdBy`); media inside entries never does. Media with no recorded uploader belongs to nobody: media from before database version 11 whose first version is gone, and media that an `import` from database version 11 on brought in from an export without `createdBy` (one made before 0.28.0). Media imported before database version 11 counts as uploaded by whoever ran that import, as its first version records. An export from 0.28.0 on carries each item's uploader, and `import` restores it.
- **A reader, submitter or contributor can never change what the public site shows**, by any path (publish, edit a published entry, trash or restore one, restore a revision onto one, `PUT` an existing single entry, change media alt text, delete media an entry uses). Only entries are looked at, as with `media prune`: an image that only the site's own HTML shows counts as unused, so a contributor may move its own such upload to the trash or delete it for good.
- A refused write returns `forbidden` with a hint that says who can do it (a contributor is told to request a review with `entries request-review`, or `request_review` over MCP).

#### Your own keys

Anyone but a submitter manages their own keys: rotate one, list and revoke them, and (a reader excepted) make child keys for apps. Every key operation needs a **root key**, a key that is not a child, for everyone, a manager's or admin's work on other people's keys included; only invitations for other people are open to a child key (an invitation for its own user would hand the app a root key of that user). A child key, an app's key included, that tries one of them gets `403`, `A child key cannot manage keys`: use your own key, from a terminal or over the HTTP API. These operations are open to a key with an expiry, write limits or a where rule, because none of them can widen anything (the other key operations stay closed to such a key, see [Key expiry and write limits](#key-expiry-and-write-limits)).

| | submitter | reader | contributor | editor | manager | admin | owner |
|---|---|---|---|---|---|---|---|
| Rotate your own key | no | yes | yes | yes | yes | yes | yes |
| Make child keys | no | no | yes | yes | yes | yes | yes |
| List and revoke your own keys | no | yes | yes | yes | yes | yes | yes (the last open key stays) |
| Be invited (by the strongest role of the table) | no | yes (by whoever manages them: an admin's root key) | yes | yes | yes | yes (by an admin's root key) | no |

- **Rotate.** `femtocms keys rotate` (`POST /api/keys/rotate`, MCP `rotate_key`) gives the key you use a new secret: the same id, label, expiry, limits, where rule, counters and children; the old secret stops at once (`401 Invalid API key`). The CLI saves the new key into the profile and never prints it; it refuses, before any request, on a key from `FEMTOCMS_KEY` or on the local site, since it could not save the key. Children are kept. With `--revoke-children` (HTTP and MCP `revokeChildren: true`) every child of the key is revoked in the same step: use it when the key may have leaked, since a thief could have made children. A rotation also cancels the sign-ins (OAuth codes) the old key started in the last minute, so a thief's pending sign-in does not survive it. It is logged as `key.rotate`, with your message. Over HTTP and MCP the new key comes in the answer, `{ key, info, children: { kept, revoked } }`, once: store it at once, or this connection fails.
- **Child keys.** `femtocms keys create --child --label <app>` (`POST /api/keys`, MCP `create_child_key`) makes a key for one script or server. It acts as you (or with the narrower table below) and shares your key's write limits and counters (it has no limits of its own: `limits` is refused), ends no later than your key (`expiresAt` left out or `null` copies yours; a later one is `403`, `A child key cannot outlive its parent`), and is revoked with your key or on its own. It may carry a where rule of its own (`--ip`, `--host`, `where`), no wider than yours; both rules are checked at every use, so changing your key's rule changes what its children may do from their next request. A reader cannot make child keys. The label names the app and is required. A child key is not exported.
- **A child key with fewer rights.** `femtocms keys create --child --label <app> --roles <table>` (`POST /api/keys` and MCP `create_child_key` with `roles`) gives the child a role table of its own, in the short form of `users add`: `--roles reader`, `--roles reader,expenses=contributor`, `--roles 'reader,payroll=visitor'`. Left out (or `null`), the child has your rights, as before.
  - **Valid tables.** The values are `reader`, `contributor`, `editor` and `visitor` (`visitor` only next to a `"*"` of reader or above). `manager`, `admin`, `submitter` and anything else are `422 validation_failed` with an issue on `roles.<key>` (`a child key's table takes reader, contributor, editor and visitor`); a child that keeps a manager's rights leaves `roles` out.
  - **Never wider than yours,** checked when the key is made: `403 forbidden` `A child key gets no more than you have`, hint `Wider than yours in: payroll (reader; you are visitor). Give a lower role there, or leave roles out for your own rights.` The `"*"` and `visitor` entries are compared as for [delegated invites](#delegated-invites), [restricted collections](#role-table-a-role-per-collection) included; a manager's or admin's child key compares by rank, so `{"*": "editor"}` passes.
  - **Held for the key's whole life.** What the key may do is computed at every request as the lower of your table and its own, in each collection. Narrowing you narrows the child at once, and widening you never widens it beyond its own table. A table whose collections you later lose reads as a visitor. A table of readers only reads and cannot write, use `/mcp` or invite; a child key with a table of its own never invites.
  - **Restricted collections need a name in the key's table.** The key's `"*"` is expanded before the two tables meet, so a child key whose table is `{"*": "reader"}` does not reach a [restricted](#role-table-a-role-per-collection) collection, even when your own table names it: name it in the key's table (`--roles 'reader,hr-files=reader'`) to reach it.
  - **Shown.** `keys list` has a `roles` column in the short form (`-` for none), `KeyInfo.roles` is the table or `null`, `key.create` logs it as `roles`, and `GET /api/me` answers `keyRoles` for such a key (`roles` stays the user's stored table, `role` becomes the strongest role of the key's effective table).
  - **Only on child keys.** `roles` on any other key creation (`POST /api/users/<user>/keys`, an invitation, `keys create <user>`) is refused as an unknown property (`422`), hint `roles narrow only a child key (keys create --child --roles); a user's table is set with users update.` A narrower person is a narrower user, and a narrower program is a child key of the person who runs it.
- **List and revoke.** `femtocms keys list` shows your own keys, newest first, revoked ones too: your key, the child keys you made, the keys apps got through a sign-in page, and invitations made for you that are not used yet. `femtocms keys revoke <id>` revokes one and its children (the owner's last open key cannot be revoked). Revoking another user's key is `404` for you. A manager or admin lists and revokes everyone in reach with a root key (`GET /api/keys`, `DELETE /api/keys/:id`; no MCP tool); MCP's `list_keys` and `revoke_key` act on the caller's own keys only, for every role.
- **Over MCP** all four tools work only when the session uses your own key, set as a header. A session connected through a sign-in page holds a child key and gets `403`: there, the person runs `femtocms keys rotate` in a terminal.

#### Where keys live

A key is a secret, and a chat is not a safe place for one. Keep keys in the CLI profile (`femtocms login` saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.

- Each key tool returns a new key once and an AI never repeats it in a reply: it puts the key straight into its place and tells the person. The MCP instructions of every role say so, and that an invitation is not a key.
- The CLI never prints a key it did not create for you to copy. `keys create` (without `--invite`) and `keys create --child` print the new key once, as always; `login` and `keys rotate` save it to the profile and show only its first characters.
- The sign-in page of an MCP connector shows a key made from an invitation once, with `Cache-Control: no-store`; the app that connects never gets that key but one of its own.
- An invitation is the thing to send to a person (an email, a chat): it works once, in 7 days, and a reuse is logged. A key is not.

#### Submitter: the key of a public form

A submitter is a service user for a public form: a contact or application form. Its key belongs on the site's own server, which receives the form and posts to femtocms (`femtocms guide form` shows how). The key is still built to be public: a page with no server may hold it in its JavaScript, since it can only add drafts. That is for a plain form only, never for a [ledger](#ledgers): a key in a page could send any amount. A submitter's table names its collections and nothing else (`{"inquiries": "submitter"}`, never `"*"`), and everything it may do is in them.

- **Reads** exactly what a visitor without a key reads: published entries of public collections, never drafts, private collections (even one its table names), the media list, the trash, revisions, usage, preview URLs, users, keys, the activity log, export or `/mcp`. `GET /api/me` works (see [HTTP API](#http-api)).
- **Writes** two things. `POST /api/<collection>` creates a draft in a `list` collection its table names. The body is `{ data, slug? }`, and the schema checks `data` as for anyone else (`422 validation_failed` with the issues). `status: "published"`, `publishedAt` and `unpublishAt` (a `null` too) are refused with `forbidden`, not ignored, as is a `single` collection. `POST /api/media?filename=<name>&for=<collection>.<field>` uploads a file for the form (below).
- **Answers** `201 { "id": "e_..." }` and nothing else: no entry, no `createdBy`, no warnings. An upload answers `201 { "id": "m_..." }` and nothing else.
- **Attachments (a CV).** The `file` or `image` field the file is for must be in a collection that is not public (else `403`, `A form uploads only into a collection that is not public`) and have `maxSize` (bytes; without it the upload is `403`, with a hint), and may have `accept`. The form's server uploads the file as the raw body (`Content-Length` required; not `{ url }`, `{ base64 }` or an upload session; `for` in a collection its table does not name is `403`; any query name but `filename`, `for` and `private` is `400`, naming it; `private`, if sent, must name the collection of `for`), then creates the draft with the file's id in the field. The file is always [private](#private-files) to that collection (a submitter cannot open it, not even its own) and never deduped, and a body over `maxSize` is refused before it is stored. Each upload counts as one write against the key's limits. Its draft may hold public files and files private to its collection that it uploaded itself (not another's: it may not open them); any other id is `validation_failed`, worded as for a missing file. `for` is checked at upload and not stored; the field checks `accept` and `maxSize` again when the entry is written. A form upload that no entry uses is deleted for good after an hour (see **Form uploads** in [Trash](#trash)). `femtocms guide form --attachments` shows the whole form.
- **No message.** A form key sends no `Femtocms-Message` (`403`): a submitter key is public, so its words would reach staff and their AIs. Its rows in the log carry none.
- **Everything else** is `403 forbidden`, with a hint: another route, another collection (`This key has no role in "<collection>"`), batch, any other upload, MCP. It cannot connect by OAuth. The one other thing it can call is `POST /api/render`, which accepts any valid key and renders the public view only (it does not count against the limits).
- **Conflicts tell nothing about other entries.** A `unique` value that is taken is `422 validation_failed` (`Use another value.`), a slug that is taken is `409 conflict` (`Use a different slug.`); the answer never names the entry that holds it and never mentions the trash.
- **Limits are required.** A submitter's key always has write limits: `keys create` without `--limit` gives `5/minute` and `100/day`. See [Key expiry and write limits](#key-expiry-and-write-limits).
- **Only an admin manages a submitter**, with a root key (not a manager, not a child key; no MCP tool gives the submitter role). A table changes to or from a submitter table only while the user has no active key (`conflict`; run `keys revoke` first, or `users remove` and then `users add`): a public key must never silently gain reads, and a key made without limits must never silently become a form key. Changing which collections a submitter writes to (`--roles inquiries=submitter,orders=submitter`) keeps its keys.
- **On a ledger:** a line that would take a balance out of its range is `409 conflict`. On a `public: false` ledger the answer is only `No room left for this line`, naming no group and no balance.
- **From a page:** the API answers any origin (CORS, with `Authorization`, `Content-Type` and `Femtocms-Message` allowed), so a page with no server can post with the key. See [Two worked examples](#two-worked-examples).

#### Role table: a role per collection

A user's `roles` is one table, `{ "<collection>": role, "*": role }`, where `"*"` stands for every other collection, those made later included. It replaces the role and scope of before 0.36.0: an editor limited to `news` and `column` is `{"news": "editor", "column": "editor"}`, an editor of the whole site `{"*": "editor"}`.

| Kind | Table |
|---|---|
| admin, manager | exactly `{"*": "admin"}` or `{"*": "manager"}`: they work across the site (the trash, people, the shape of the site) |
| submitter | 1 to 100 named collections, every value `submitter`, no `"*"` |
| everyone else | 0 to 100 named collections and an optional `"*"`, at least one entry. Values: `reader`, `contributor`, `editor`, and `visitor`, which takes one collection out of a `"*"` of reader or above |

- **The lookup.** The role in a collection is its entry, else `"*"` (unless the collection is [restricted](#collections), below), else none. A specific entry wins over `"*"`, upward or downward: `{"*": "reader", "news": "editor"}` publishes in `news` and reads everything else; `{"*": "editor", "payroll": "reader"}` edits everywhere but only reads `payroll`; `{"*": "reader", "payroll": "visitor"}` reads everything but `payroll`, collections made later included. Where the table gives no role (no entry, or `visitor`), the user reads what a visitor reads (published entries of public collections, nothing of a private one, no drafts, no revisions), and a write (create, update, publish, unpublish, trash, restore, revisions, request a review, preview URLs, batch) is `403` `This key has no role in "<collection>"` (the name as sent, also for a collection that does not exist) before anything about the collection is said. Inside a collection the role works as in the table above; a refusal there starts its hint with `Your role in "<collection>" is <role>.` when the table has more than one entry.
- **Invalid tables** are `422 validation_failed` on `roles`, each issue naming its key as `roles.<key>`: an empty table, a manager or admin beside other entries, `"*": "submitter"`, a submitter entry beside other roles, `visitor` without a `"*"` of reader or above (or as the `"*"` itself), a key that is not a collection name, an unknown role, more than 100 named entries. A name that matches no collection (not yet made, or deleted) is allowed and matches nothing; a collection's name cannot change, so the table holds names. An entry equal to `"*"` is kept as given. The owner's table is `{"*": "admin"}` and cannot change.
- **Restricted collections.** A collection with `restricted: true` gives `"*"` no role: the role in it is the table's entry for it, else none, and a user with none there reads what a visitor reads and cannot write. When a request is authenticated, a table with a `"*"` of reader, contributor or editor is expanded: every restricted collection it does not name reads as `visitor`, in the trash too (its trash item, its trashed entries and its log rows stay closed, and a restore brings it back closed). That expanded table is what the collections list, reads, `expand`, stats, balances, usage, private files, the trash list, the activity log, prune and refusals read, so none of them has a branch of its own. A table with `"*"` of manager or admin is not expanded, and neither is a submitter table or a table without `"*"`. **Managers and admins still reach a restricted collection**: their table is exactly `{"*": "manager"}` or `{"*": "admin"}`, and their work (the trash, people, the shape of the site) spans the site, so `restricted` keeps a collection away from a company-wide `"*"`, not from the people who run the site. A `visitor` entry that names a restricted collection is allowed and changes nothing. Contexts with no user (the cron job, preview tokens, the renderer) have their own role in every collection. A switch takes effect at the next request, and `restricted` defaults to `false`.
- **Hidden from those it does not reach.** A restricted collection that the caller's effective table gives no role in, and that neither the user's table nor the calling key's own table names, is hidden from the caller. `GET /api/collections` and `list_collections` leave it out. A read answers as for an unknown name (`Collection "hr-files" not found`, an entry by id, stats and balances too). "Your roles" lines (refusal hints, the MCP instructions, an invitation's `within yours (...)`) leave it out, and say `none` when nothing is left. A write naming it (create, update, delete, publish, unpublish, request a review, batch, preview, revisions and their restore, a restore from the trash, an upload or copy into its private files) answers exactly what an unknown name gets for that caller: `404 not_found` `Collection "hr-files" not found` for a `"*"` of contributor or editor, the staff refusal for a `"*"` reader, `403 This key has no role` for a table without `"*"`, and `400` `There is no collection "hr-files"` for a private upload. There is no restricted hint. A name that a table writes, even as `visitor`, is never hidden: `{"*": "editor", "hr-files": "visitor"}` gets the ordinary `403` naming it, and reads as `editor in every other collection; none in hr-files`. A restricted public collection is not hidden from reads (visitors read it); a write there by a `"*"` user is the usual `403` `This key has no role in "site"`. `users list`, `login` and `GET /api/me` show the stored table.
- **What it does not hide (accepted residuals).** (a) A collection definition the caller can read may name a hidden collection, as a reference field's target: admins write definitions. (b) The never-wider check of [delegated invites](#delegated-invites) and of a child key's table refuses a table that names a hidden collection (`Wider than yours in: hr-files ...`): the bound must hold, and the caller typed the name. (c) A reference value that holds the id of an entry in a hidden collection, written into a field that targets another collection, is refused with `referenced entry belongs to "hr-files"`: it needs an entry id the caller already holds (ids are random). (d) The rows about your own user keep the table as it was written (see the [activity log](#activity-log)). Once a restricted collection is deleted for good, its log rows leave the view of `"*"` as well (see the [activity log](#activity-log)).
- **The strongest role** of a table (admin, then manager, editor, contributor, reader; submitter for a submitter table) decides everything that names no collection: `/mcp` and its tool list, being invited, child keys, the media list, usage, and the activity log's view. For a key with a table of its own it is the strongest role of the effective table. `GET /api/me` answers it as `role`, beside `roles` (the stored table) and, for such a key, `keyRoles`.
- **Lists.** `GET /api/collections` (MCP `list_collections`) holds the collections where the user has a role. The trash list holds the entries of the collections where the user is a contributor or editor, the media it may open, and collections only when `"*"` is contributor or above (minus those the table lowers); an entry of another collection cannot be restored. A reference or `expand` into a collection where the user has no role shows what a visitor sees; stats follow the read rule, a balance counts every line (see [Ledgers](#ledgers)), and so do `usage`'s entry, revision and private-file counts.
- **Public media** (files that belong to no collection) is shared by every collection, so editor rights on it come only with `"*": editor` (or as a manager or admin). Any other table with a contributor or editor entry has a contributor's rights there: it uploads (with alt text), and moves to the trash, restores or deletes for good only its own uploads that no entry uses; no `force`, no prune, no alt-text edit, replace or version restore on public media, even on its own uploads. A table of readers only has no media rights. A file [private](#private-files) to a collection follows the role in that collection: an editor there has an editor's rights on it, whoever uploaded it, and a contributor keeps a contributor's rights. `media prune` (with `"*": editor`) moves only files private to the collections where the caller is an editor, so `{"*": "editor", "payroll": "reader"}` never trashes `payroll`'s files. Files private to collections the user cannot read are missing ids to it, and a refusal that names the entries using a file names only the entries the user can read; the rest it counts without naming them, as `an entry you cannot read` or `<N> entries you cannot read` (a collection's field defaults: `a field default you cannot read`, `<N> field defaults you cannot read`).
- **Who sets it:** whoever manages that user (below). CLI `users add <name> --roles <table>` and `users update <name> --roles <table>`; HTTP `roles` on `POST /api/users` and `PATCH /api/users/:user`; MCP `invite_user` and `update_user` (no tool gives `submitter`). `roles` always replaces the whole table, never merges. The CLI short form is a comma list of `<collection>=<role>` and at most one bare role, which stands for `"*"`: `--roles news=editor,column=editor`, `--roles reader,news=editor`, `--roles editor,payroll=visitor`, `--roles inquiries=submitter` (`'*=reader'` works too, quoted, because a shell expands `*`); `users list` shows tables the same way. Re-inviting never changes a table: `invite_user` with another table for an active user is `conflict`.
- **Restoring a removed user** with `users add` (which always needs `--roles`) writes the table given. `invite_user` without `roles` brings a removed user back with their stored table, checked as if it were given.
- **MCP:** the tools follow the strongest role, the instructions name the effective table (`Your roles: editor in news; reader in every other collection.`, with the names of hidden restricted collections left out), and calls are refused per collection. An admin's instructions also say what `restricted: true` does, so the AI creates a department's private collection closed and names it in the roles of its people; a contributor's say that it reads published entries and the drafts it created; a publisher's say that publishing in a private collection releases the entry inside the company; a delegate's say that its `"*"` and its none entries count too in the never-wider check.

**What a manager may do with people.** A manager acting on a user checks two tables: the user's current one and the one asked for. Both must be within a manager's reach: `{"*": "manager"}`, or reader, contributor, editor and visitor entries with at least one contributor or editor. So a manager:

- cannot change, remove, restore, invite or make keys for an admin, the owner, a table of readers only or a submitter (a table of readers only or a submitter is a service account or an auditor, such as a website's server, a reader of the books or a public form, that the site's administrator sets up and looks after: an admin's root key invites a reader, with `keys create <name> --invite`), and cannot give `admin`, a table of readers only or `submitter`; a person's reader entries beside their working entries are within reach;
- may make other managers, give and take `canInvite` ([Delegated invites](#delegated-invites)), manage the users a delegate invited, and act on themselves (rotate their own key, step down, or leave); an admin can always put things right;
- sees, with `keys list`, only the keys of users they may manage (their own included), and with `users list` everyone (the CLI shows `-` in the key column for the others).

These checks are in the server, so the CLI, the HTTP API and MCP agree. They also hold when an admin changes a role at the same moment: such a write changes nothing and answers `forbidden` (or `conflict`: try again).

**The owner.** Every site has one owner, the user with id `u_owner` (named `owner` at first; it can be renamed). It is always an admin, cannot be removed or demoted, and its last active key cannot be revoked, so nobody can lock themselves out. Only the owner can create or revoke the owner's keys. To rotate it, run `femtocms keys rotate` with an owner key, or `femtocms keys create u_owner --replace`. A user name cannot start with `u_` (commands take a user id wherever they take a name) or `-`.

**Keys.** A key looks like `fcms_` followed by 32 letters and digits; the server stores only its SHA-256 hash and the first 16 characters (`prefix`). One user may hold many keys, for example one per AI tool or server of the same person: give each a `label` (up to 64 characters, such as `claude-code` or `site-server`) to revoke the right one. Rights to one's own drafts and `createdBy` follow the user, not the key, so AI agents that must not edit each other's work (a shared board) get a user each: `users add agent-a --roles board=contributor`, then a key with `--limit`. `--replace` revokes the user's other keys when it creates the new one. To give a key a new secret and keep its id, label, expiry and limits, use `femtocms keys rotate` (see [Your own keys](#your-own-keys)).

A key can also be a **child** of another key, of one of two kinds: an **app key**, made when claude.ai or ChatGPT connects by OAuth (see [Connect claude.ai or ChatGPT](#connect-claudeai-or-chatgpt-oauth)), or an **own child key** that a person or an AI makes for a script or a server with `keys create --child` (see [Your own keys](#your-own-keys)). Revoking a key revokes its children. A child ends no later than its parent and counts its writes against its parent's limits (see [Key expiry and write limits](#key-expiry-and-write-limits)). A **ticket** (`fcmsi_` followed by 32 letters and digits) is not a key: it is a one-time invitation, see below.

**Remove and restore.** Removing a user revokes all of their keys and keeps their records, so their entries and revisions still show their name. `users add` with the name of a removed user brings that user back with the given roles and their drafts; the old keys stay revoked.

**Onboarding a teammate:** `femtocms users add <name> --roles contributor` (or `--roles editor`, `--roles manager`, `--roles news=editor`), then `femtocms keys create <name> --invite`. Over MCP, a manager, admin or [delegate](#delegated-invites) does both in one call (a manager, and any child key, only for users within a manager's reach; a delegate within their own roles): `invite_user` creates the user (or brings back a removed one), makes a one-time invitation and returns a note as `invitation` (see [MCP tools](#mcp-tools)). The second command prints a short, client-neutral note for the teammate, with the invitation (not a key: the teammate exchanges it once for their own key, within 7 days) and a link to this reference; `--website <url>` adds a line naming the public website. Example for a contributor:

```text
You are invited to the femtocms CMS "cafe", as hanako (contributor).
CMS:        https://cafe.example.workers.dev
Website:    https://cafe.example.com   (its pages show the CMS content)
Invitation: fcmsi_Q7mZk2Rt9XwLp4Vb8NcHy3Ds6Gf1Ja5E
It is not a key: exchange it once for your own key, by 2026-12-27 09:00 UTC, with what your environment supports:
  - an MCP connector (claude.ai, ChatGPT, Claude Code): add https://cafe.example.workers.dev/mcp and paste the invitation on its sign-in page
  - a terminal: npx femtocms login --url https://cafe.example.workers.dev --key fcmsi_Q7mZk2Rt9XwLp4Vb8NcHy3Ds6Gf1Ja5E
  - an app or a script: POST https://cafe.example.workers.dev/api/keys/redeem with {"invitation": "fcmsi_Q7mZk2Rt9XwLp4Vb8NcHy3Ds6Gf1Ja5E"}
Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.
How to use femtocms (MCP, HTTP API or CLI):
  https://unpkg.com/femtocms@<version>/docs/reference.md
Contributors write drafts and request a review; an editor, manager or admin publishes.
Keep this invitation private.
```

It warns when the connection is the local site, which a teammate cannot reach. A submitter cannot be invited: `400` `<name> is a submitter, and submitters cannot use MCP, so there is no handover message`, with the hint `A submitter gets a key, not an invitation: femtocms keys create <name> makes one for the form's server.` A user whose table holds only readers can be invited, by whoever manages them, which is an admin's root key: their note has no MCP connector line (a read key cannot use MCP), and its role line is `Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.` With `--json` the output is `{ info, invitation, ticket }`: `invitation` is the note, `ticket` the `fcmsi_...` text alone (the human output is the note only); there is no `key`.

**Invitations.** An invitation holds a one-time **ticket**, never a key.

- **Making one.** `keys create <user> --invite`, MCP `invite_user`, or `POST /api/users/<user>/keys` with `"invitation": true` (answer `201 { "invitation": "fcmsi_...", "info": KeyInfo }`: no `key`). The ticket is `fcmsi_` and 32 letters and digits. It is stored as a pending row of the user's keys, so `keys list` shows it with the state `invited` (`invite expired` after its time), and `KeyInfo.invitation` is `{ until, used }` (`null` for a key that no invitation made). It is valid for 7 days, or until the key's own expiry when that is sooner. Label, expiry and where rule are those of a key (`--label`, `--expires`, `--ip`, `--host`); `--replace` revokes the user's other keys now. The owner cannot be invited (`The owner cannot be invited`; the owner's keys come from `femtocms deploy`, or from `keys create` without `--invite`), nor a submitter. A table of readers only is invited by an admin: a manager and a delegate do not manage it.
- **Exchanging it, once, in one of three ways.** `npx femtocms login --url <site> --key <ticket>` exchanges it, saves the new key in the profile and prints only the key's first characters; an MCP connector (claude.ai, ChatGPT, Claude Code) takes the ticket on its sign-in page, which shows the new key once (see [Connect claude.ai or ChatGPT](#connect-claudeai-or-chatgpt-oauth)); an app or a script sends `POST /api/keys/redeem` with `{ "invitation": "fcmsi_..." }` and no `Authorization` header (no `Femtocms-Message` either) and gets `201 { key, info }`, with `Cache-Control: no-store`; it counts no write. The ticket becomes the key in place: the same id, label, expiry, limits and where rule. There is no MCP tool for it, since any AI can call the HTTP route.
- **A reader's ticket on a sign-in page.** The sign-in page of an MCP connector refuses a reader's ticket before it is used (it is not burned), with the hint `Exchange it in a terminal (npx femtocms login --url <site> --key <invitation>) or with POST /api/keys/redeem.` An invited reader reads their own `key.redeem` and `key.reuse` rows in the [activity log](#activity-log).
- **A ticket never authenticates.** Sent as a key it is `401 unauthorized` (`This is an invitation, not a key`) on `/api` and `/mcp`, with the hint to exchange it first; on `/media` a ticket is not looked up at all, so a private file answers as a missing file, and a public file is served as to a public caller.
- **Refusals of the exchange.** An unknown or revoked ticket, or one whose user was removed, is `401` (`Invalid invitation`); an ended one is `401 key_expired` (`This invitation has expired`); an exchange from a place the key's where rule does not allow is `403 key_where`, checked before the ticket is used, so a thief outside the fence cannot burn it.
- **Used once.** A second exchange is `409 conflict` (`This invitation has already been used`), and the hint names the key's id: if the teammate did not do it, someone else did, so revoke that key (`femtocms keys revoke <id>`) and invite again. Nothing is revoked automatically, since a person who ran `login` and then pasted the ticket on a sign-in page would otherwise lose their own key. A reuse is logged as `key.reuse`, at most one row an hour per key, which managers see in the [activity log](#activity-log); the exchange itself is `key.redeem`.
- **Not exported.** An unused invitation is not a key yet: `export` leaves it out and `import` never makes one. `users remove` revokes it with the user's keys.
- **Notes made before 0.33.0** hold real keys and keep working. Where one may still sit in a mailbox or chat, revoke that key (`femtocms keys list <user>`, then `femtocms keys revoke <id>`) and invite the person again.

**Review requests.** A contributor cannot publish, so when a draft is ready, and the human has approved its preview, it asks for a review. The entry stays a draft with `reviewRequested: true`; an editor, manager or admin looks at it (list the drafts waiting with `status=pending`, open the preview URL) and publishes it. Publishing clears the flag; edits keep it. To take a request back, tell the editor.

**Who did it.** `createdBy` and `updatedBy` name the user who created the entry and who last changed its content (the user's current name; null when unknown). They and `reviewRequested` are shown only to staff keys, so an author on the public site must be a field you add yourself, such as a `select` field `author`.

A key never expires, has no write limits and works from anywhere unless it is made with them (next sections). To take one away, see [Security notes](#security-notes).

#### Delegated invites

A user with `canInvite` (a **delegate**) brings in their own people: a department head onboards their team, or an agency's client invites its own writers into its part of the site. The principle is that of child keys: never wider than the one who makes it.

- **Who may be one:** a contributor or editor somewhere, given `canInvite` by a manager or admin (`users add <name> --roles <table> --can-invite`, `users update <name> --can-invite` or `--no-can-invite`; HTTP and MCP `canInvite`; a manager's or admin's child key may give and take it too). A manager, an admin (the owner included), a submitter and a table of readers only cannot hold it (`422 validation_failed` on `canInvite`), nor can a user a delegate invited (`403` `"<name>" was invited by <delegate>, so they cannot invite others`). A change that turns a delegate into one of those kinds must clear `canInvite` in the same request (`--no-can-invite`), or it is refused: it is never cleared silently.
- **What a delegate does:** adds users and invites them (`users add`, then `keys create <name> --invite`; MCP `invite_user` does both), changes their tables and names, removes and restores them, invites them again, lists them (`users list`, `GET /api/users` and `list_users` show only the delegate's invitees, removed ones too) and lists and revokes their keys (`GET /api/keys` with no user lists the delegate's own keys and their invitees'). A delegate makes invitations only, never plain keys (`403` `You can make only invitations`); expiry, limits, where and `replace` work as for any invitation. A new user needs `roles` from a delegate (there is no default). Acting on anyone else is `403` `You manage only the users you invited`, while a name that matches no user is `404` `User "<name>" not found`, so these answers tell whether a name exists (as the activity log does for any staff); only `GET /api/keys?user=` gives the same `403` for both.
- **Never wider.** For every key of both tables, and `"*"`, the invitee's role is at most the delegate's (visitor < reader < contributor < editor). A delegate gives only reader, contributor and editor, with at least one contributor or editor (`403` `You can give only reader, contributor and editor, with at least one contributor or editor`), and never `canInvite` (`403` `Only a manager or admin gives the invite permission`). A delegate with `{"news": "contributor", "column": "editor"}` may invite `{"news": "contributor"}` or `{"column": "editor", "news": "reader"}`, but not `{"news": "editor"}`:

  ```text
  403 A user you invite gets no more than you have
  Hint: Wider than yours in: news (editor; you are contributor). Give a lower role there, or ask a manager or admin.
  ```

  Comparing over both tables' keys and `"*"` also covers the collections that only `"*"` reaches: a delegate with `{"*": "editor", "payroll": "visitor"}` cannot give `{"*": "reader"}` (`Wider than yours in: payroll (reader; you are visitor).`), because that would read `payroll`. Both tables are expanded before they are compared, so a [restricted](#role-table-a-role-per-collection) collection counts as `visitor` unless a table names it: a delegate with `{"*": "editor"}` cannot give `{"hr-files": "reader"}` when `hr-files` is restricted (`Wider than yours in: hr-files (reader; you are visitor).`), and an invitee's `"*"` never reaches a restricted collection, so it compares as visitor against the delegate's visitor. Your `"*"` and your none entries count too: an invitee's `"*"` must keep your none entries (`payroll=visitor`), and restricted collections must be named in both tables. `widerInvitees` after a narrowing uses the same comparison.
- **One level.** An invitee can never hold `canInvite`. An admin may make an invitee **independent** with their own (root) key: `users update <name> --independent` (HTTP `PATCH /api/users/:user` with `{"invitedBy": null}`, MCP `update_user` with `invitedBy: null`), alone or together with `--can-invite`, `--roles` or `--name`. `null` is the only value (`422` `invitedBy can only be cleared (null)`); a manager or a delegate is refused (`Only an admin makes an invitee independent`), and so is an admin's child key (`A child key cannot make an invitee independent`). On a user without `invitedBy` it changes and logs nothing. Afterwards the user is like any user a manager or admin added, and leaves the former delegate's reach at once: their list, their keys list, their log view and their writes.
- **`invitedBy`** is the delegate's user id on a user a delegate created, and `null` on anyone else (`users list` shows the delegate's name under `invited by`). Only independence clears it.
- **When the delegate goes or is narrowed.** A delegate who is removed or loses `canInvite` leaves their invitees as they are, and managers and admins manage them (as they always may, within a manager's reach). A narrowed delegate's invitees are not narrowed with them: the answer (`widerInvitees`; `users update` prints `Now wider than <name>: ...`) and the `user.update` row name the invitees who now have more, so that a manager or admin decides. The delegate may still remove such an invitee and revoke their keys; a change to their table must bring it within the bound, and inviting them again is refused (`"<name>" now has more than you have, so you cannot invite them again`).
- **Keys.** A delegate's child key may invite within the delegate's reach, but manages no keys (`A child key cannot manage keys`): revoking an invitee's key needs the delegate's own key. Over MCP, a session on a sign-in page stops a leak with `remove_user`, or `invite_user` with `replace: true`.
- **Guarded writes.** Every write of a delegate checks that the delegate is still as their request found them: one narrowed, demoted or removed in between writes nothing.
- **The log.** A delegate is the `user` of the rows they cause. While they hold `canInvite` they also read the `user.*` and `key.*` rows of their invitees, a `key.reuse` (a stolen invitation) included, without `keyId` or `connection`, and, like everyone, the rows about their own keys (the `key.refuse` of their child key included, with `keyId` and `connection`; see [Activity log](#activity-log)).

#### Key expiry and write limits

A key carries two optional limits of its own here, and a third in the next section. None changes what the key's user may do; they end it, ration it or fence it. To change expiry or write limits, make a new key (`keys create <user> --replace` makes one and revokes the user's others; `keys rotate` keeps the old expiry and limits); only where can be changed on a key that exists.

**Expiry.** `keys create <user> --expires <value>`, or `expiresAt` over HTTP and MCP `invite_user`.

- The value is a date (`2026-12-31`, valid through the end of that day in UTC), a date-time with `Z` or an offset (`2026-12-31T18:00:00+09:00`), or, in the CLI only, a duration from now: `7d` or `12h` (whole days or hours). A time that is not in the future, a day that does not exist, or a date-time without a zone is `validation_failed` on `expiresAt`. A time after the year 9999 is refused too; otherwise there is no upper bound.
- After it the key is refused like a revoked one, but with its own code: `401 key_expired`, with the hint `Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin.` An expired key cannot be pasted into the OAuth page either.
- An app key (OAuth) gets its parent's expiry; an own child key copies it too, or has an earlier one (never later); and revoking or expiry of the parent ends its children.
- The owner's keys may expire, but the owner always keeps one active key with no expiry: making an expiring owner key when it has no other non-expiring one is `conflict`, and so is revoking the last non-expiring one.
- `keys list` has an `expires` column (a UTC time, marked `expired` once it has passed, `-` for never); with `--json` the key has `expiresAt` and `expired`.

**Write limits.** `keys create <user> --limit 5/minute --limit 100/day` (repeat `--limit`), or `limits: ["5/minute", "100/day"]` over HTTP and MCP `invite_user`.

- A limit is `<count>/<per>`: `count` a positive whole number, `per` one of `minute`, `hour`, `day`, `month`, `year`. A key has one to three limits, at most one per window. Anything else is `validation_failed` on `limits`.
- **Windows are fixed calendar windows in UTC**, not rolling ones: a `minute` or `hour` starts at the start of that UTC minute or hour, a `day` at 00:00 UTC (09:00 in Japan), a `month` on the 1st at 00:00 UTC, a `year` on 1 January at 00:00 UTC. A burst at the edge of a window can reach twice a limit across the two windows.
- **What counts as a write:** every request that changes something, over HTTP, the CLI and MCP alike: create, update, publish, unpublish, trash, restore, upload, delete, and changes to collections, people and keys. Reads never count, except that `POST /api/media/prune` and MCP `prune_media` without `apply` (the dry run) count as a write. A batch (`POST /api/<collection>/batch`, `entries batch`, `save_entries`) counts its items, so a batch of 25 needs 25 left in every window or the whole batch is refused (batches are all or nothing already). An upload counts once when it starts (a single upload, or creating an upload session); its parts, its completion and an abort do not. Creating a preview URL and `POST /api/render` do not count.
- **Over a limit** the write is refused with `429 rate_limited`. The message names the limit that is full (`100/day`), and `Retry-After` is the number of seconds until that window ends (a page on another origin cannot read that header: the CORS answer does not expose it, so the `hint` carries the time the window ends, in UTC). A write refused by a limit counts in none of the key's limits, so refused retries do not use up the other windows. A write the limits let through counts even if it then fails for another reason (`403`, `422`, `409`), so a public form key cannot be used to test values without using up its limits.
- **A request larger than a limit** (a batch of 25 against `20/hour`) can never fit, so it is refused at once with `429 rate_limited` and no `Retry-After`, and counts nothing: the message says how many writes it needs and how many the key allows (`This request needs 25 writes but this key allows at most 20 per hour`), and the hint the batch size to use instead (`Send at most 20 per batch.`).
- **Combine them:** `5/minute` with `100/day` stops a burst and caps a day; `3000/month` alone fits a partner service; `20/hour` fits an AI agent working through a backlog.
- **Child keys (app keys and own child keys) share their parent's counters**, so connecting more apps or making more child keys does not multiply a limit.
- **A submitter's key always has limits:** without `--limit` it gets `5/minute` and `100/day`. The owner's keys cannot have limits (`bad_request`).
- **Limits count the key's total, shared by every visitor of a page.** They cap how much a form can take in, but cannot keep a form open against someone who wants to use them up. Protecting a public form from bots (Cloudflare Turnstile, WAF rate limiting rules in front of the site) is the site builder's part, outside femtocms.
- `keys list` shows each limit with the count in its current window (`5/minute 2/5, 100/day 40/100`); with `--json` the key has `limits` and `usage`. Counters of finished windows are removed as new writes come in, and counters are never exported.

**A key with limits or an expiry cannot create keys.** `keys create`, `keys update`, `invite_user` and `import` (which makes keys from the file's hashes) are refused with `403 forbidden` (`This key cannot create or change keys`). Otherwise such a key, held by a manager or admin, could make a key with no limits and no end, and limits would narrow nothing. Rotating your own key and making your own child keys are open to such a key (see [Your own keys](#your-own-keys)): they cannot widen anything. App keys are not affected.

#### Where a key may be used from

A key may be limited to some **IP ranges** and some **host names**. It is a fence for a key that lives in one place: a website's server with a fixed address, an office, an admin hostname. It does not change what the key's user may do.

`keys create <user> --ip 203.0.113.0/24 --host admin.example.com` (repeat `--ip` and `--host`), or `where: { "ip": ["203.0.113.0/24"], "host": ["admin.example.com"] }` over HTTP and MCP `invite_user`. Each kind is optional, but a rule has at least one, and each takes 1 to 20 values.

- **IP ranges** are IPv4 or IPv6 addresses with an optional CIDR prefix (`203.0.113.7`, `203.0.113.0/24`, `2001:db8::/32`; no prefix means the one address). The address is the one Cloudflare puts in `CF-Connecting-IP`. A client's own `CF-Connecting-IP` header is overwritten by Cloudflare, and `CF-Connecting-IPv6` is never read. An IPv4-mapped IPv6 address counts as the IPv4 address.
- **Host names** are the host of the URL the request came to: `admin.example.com`, `my-site.example.workers.dev`, a single label such as `localhost`. A name is lower case (an international name is turned into punycode), with no scheme, port, path or `*`; there are no wildcards.
- **Every kind a rule has must match, and any one value within a kind is enough.** A rule with `ip` and `host` allows a request that comes from one of the ranges and to one of the hosts. A request with no usable `CF-Connecting-IP` is refused by a rule that has `ip`; a rule with only `host` does not look at the IP.
- **Mistaken input is refused, never dropped.** `validation_failed` names each value: an address that is not one, an address with a zone (`fe80::1%eth0`), a range with bits set after the prefix (`203.0.113.7/24`: the issue says `did you mean 203.0.113.0/24?`), `/0` (leave `ip` out instead), a duplicate, a host with a scheme, port, path, `*` or `@`, an IP address in `host`, an empty `{}`, an unknown kind, and more than 20 values. A range that holds `2a06:98c0:3600::103` is refused too: that is the address every Worker on Cloudflare calls from, so it would let all of them in.
- **A refusal is `403 key_where`** (`This API key cannot be used from here`). The hint shows only where the request came from (`Seen from IP 198.51.100.4 on host cms.example.com. This key may be used only from some IP ranges: use it from there, or ask a manager or admin.`) and which kinds the rule has, never the allowed values. It is checked after the key is found and not expired, and before anything else: the refused request records no use of the key (`lastUsedAt`), counts no write against the key's limits, and a `Femtocms-Message` is not looked at. Over `/mcp` it is the same `403`. A private file on `/media/...` answers `404`, as for any key that cannot open it. The OAuth page shows `This key cannot be used from here.`
- **Seeing refusals.** `keys list` has a `refused` column (`refusedAt` in `--json`: the last time the key was refused for its place, or `-`/`null`), and the [activity log](#activity-log) gets a `key.refuse` row with `detail` `{"ip", "host"}` for the first refusal and then at most one row an hour per key, so a bot that keeps trying cannot fill the log or make the site write on every request. Managers and admins read these rows as they read other key rows.
- **Child keys follow their parent.** An app key (an app connected through [Connect claude.ai or ChatGPT](#connect-claudeai-or-chatgpt-oauth)) has no rule of its own and always uses its parent's rule, read at every request: changing the parent's rule changes what its children may do from their next request, and a refused child is freed the same way. `keys list` shows `(parent)` in its `where` column. An own child key may carry a narrower rule of its own, set when it is made and held to both its own and its parent's (`keys list` shows its rule and `+parent`); `KeyInfo.where` is each key's own stored rule, so an app key shows `null`.
- **Never wider than the key that makes it.** A key with a rule may create and change keys (`keys create`, `keys update`, `invite_user`, `import`), unlike a key with an expiry or write limits. A new key without `where` gets a copy of the creator's rule (a child key made without `where` has none of its own and follows its parent's); one with `where` must lie inside it (every kind the creator has, each value inside one of the creator's values: the same host, a range of the same family that is the same or smaller). A wider rule, or `where: null` (anywhere), is refused with `403 forbidden` (`A key limited to some places can only make keys limited to the same places or fewer`), never narrowed silently. A key without a rule can give any rule.
- **No self-lockout.** A change that would stop the request you are making now (a rule without your own IP or host, on your own key, or `keys create --replace` for your own user) is `409 conflict` (`This would shut out the request you are making now`); the hint says which IP and host it saw.
- **Owner keys may have a rule.** If the owner's only key is fenced and you are somewhere it does not allow, `femtocms deploy --new-owner-key` registers another owner key with no rule through your Cloudflare account (the old one stays until you revoke it).
- **Change it.** `keys update <id> --ip ... --host ...` replaces the rule (never merges it), `keys update <id> --anywhere` removes it; HTTP `PATCH /api/keys/<id>` with `{ "where": {...} }` or `{ "where": null }`, which takes only `where` (a label, expiry or limits change with a new key: `keys create --replace`, then revoke). An app key (its parent's rule applies), an own child key (`A child key's own rule is set when it is made`: make a new child key with the rule you want, and revoke the old one) and a revoked key are refused. The change is a `key.update` row in the log.
- **Export and import** carry a key's rule. A file from before 0.32.0 has none (the keys import as anywhere). An import made with a key that has a rule is refused when an active key of the file is not inside it.
- **The local site.** A rule applies on `femtocms dev` like anywhere (the local address is `127.0.0.1`), but the local server believes the `CF-Connecting-IP` a client sends, so on the local site a client can pretend to be any address. The local owner key never has a rule. A rule is real only on the deployed site.

**A fixed-IP server or office.** A website's server calls the site from one address:

```sh
npx femtocms keys create site-server --ip 203.0.113.0/24
```

The key then works only from there. A leaked key is useless from anywhere else.

**A gate in front of the site.** When a gate such as Cloudflare Access guards an admin hostname, give the key a host rule for that hostname (`femtocms keys create <user> --host admin.example.com`; such a key is refused on `*.workers.dev` and every other hostname) and save the gate's headers in the profile, so the CLI sends them on every request: `femtocms login --url https://admin.example.com --key <key> --header "<Name>: <value>"` (repeat `--header`, or use `FEMTOCMS_HEADERS`, see [CLI](#cli)). An MCP client that can add headers takes the same ones (`claude mcp add --header`). Setting up the gate, and checking that the key in `Authorization: Bearer` still reaches the Worker through it, is yours: femtocms does not read or verify a gate's tokens. Apps that cannot add headers, such as claude.ai and ChatGPT connectors, cannot pass a gate that needs them; give them keys without a host rule, limited by [expiry and write limits](#key-expiry-and-write-limits) and by the user's role table.

To fence by the calling Worker's zone, write a WAF custom rule on `cf.worker.upstream_zone` in front of a custom domain; femtocms does not read `CF-Worker`.

#### Two worked examples

**A contact form.** The page posts to the site's own server, which posts into an `inquiries` collection that no visitor can read.

```sh
npx femtocms collections create --file inquiries.json     # a collection with "public": false and fields name, email, message
npx femtocms users add contact-form --roles inquiries=submitter
npx femtocms keys create contact-form --label "contact form on /contact" --limit 5/minute --limit 100/day
```

The last command prints the key once (`fcms_...`). Keep it on the site's server as `FEMTOCMS_FORM_KEY` (a Worker secret, or an environment variable for PHP or Node), with the site's URL as `FEMTOCMS_URL`. On the server, for the form's `POST /contact`:

```js
const res = await fetch(`${env.FEMTOCMS_URL}/api/inquiries`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${env.FEMTOCMS_FORM_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ data: { name, email, message } }),
});
// 201 { "id": "e_..." } | 422 validation_failed | 429 rate_limited (Retry-After says when to try again)
```

Send only the form's own fields. A submitter may set any field of its collections, so a field meant for staff (a `handled` flag) must never come from what the visitor posted. To mark an inquiry handled, publish it: in a private collection that shows it nowhere, and a submitter cannot publish.

A page with no server may hold the key and send the same request from its JavaScript. It then reads the time to try again from `error.hint`, because a page on another origin cannot read `Retry-After`. Each inquiry is a draft in `inquiries`. Staff (an editor's or contributor's AI, for example) read them with `entries list inquiries --status draft` and answer them. An editor publishes the ones answered, which keeps the record (a contributor cannot publish), or trashes them. If the key is abused, `keys revoke <id>` it and make a new one. The limits are the key's total for every visitor, so they cap what the form takes in but cannot keep it open against bots: put Cloudflare Turnstile or WAF rate limiting rules in front of the form for that (the site's part, outside femtocms). For bookings with limited seats, see [Ledgers](#ledgers) and `femtocms guide form --reservations`.

**A does news, B does columns.** A site has `news` and `columns`; each writer should reach only their own.

```sh
npx femtocms users add akiko --roles news=editor
npx femtocms users add bunta --roles columns=editor
npx femtocms keys create akiko --invite
```

Akiko publishes in `news` and cannot touch `columns` (a write there is `forbidden`; a read gives what a visitor gets). To move her to both: `users update akiko --roles news=editor,columns=editor`; to let her edit `news` and read everything else: `users update akiko --roles reader,news=editor`; to let her work on the whole site: `users update akiko --roles editor`. Give a helper an end date with `keys create <user> --expires 30d`.

#### A department's closed collection and an inbox

A company-wide `"*": "reader"` would read every collection, those made later too. `restricted: true` closes a collection to `"*"`: only the people whose table names it (and managers and admins) reach it, and nobody else is told it exists.

```sh
npx femtocms collections create --file hr-inbox.json    # "public": false, "restricted": true
npx femtocms users add hr-head --roles reader,hr-inbox=editor
npx femtocms users add sato --roles reader,hr-inbox=contributor
npx femtocms users add audit --roles reader               # reads the company, never hr-inbox
```

`sato` sends to HR: in `hr-inbox` a contributor reads only the drafts it created, so each sender sees what it sent and nothing of the others', while `hr-head` (the editor) reads and publishes everything. `audit` does not list `hr-inbox`, read it or open its files, and a write that names it answers as for a collection that does not exist. To see who reaches a closed collection, run `users list`: the users whose table names it, plus managers and admins. Switching `restricted` on for an existing collection answers with the users who lose access through `"*"`.

#### From build to handover

femtocms is often built by one company and used by another: a web production company makes the site, and its client runs it. The roles fit that:

1. The production company deploys the site. Whoever deploys is the owner (`u_owner`), an admin.
2. It designs the collections and pages and enters the first content.
3. At delivery it adds the client's top person as a manager and sends the invite: `femtocms users add <name> --roles manager`, then `femtocms keys create <name> --invite` (optionally with `--website <url>` to name the public website), and mails the invitation to that person (it works once, within 7 days).
4. From then on the manager looks after the client's own people from their AI client (claude.ai, ChatGPT, Claude Desktop, or a terminal): "invite Tanaka-san as an editor and email her the invite", "remove Suzuki-san, he has left". The AI calls `invite_user` and sends the invitation with its own tools (femtocms sends no email); the person exchanges it once for their own key. When the manager leaves, they invite their successor as a manager and step down or remove themselves. The client's editors take down and restore media themselves; the manager empties the trash when they choose.
5. A department head can run their own part without rights over everyone: the manager (or the production company) gives them their collections and the invite permission, `femtocms users add sales-head --roles reader,sales=editor,payroll=visitor --can-invite`. From their AI client they then invite their own team into `sales`, at or below their own role there ("invite Sato-san as a contributor in sales"), and manage only those people; the manager still manages everyone (see [Delegated invites](#delegated-invites)). A department's private collections are created with `restricted: true`, so no other `"*"` reaches them ([A department's closed collection and an inbox](#a-departments-closed-collection-and-an-inbox)).
6. The production company keeps admin for the shape of the site (collections, the rebuild webhook, export and import) and keeps the Cloudflare account (`upgrade`, `destroy`). No manager, and no child key, can change or lock out an admin, so the production company always keeps its way in.

So a new hire, a departure or a new person in charge on the client's side needs no request to the production company.

## CLI

`npx femtocms <command>`. Add `--json` to any command for machine-readable output, `--profile <name>` to pick a saved site, and `--local` to use the local site started by `dev` in this folder. Every write command takes `-m "<why>"` (see [Message](#activity-log) in the activity log).

| Command | What it does |
|---|---|
| `dev [--port <n>] [--site <dir\|none>] [--plan <free\|paid>]` | Runs the site on this machine at `http://127.0.0.1:8787` (or `--port`), with no Cloudflare account; data lives in `.femtocms/` (git-ignored), and the first run creates the owner key. `--site`: see [Serving your site](#serving-your-site); `--plan` (default paid): see [Workers plan](#workers-plan). Stop it with Ctrl-C, or `kill <pid>` with the PID it prints when ready (never by name: that can stop another project's dev). `--json` prints the same details, `pid` included. |
| `dev --reset` | Starts the local site over with an empty database and no media; the port, production link and key stay, and the next `deploy` copies the content again. It refuses while the local server runs. |
| `deploy [--name <name>] [--account <id>] [--site <dir\|none>] [--plan <free\|paid>] [--new-owner-key]` | Creates production on Cloudflare (with `cf`) and saves the connection; an AI may run it (see [Who does what](#cloudflare-login-and-the-tools-femtocms-uses)). The first time, and only while production is empty, it copies the local content, users and keys to production, except the local owner key. It never edits your pages: replace `http://127.0.0.1:<port>` in them with the production URL (`femtocms check` warns while a page still points at the local server). Afterwards, commands from this folder talk to production. `--name` (default: the production this folder is linked to, else `femtocms`) names the Worker, D1 database, R2 bucket and profile, so one account can hold several sites. `--account <id>` (or `CLOUDFLARE_ACCOUNT_ID`) picks the account when the login reaches several; otherwise it lists them and stops: pass `--account <id>`. `--site <dir>`: see [Serving your site](#serving-your-site). `--plan`: see [Workers plan](#workers-plan). Replacing the Worker of an existing production prints the same [action-needed notes](#upgrade) as `upgrade`. Deploying again keeps the saved profile's headers and its URL when that is a custom one (not on `workers.dev`, and `GET /api` there answers as this Worker; otherwise the `workers.dev` URL replaces it), and checks the saved key there with those headers; if the site refuses the key's place (`key_where`), `deploy` stops and says so instead of registering another owner key. `--new-owner-key` registers one anyway, with no rule, without checking the saved key (the old keys stay until you revoke them with `keys revoke`). See [Where a key may be used from](#where-a-key-may-be-used-from). |
| `upgrade [--site <dir\|none>] [--plan <free\|paid>]` | Applies new database migrations and deploys the Worker of the installed package, then prints what else to change. See [Upgrade](#upgrade). |
| `destroy --confirm <worker-name>` | Deletes the Worker, D1 database and R2 bucket (see [Uninstall](#uninstall)). `--confirm <worker-name>` is required: nothing is deleted without it or when it does not match. |
| `login --url <url> --key <key> [--name <profile>] [--header "Name: value"]...` | Saves an existing site on this machine. The URL is `https://` (`http://` only for a local site on `127.0.0.1` or `localhost`, since the key would travel in cleartext). The key is checked with `GET /api/me` first, and any role can log in; it prints the user's name and role table (`Logged in as hanako (editor in news)`). `--key` may also be an invitation (`fcmsi_...`): `login` first proves the config file can be written, then exchanges the invitation once (`POST /api/keys/redeem`), saves the new key in the profile at once and checks it with `GET /api/me`; it prints `Exchanged the invitation for your own key, saved in profile <name> (it is not shown).` and the first characters of the key (`redeemed: true` in `--json`), never the key. If the check fails, the key is already saved and the error says so. See [Invitations](#users-and-roles). `--header` (repeat for more, up to 20) is saved with the profile and sent on every request to that site, such as a Cloudflare Access service token (`--header "CF-Access-Client-Id: <id>" --header "CF-Access-Client-Secret: <secret>"`); `login` prints only the header names (`Headers: CF-Access-Client-Id, CF-Access-Client-Secret`, and `headers` in `--json`), never a value. `Authorization` and the headers femtocms sets itself (`Femtocms-Message`, `Host`, `Content-Type`, `Content-Length`, `Transfer-Encoding`, `Connection`) are refused. Logging in again under the name of a deployed profile keeps its Cloudflare details only when `GET /api` on the new URL names the same Worker. |
| `logout [--name <profile>]` | Removes a saved profile. |
| `users list` | Every user you may list with their roles (the short form below), invites (`yes` for a [delegate](#delegated-invites), else `-`), invited by (the delegate's name, else `-`), state, number of active keys (`-` for users you cannot manage) and when they were created. |
| `users add <name> --roles <table> [--can-invite]` | Adds a user, or brings back a removed one with that name and the table given. `--roles` is required: a comma list of `<collection>=<role>` and at most one bare role for every other collection (`--roles editor`, `--roles news=editor,column=editor`, `--roles reader,news=editor`, `--roles editor,payroll=visitor`, `--roles inquiries=submitter`; see [Role table](#role-table-a-role-per-collection)). `--can-invite` makes the user a delegate. It creates no key. Every `users` command takes a manager or admin key, or a delegate's for the users they invited, and so does `keys create <user>` (a delegate: `--invite` only); `keys update` takes a manager or admin key; `keys list`, `keys revoke` and `keys rotate` on your own keys are open to every role but a submitter, and `keys create --child` to every role but a reader or submitter (see [Your own keys](#your-own-keys)). |
| `users update <name> [--roles <table>] [--can-invite \| --no-can-invite] [--independent] [--name <new>]` | Changes only what is given: the role table (replaced whole; all their keys follow), the invite permission, independence (an admin's own key clears `invitedBy`, see [Delegated invites](#delegated-invites)), the name (history follows). Nothing given is an error before any request. The owner's table cannot change. Changing to or from a submitter table: see [Submitter](#submitter-the-key-of-a-public-form). When the change leaves invitees wider than their delegate it prints `Now wider than <name>: <list>. A manager or admin decides whether to narrow them.` `--role` and `--collections` (and the removed `users set-role`, `users set-collections` and `users rename`) are refused with a hint naming `--roles` and `users update`. |
| `users remove <name>` | Removes the user and revokes all their keys, without asking; their records stay, and `users add <name>` brings the user back. The owner cannot be removed. |
| `keys create [<user>] [--child [--roles <table>]] [--label <text>] [--expires <date\|7d\|12h>] [--limit <n/per>]... [--ip <range>]... [--host <name>]... [--invite [--website <url>]] [--replace]` | Creates a key for an existing user (it never creates one: `users add` first) and prints it once. `--expires`: a date (`2026-12-31`, through the end of that UTC day), a date-time with `Z` or an offset, or a duration from now. `--limit`: at most `n` writes per `minute`, `hour`, `day`, `month` or `year` (UTC), such as `5/minute`; repeat it for up to three (a submitter's key gets `5/minute` and `100/day` when none is given). See [Key expiry and write limits](#key-expiry-and-write-limits). `--ip` and `--host` (repeat each for up to 20) allow the key only from that IP address or range and on that host name, such as `203.0.113.0/24` and `admin.example.com`; without them the key gets a copy of the rule of the key that makes it, if that has one. See [Where a key may be used from](#where-a-key-may-be-used-from). If the site's Worker is older than 0.32.0, it makes the key without the rule: the CLI then revokes that key at once and stops (run `femtocms upgrade`, then create the key again). `--invite` makes a one-time invitation and prints the [handover message](#users-and-roles) that holds it instead of a key (not for the owner or a submitter; a table of readers only is invited by an admin, and its note has no MCP line; the person exchanges it once, within 7 days). The ticket (`fcmsi_...`) is printed only inside that note; `--json` answers `{ info, invitation, ticket }`, with the ticket alone as `ticket`. `--child` (no `<user>`; needs `--label <app>`; not with `--invite`, `--replace`, `--limit` or `--website`) makes a child key of your own key for one app: it shares your key's write limits, ends no later than your key (`--expires` may make it earlier) and is revoked with it; it is printed once. `--roles <table>` (only with `--child`) gives the child fewer rights than yours, such as `--roles reader` or `--roles 'reader,payroll=visitor'`, never wider than yours. See [Your own keys](#your-own-keys). `--replace` revokes the user's other keys. |
| `keys list [user]` / `keys revoke <id>` | List keys (with `expires`, each limit with its count in the current window, `roles` (a child key's own table in the short form, `-` for none), `where` (the key's own rule: `-` for anywhere, `(parent)` for an app key or a child with no rule of its own, else the first IP range and host with `+N` for more, and ` +parent` on a child that also follows its parent's), `refused`, the last time the key was refused for its place, and `state`: `revoked`, `invited` for an unused invitation, `invite expired`, `expired` for a key whose expiry has passed, else `active`) or revoke one and its children. Anyone but a submitter lists and revokes their own keys; a manager or admin lists every key in reach, or those of one user, and revokes any of them. |
| `keys rotate [--revoke-children]` | Gives your key a new secret and saves it in the profile; the old one stops at once. Children are kept unless `--revoke-children` (use it when the key may have leaked). It prints `Rotated <id>: new key <prefix>... saved in profile <name>; <n> child keys kept` (or `revoked`), never the key; `--json` gives `{ profile, id, keyPrefix, children }`. It refuses a key from `FEMTOCMS_KEY` and the local site. See [Your own keys](#your-own-keys). |
| `keys update <id> [--ip <range>]... [--host <name>]... [--anywhere]` | Changes where a key may be used from: the rule given replaces the old one, `--anywhere` removes it (an app key follows its parent, and an own child key's rule is set when it is made). Give `--ip` and/or `--host`, or `--anywhere`, not both. It changes nothing else about the key. |
| `activity [--since <time>] [--until <time>] [--user <name>] [--action <action>] [--collection <name>] [--target <id>]` | What happened on the site and who did it and why, newest first (what your role may read; a reader reads only the rows about their own keys and user; columns `at, user, via, action, target, message`): `--since 7d` or an ISO time; `--limit`, `--offset`, and `More: --offset <n>` as for `entries list`. See [Activity log](#activity-log). |
| `collections list \| get <name> \| create \| update <name> \| delete <name>` | Manage schemas. `list` has a `restricted` column (`yes` or `-`). `create --file <f>` creates one from a definition (JSON; `femtocms guide news` prints one for news); `update <name> --file <f>` replaces the field list, with `--allow-remove <field>` to remove a field that holds values: its values are deleted, and each entry keeps them in a revision (see [Fields](#fields)). |
| `check <file...> [--url <url>]` | Reads landing-page HTML files the way `embed.js` would and asks the site's public API, without a browser, whether the embeds will show anything; it follows `data-href` to the article page and warns about common mistakes. The exit code is 1 when a problem is found. A page that loads `/embed.js` (a site served with `--site`) needs `--url <site URL>`. |
| `guide [topic]` | Prints short, copy-pasteable steps for a task and writes nothing. `femtocms guide news` adds news to a landing page, from `dev` to `deploy`, with the URL of the local site in this folder; `femtocms guide form` sets up a contact form whose page posts to the site's own server, which holds a submitter key (a page with no server may hold the key itself); `femtocms guide form --attachments` sets up a form with a file (a CV): an `applications` collection (`public: false`) whose `cv` field takes private files, and the server's two steps (upload with `for=`, then create); `femtocms guide form --reservations` sets up bookings with limited seats: an `events` collection, a `reservations` [ledger](#ledgers), and a submitter key and a reader key, both kept on the server. Without a topic it lists the topics. |
| `entries list <collection>` | Options `--limit`, `--offset`, `--sort`, `--filter k=v`, `--fields`, `--expand`, `--status draft\|published\|pending\|all`, as the [list parameters](#http-api) (a status other than `published` needs a role that reads drafts in that collection: a contributor lists its own drafts, a caller who reads none gets `403`). It prints `Total:`, and `More: --offset <n>` when another page follows (`--json` has `nextOffset`). |
| `entries balance <collection> [value] [--limit <n>] [--offset <n>]` | The balance of a [ledger](#ledgers): a table with one row per group (the group value as stored, so a reference shows its id) and its sum, or the one group `value` of the balance's `by` field (0 when it has no lines). It prints `More: --offset <n>` when another page follows, and `(no lines)` when there are none; `--json` gives the HTTP answer. A value on a ledger without `by` is an error. |
| `entries stats <collection> <field>[,<field>…] [--filter <k=v>]... [--status <s>]` | [Stats](#stats) of number fields over the entries a list with the same filters and status would match: a table `field count sum avg min max` (`-` where a number is null), then `entries: <n>`; `--json` gives the HTTP answer. |
| `entries batch <collection> --file <items.json>` | Creates or updates the entries in a JSON array of items (`-` reads stdin), in batches of the site's size. See [Saving many entries at once](#saving-many-entries-at-once). |
| `entries get <collection> [id]` | One entry by id or slug (omit the id for a `single` collection). |
| `entries create <collection>` / `entries update <collection> <id>` | Body from `--data <json>`, `--file post.md` (YAML front matter becomes fields, the body goes to `--body-field`) or `--set k=v`. Also `--slug`, `--published-at <iso>`, `--unpublish-at <iso>` (`none` clears it), `--publish`. |
| `entries delete \| publish [--at <iso>] [--until <iso>] \| unpublish <collection> <id>` | Trash, publish (`--at` schedules it, `--until` takes it down at that time; see [Entries](#entries-drafts-and-publishing)), or turn back into a draft. |
| `entries request-review <collection> <id>` | Ask for a review of a draft. |
| `entries revisions <collection> <id> [revisionId]` / `entries restore-revision <collection> <id> <revisionId>` | List an entry's earlier versions (newest first; columns `replacedAt, replacedBy, message, authoredBy, status, title, id`), show one with its data, or bring one back. See [Revisions](#revisions). |
| `media upload <file> [--alt <text>] [--filename <name>] [--resume <uploadId>] [--new] [--private <collection>]` / `media upload --url <url> [--alt <text>] [--filename <name>] [--private <collection>]` | Upload a local file of any size, or let the server download a URL (see [Uploading](#uploading)). The media type comes from the extension of the stored file name, so keep the extension with `--filename`. `--new`: see "Same bytes, same file" in [Media and files](#media-and-files). `--private <collection>` stores a [private file](#private-files) of that collection; the output is `Uploaded: m_... (version 1, private to <collection>)` and `A link that ends: femtocms media url m_...`, never the signed link (`--json` prints the API answer unchanged). `--resume` with `--private` is an error (the collection is set when the upload starts). |
| `media replace <id> <file> [--filename <name>] [--resume <uploadId>]` / `media replace <id> --url <url>` | Put a new file under the same media id as a new version; the alt text stays. |
| `media versions <id>` / `media restore <id> --version <n>` | List the kept versions, or make an earlier one current again. |
| `media update <id> [--alt <text>] [--public]` | Change the alt text, or make a private file public for good (an editor's rights on the file: see [Private files](#private-files)). One of the two is needed: with neither it is an error. |
| `media copy <id> --private <collection> \| --public` | Copy a file into a new item inside Cloudflare (nothing is downloaded): private to a collection, or public. Exactly one of the two. The source stays as it is. See **Copying** in [Private files](#private-files). |
| `media url <id> [--expires <12h\|7d\|seconds>]` | A link to a private file that works without a key (default 1 hour, at most 7 days). See [Private files](#private-files). |
| `media list` | Lists media the key may open, with a `private` column (the collection of a private file, `-` for a public one). |
| `media delete <id...> [--force] [--permanent]` | Moves media to the trash; refuses media that entries use, unless `--force`. `--permanent` deletes your own unused upload for good. See [Media and files](#media-and-files). |
| `media prune [--apply]` | Lists media that nothing uses; `--apply` moves it to the trash. See **Unused media** in [Trash](#trash). |
| `usage` | Shows how big the database and the media are next to the [Cloudflare limits](#workers-plan), and how many media files are in use, unused, recent, trashed or uploaded by forms and unused (`form uploads`). |
| `preview <collection> <id> [--ttl <seconds>]` | Prints a time-limited preview URL for a draft (default 24 hours, up to 30 days), its token, and the entry's page on the website with the token (from the collection's `href`). |
| `trash list \| restore <id> \| empty` | Trash management. `empty` deletes everything in the trash for good (manager or admin), with no confirmation. |
| `webhook [url] [--clear]` | Shows, sets or removes the [rebuild webhook](#rebuild-webhook) of the production site. |
| `php --out <dir> [--base <path>]` | Makes a site folder servable from a PHP host (Apache). See [PHP hosting](#php-hosting). |
| `export [--out <dir>]` / `import <dir>` | Backup and rebuild (import works only into an empty site); keep the export private. See [Export and import](#export-and-import). |

### Workers plan

A site's list and batch maximums follow the Workers plan of its Cloudflare account. These are the numbers the rest of this reference means by "the site's maximum" and "the Cloudflare limits":

| | Workers Free | Workers Paid |
|---|---|---|
| Entries per list page (`caps.list`) | 100 | 1,000 |
| Items per batch (`caps.batch`; a batch costs CPU per item) | 25 | 1,000 |
| CPU time per request | 10 ms | 30 s by default |
| D1 queries per request | 50 | 1,000 |
| D1 rows read / written per day | 5 million / 100,000 | billed |
| D1 database size | 500 MB | 10 GB |
| Entries whose stored values are checked after a field's rules change (see [Changing the schema](#fields)) | 1,000, up to 500,000 characters of values | 20,000, up to 10,000,000 characters of values |

R2 has 10 GB of free storage on both. The daily D1 limits reset at 00:00 UTC. What a field change costs in row writes is with the field: [`index`](#fields), [`unique`](#fields), a rename and a removal ([Changing the schema](#fields)).

- **Detected by `deploy` and `upgrade`.** Before deploying the Worker they ask Cloudflare (`cf accounts subscriptions get`) for the account's subscriptions; the account is on Workers Paid only when one is the account's `workers_paid` plan (every page of the list is read). They print one line before deploying, for example `Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000`.
- **`--plan free|paid`** on `deploy` and `upgrade` sets it instead of detecting.
- **The plan used** is, in this order: `--plan`; else the detected plan; else (detection failed: a cf error, a login without permission, an answer that cannot be read to the end) the plan the last `deploy` or `upgrade` stored on this machine (in the profile, detected or given with `--plan`); else Free. The line says which, with the reason a detection failed and how to change it with `--plan`. A plan given with `--plan` or detected is stored for next time; a fallback stores nothing.
- **Every `deploy` and `upgrade` detects again,** so a site whose account went down to Free gets the Free maximums at the next run whose detection works. When detection keeps failing, it keeps the stored plan: run the command with `--plan free` after a downgrade. Between runs a site keeps the maximums it was deployed with.
- **Only the CLI sets it.** The plan is a setting of the Worker (`PLAN`); a missing or unknown value means Free. The HTTP API and MCP can read it (`GET /api/me` answers `plan` and `caps`) but cannot change it.
- **Local `dev`** uses the Workers Paid caps (`dev --plan free` uses the Free ones). A script that works locally with 1,000 still works on a Free site: lists are lowered (follow `nextOffset`), and `entries batch` sends batches of the site's size; a direct `POST /api/<collection>/batch` above the site's batch maximum is refused.

Connection details are saved in `~/.config/femtocms/config.json` (mode 0600), one profile per site. A command picks its site in this order: the environment variables `FEMTOCMS_URL` and `FEMTOCMS_KEY` (handy in CI), then `--profile`, then `--local` (the local site started by `dev`), then a `.femtocms/` folder in the current directory (or a parent) (the local site, or production once you have run `deploy`), then the current profile.

**Profile headers.** A profile may hold headers that the CLI sends on every request to that site, and on a file download from the same site (never to another address): `login --header "Name: value"` or, together with `FEMTOCMS_URL` and `FEMTOCMS_KEY`, the environment variable `FEMTOCMS_HEADERS`, a JSON object of header names to string values, such as `{"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}` (set without both of the others, it is an error). They sit in `config.json` beside the key. A header value is never printed or put in an error message; only the names are. With headers, the CLI does not follow a redirect (a redirect to an Access login page is not the site): a `3xx` is an error with a hint to check the URL and the headers. `upgrade` and `deploy` send them to the profile's own URL; the wait for a new Worker polls its `workers.dev` address without them. They are for a Cloudflare Access service token in front of the site: see [Where a key may be used from](#where-a-key-may-be-used-from).

## HTTP API

Base: `https://<your-site>/api`, JSON in and out. `GET /api/collections/<name>` returns the shape of one collection.

- Authenticate with `Authorization: Bearer <key>`. The role table of the key's user decides what it can do: [Users and roles](#users-and-roles). A key whose expiry has passed is `401 key_expired`, a key over its write limits gets `429 rate_limited` on a write ([Key expiry and write limits](#key-expiry-and-write-limits)), and a key used from a place its rule does not allow is `403 key_where` ([Where a key may be used from](#where-a-key-may-be-used-from)). Keys travel only in `Authorization: Bearer`; there is no other header for them. `GET /api/me` returns `{ user: { id, name, roles, canInvite, role, keyRoles? }, plan, caps: { list, batch } }` for any valid key (401 otherwise), `roles` being the user's stored table, `keyRoles` the calling key's own table (only a child key made with `--roles` has one) and `role` the strongest role of the key's effective table: `plan` is `"free"` or `"paid"` (see [Workers plan](#workers-plan)), `caps.list` the most entries a list page holds and `caps.batch` the most items a batch takes. A submitter's key gets this answer too: its user's id, name and roles, and the site's plan and caps (site metadata, no content), so do not put anything secret in a user's name.
- **Send a `User-Agent`.** Cloudflare may answer a request that carries a default HTTP client signature (Python's `urllib` included) with `403 error code: 1010` before femtocms sees it. That answer is plain text, not femtocms's JSON. A script or a server that calls the HTTP API sets its own `User-Agent` header (`my-app/1.0`).
- A write may carry `Femtocms-Message: <why>` (percent-encoded UTF-8, up to 500 characters), the reason shown in the activity log and the revisions; see **Message** in the [Activity log](#activity-log).
- Published entries of public collections need no key.
- Collections: `GET/POST /api/collections`, `GET/PATCH/DELETE /api/collections/:name`. A collection shows `restricted` to the callers who list it; a [restricted](#role-table-a-role-per-collection) one a caller does not reach is not listed and answers `Collection "<name>" not found`.
- Entries: `GET/POST /api/:collection`, `GET/PATCH/DELETE /api/:collection/:idOrSlug`, `POST /api/:collection/:id/publish`, `POST /api/:collection/:id/unpublish`, `POST /api/:collection/:id/preview` (`{ ttlSeconds? }`, the body optional; answers `{ url, token, expiresAt, pageUrl }`; `pageUrl` is the entry's page from the collection's `href` with `?preview=`, or `null`), `POST /api/:collection/:id/review` (request a review of a draft), `POST /api/:collection/batch` (see [Saving many entries at once](#saving-many-entries-at-once)). `GET /api/:collection/:idOrSlug` takes `fields`, `expand`, `html` and `preview`; with `html=1` a Markdown field comes only as HTML in `html.<field>`. A `single` collection uses `GET/PUT /api/:collection`. Write answers carry the Markdown source, never `html`.
- Write bodies take only their own properties: `POST /api/:collection` takes `data`, `slug`, `status`, `publishedAt` and `unpublishAt`; `PATCH` the same without `status`; `PUT` (a `single` collection) `data` and `status`; publish `publishedAt` and `unpublishAt`; the bodies of collections, media, upload sessions, users, keys, the webhook, import, preview links and `POST /api/render` the properties named for them in this section. Any other property is refused with `422 validation_failed`, one issue per name (`unknown property`, with the accepted names in `expected`), as in a batch item, and nothing is saved. Over MCP every tool refuses an argument it does not take before it runs, naming it (`Unrecognized key`).
- Revisions (contributor, editor, manager and admin keys, see [Revisions](#revisions)): `GET /api/:collection/:id/revisions` (`{ items }`, newest first, each with `message`), `GET /api/:collection/:id/revisions/:revisionId`, `POST /api/:collection/:id/revisions/:revisionId/restore` (returns the entry).
- List parameters: `limit` (entries per page, default 10; a number above the site's maximum is lowered to it, see [Workers plan](#workers-plan)), `offset` (default 0), `sort` (for example `sort=-publishedAt,title`; `-` means descending), `filter[field]=value` or `filter[field][gte]=1000` (operators `eq ne lt lte gt gte contains in`; a `multiple` field (select, reference, image, file) takes only `contains`, which matches an entry holding that value, e.g. `filter[tags][contains]=<id>`; a date (a `datetime` field or a built-in date) also takes `now`, the time of the request, e.g. `filter[date][gte]=now` for upcoming events; public answers are cached up to 60 s, so such a list may lag by that much, and a date written without a time (`2026-12-20`) is stored as midnight UTC, so an all-day event drops out of `date[gte]=now` at the start of its day in UTC (09:00 in Tokyo): store the event's end time, or filter on a field that holds it), `fields` (the data fields to return, comma-separated; `id`, `slug`, `status` and the dates always come, names that are not fields are ignored, and an empty `fields=` returns no data field), `expand` (one level; the entry then lists the replaced fields in `expanded`), `status` (`draft`, `published`, `pending`, `all`; the last three need a role that reads drafts in the collection, a contributor reading its own drafts, and are `403` for a caller who reads none (`401` without a key); default `published`; `pending` is the drafts with a review request), `total=1`, `html=1`, `balance=1` and `stats` (below). Any other name is refused with `400`; names that start with `_` are ignored (for cache busting).
- The default order is newest `publishedAt` first (drafts, which have none, last), then newest created, then `id`. Every order ends with `id`, so pages never overlap.
- The answer is `{ items, limit, offset, hasMore }`, plus `nextOffset` when `hasMore` is true, and `total` with `total=1`. `limit` is the limit used, and every page but the last holds that many. While `hasMore` is true, ask again with `offset` set to `nextOffset`. Counting reads every matching row, so ask for `total` only when you need the number.
- `balance=1` reads a [ledger](#ledgers)'s balance instead of its entries: `{ items: [{ <by>: <value>, <field>: <sum> }], limit, offset, hasMore }` (plus `nextOffset`), one item per group, drafts counted. It takes only `filter[<by>]=<value>`, `filter[<by>][in]=a,b`, `limit` and `offset`; any other parameter is `400`. Anyone who can list the collection may read it.
- `stats=<field>[,<field>…]` reads count, sum, avg, min and max of number fields instead of entries: `{ entries, stats: { <field>: { count, sum, avg, min, max } } }` (see [Stats](#stats)). Only `filter[...]` and `status` come with it; any other parameter is `400`.
- On/off parameters (`total`, `html`, `new`, `balance`) take `1` or `true` for on and `0` or `false` for off. Any other value is refused with `400`.
- `GET /api/:collection`, `GET /api/:collection/:idOrSlug`, `GET /api/media` and `GET /api/activity` refuse a query parameter they do not know with `400` (`Unknown query parameter "order"`, with a hint listing the names they take); names that start with `_` are ignored. Other routes ignore unknown names.
- Never put a key in browser code: anyone can read it. The one exception is a submitter key for a plain form on a page with no server, which is built to be public (see [Submitter](#submitter-the-key-of-a-public-form)). Never a key that writes a ledger, and never one that reads it (see [Ledgers](#ledgers)).
- Media (see [Media and files](#media-and-files) and [Uploading](#uploading)): `POST /api/media?filename=<name>` (the raw file as the body, with `private=<collection>` and `for=<collection>.<field>` in the query; or JSON `{ url, filename?, alt? }` / `{ base64, filename, mimeType?, alt? }`, exactly one of `url` and `base64`; `mimeType` with `url` is refused, since a URL import takes the response's type), `GET /api/media` (answers `{ items, limit, offset, hasMore }`, plus `total` with `?total=1`; each item names its uploader as `createdBy`, `null` when unknown), `PATCH /api/media/:id` (`{ alt?, private? }`, nothing else; `private` can only be `false`, which makes a private file public, see [Private files](#private-files)), `POST /api/media/:id/copy` (`{ private }`: a collection name, or `false` for a public copy; answers `201` with the new item), `POST /api/media/:id/url` (`{ expires? }`, a link to a private file), `POST /api/media/delete` (`{ ids, force?, permanent? }`), `POST /api/media/prune` (`{ apply? }`), the upload sessions under `/api/media/uploads`, `POST /api/media/:id/replace` (the same bodies as an upload, without `alt`: a replace keeps the item's alt, so `alt` in the body, `?alt=` and `alt` beside `replace` in an upload session are refused), `GET /api/media/:id/versions`, `POST /api/media/:id/versions/:n/restore`, and `PUT /api/media/:id?filename=<name>` (the import's upload, see [Export and import](#export-and-import)). Files are served from `/media/:id/:filename`.
- Usage: `GET /api/usage` (database size, media sizes by in use / unused / recent / trashed / orphans (form uploads no entry uses) / unfinished uploads, `storageWarning`, `databaseWarning` (D1 at 400 MB or more), entry counts; contributor, editor, manager or admin). Entries, revisions and private files count only in the collections the caller reads, so `{"*": "editor", "payroll": "visitor"}` leaves `payroll`'s out; public media and the database size are the whole site's.
- Trash: `GET /api/trash`, `POST /api/trash/:id/restore`, `DELETE /api/trash` (empty the trash, manager or admin). `POST /api/reset` (admin; used by `destroy`) moves everything to the trash.
- Users and keys (manager or admin, or a [delegate](#delegated-invites) for the users they invited; a manager only for users within a manager's reach, see [Users and roles](#users-and-roles); `:user` is a user id `u_...` or a name). The rows for your own keys (`POST /api/keys`, `POST /api/keys/rotate`, and `GET` and `DELETE` on your own keys) are open to every key but a submitter's, and `POST /api/keys/redeem` takes no key at all; see [Your own keys](#your-own-keys):

  | Method and path | What |
  |---|---|
  | `GET /api/users` | Users, newest first, removed ones included: `id, name, roles, canInvite, invitedBy, createdAt, removedAt` (`roles` the [role table](#role-table-a-role-per-collection); `invitedBy` the id of the delegate who invited the user, or `null`). A delegate gets only the users they invited. |
  | `POST /api/users` | `{ name, roles, canInvite? }` gives `{ user, restored }`. A new name creates the user (201). The name of a removed user brings that user back with the given table (`restored: true`, 200). The name of an active user is a `conflict`. `role` and `collections` are refused (`422`) with the hint `role and collections became one table in 0.36.0: {"roles": {"*": "editor"}} or {"roles": {"news": "editor"}}`. |
  | `PATCH /api/users/:user` | `{ name?, roles?, canInvite?, invitedBy? }` (`roles` replaces the whole table; `invitedBy` takes only `null`, from an admin's own key: [Delegated invites](#delegated-invites)) gives `{ user }`, plus `widerInvitees` (names) when the change leaves some of the user's invitees wider than them. The owner's table cannot change. To or from a submitter table: see [Submitter](#submitter-the-key-of-a-public-form) (`conflict`). |
  | `DELETE /api/users/:user` | Remove: revokes all the user's keys in one step and keeps their records. The owner cannot be removed. Idempotent. |
  | `GET /api/keys[?user=:user]` | Keys, newest first, revoked ones included: `id, user { id, name }, label, prefix, createdAt, lastUsedAt, revokedAt, expiresAt, expired, limits, usage, roles, where, refusedAt, invitation, parentKeyId, clientId` (`limits` as `["5/minute"]` or `null`; `usage` the count in each limit's current window; `where` the key's own rule as `{ "ip": [...], "host": [...] }` (each kind only when given) or `null`: an app key shows `null` and follows its parent's rule, and an own child key may have a narrower rule of its own and is held to both; `refusedAt` the last time the key was refused for its place, or `null`; `roles` a child key's own table or `null`; `invitation` `null`, or `{ until, used }` for a key made by an invitation: `until` is when an unused ticket ends and `used` whether it was exchanged). Never the key, a ticket or a hash; a pending invitation shows the ticket's first characters as `prefix`. For a manager or admin, every key in reach (a manager: those of users within a manager's reach; `?user=` naming anyone else is `forbidden`). For a delegate, their own keys and their invitees' (`?user=` naming anyone else, or an unknown name, is `403`, `You manage only the users you invited`). For anyone else but a submitter, their own keys only (`?user=` naming another user, or an unknown one, is `403`, `You can list only your own keys`); a submitter or a child key (of any role) is `403`. |
  | `POST /api/users/:user/keys` | `{ replace?, label?, expiresAt?, limits?, where?, invitation? }` (`expiresAt` a date or date-time, `limits` such as `["5/minute", "100/day"]`, `where` such as `{ "ip": ["203.0.113.0/24"], "host": ["admin.example.com"] }`, left out for the caller's own rule or anywhere) gives `{ key, info }` (201); any other property (`roles` too: it narrows only a child key) is refused with `422 validation_failed`, one issue per name; the key is shown only now. With `invitation: true` it makes a one-time invitation instead and gives `{ invitation, info }` (201), with no `key` (see [Invitations](#users-and-roles)). With `replace`, the user's other active keys are revoked in the same step. A removed or unknown user is `not_found`. A child key may only make an invitation, and not for its own user (anything else is `403` `A child key cannot manage keys`). |
  | `PATCH /api/keys/:id` | `{ where }` (an object, or `null` for anywhere) replaces the key's rule and gives the key's info (200). It takes nothing else: for another label, expiry or limits make a new key. An app key (its parent's rule applies), an own child key (its rule is set when it is made), a revoked key and a rule wider than the caller's own are refused, and so is a change that would shut out this request (`409`); a child key is `403`. See [Where a key may be used from](#where-a-key-may-be-used-from). |
  | `POST /api/keys` | `{ label, expiresAt?, where?, roles?, limits? }`: a child key of the caller's own root key (any role but a reader or submitter), for one app. `label` is required; `roles` is a table of reader, contributor, editor and visitor no wider than the caller's (`403 A child key gets no more than you have`; see [Your own keys](#your-own-keys)); `expiresAt` left out or `null` copies the parent's and may not be later (`403`); `where` left out gives no rule of its own (the parent's still applies) and must lie within the parent's; `limits` is refused (`400`: it shares the parent's). Gives `{ key, info }` (201): the key is shown only now. A counted write. |
  | `POST /api/keys/rotate` | `{ revokeChildren? }` (a boolean; the body is optional): gives the calling key a new secret in place and answers `{ key, info, children: { kept, revoked } }` (200). The old secret stops at once. A root key of anyone but a submitter. A counted write; the message goes on `key.rotate`. |
  | `POST /api/keys/redeem` | `{ invitation: "fcmsi_..." }`, sent with no `Authorization` header and no `Femtocms-Message`: exchanges the invitation once and answers `{ key, info }` (201, `Cache-Control: no-store`). It counts no write. See [Invitations](#users-and-roles). |
  | `DELETE /api/keys/:id` | Revoke one key. The owner's last active key is refused. A manager or admin revokes any key in reach with a root key; anyone else but a submitter, only their own keys (another user's key is `404`) and only with a root key. The key's children are revoked with it. |

- Activity log (every key but a submitter's, what each may read; a reader gets `200` with only the rows about their own keys and user): `GET /api/activity` with `since`, `until`, `user`, `action`, `collection`, `target`, `limit` and `offset` gives `{ items, limit, offset, hasMore }` (plus `nextOffset`), newest first; each item has `message` (`null` when none) and, for a contributor or an editor, `keyId` and `connection` are `null` except on the rows about their own keys and user that were written with one of their own keys. See [Activity log](#activity-log).
- Export and import (admin only, with a root key): `GET /api/export`, `POST /api/import` `{ data }` (see [Export and import](#export-and-import)).
- Rebuild webhook (admin only, with a root key): `GET /api/webhook` gives `{ url, lastSentAt, lastAttemptAt, lastStatus, lastError }` (`lastSentAt` is the last successful delivery, `lastAttemptAt` the last one tried), `PUT /api/webhook` `{ url }` stores it (without the Cron Trigger that calls it: `femtocms webhook <url>` adds that), `DELETE /api/webhook` removes it. See [Rebuild webhook](#rebuild-webhook).
- Server rendering for [PHP hosting](#php-hosting): `POST /api/render` `{ html, url, route?, preview? }` (any valid key) answers the page (`html`, at most 1 MB) rendered like a served site's page, always with the public view (drafts only with `preview`). `url` is the page's public URL (its `?slug=` picks the article), `route` (`{ key }` or `{ collection, key }`) a path-style article; without `collection`, the collection is the one whose `href` path matches `url`. Any other property, at the top or inside `route`, is `422 validation_failed`. The response is `text/html`, 200 (404 for a missing article; `301` with `Location` and `X-Femtocms-Redirect: 1` for an article's former slug), with `X-Femtocms-Rendered: 1` (`0` when nothing was rendered, the page as it was) and `Cache-Control: private, no-store`.
- Feeds: `GET /feed/:collection` (no key, outside `/api`), see [Feeds](#feeds).
- `GET /api` returns a small JSON description of the site (name, version, API and MCP URLs) and `siteServing` (true when the Worker serves a site, see [Serving your site](#serving-your-site)). No key needed. `GET /` returns the same description without `siteServing` while no site is attached; with a site, `/` is the site.
- **Cloudflare limits.** A limit that Cloudflare itself enforces comes back as `429` with `{ "error": { "code": "limit_exceeded", "message", "hint" } }` and `Cache-Control: no-store`, never `500` or `503`. The `message` is Cloudflare's own text. The `hint` says which limit it is: D1 queries in one request (ask for less at once), D1 rows read or written per day, or the D1 database size (see [Workers plan](#workers-plan)). They are not momentary: neither the Worker nor the CLI sends the request again, and a client should not either. MCP tools return the same error.
- **Busy database.** When D1 reports that it is overloaded (or a connection is lost, or requests queued too long), the answer is `503` with `{ "error": { "code": "unavailable", "message", "hint", "retrySafe" } }` and `Retry-After: 1`, never `500`. `retrySafe: true` means the request had sent nothing that writes, so sending it again is safe. `false` means the change may already be saved: an update or a publish can be sent again, but read first after a create (look it up by slug or unique value) so it is not made twice. The Worker itself tries a read up to 4 times, waiting 100–200, 200–400 and 400–800 ms between tries (about 0.7–1.4 s in all), and sends a write once. The CLI sends a `GET`, and any request whose `503` says `retrySafe: true`, again up to 3 times (not a streamed upload); otherwise it prints the error and its hint. MCP tools return `unavailable` with the same fields and the AI decides.
- A path under `/api/` that no route matches answers `404 not_found`, also with an unknown key.
- `key_expired` (`401`): the key's expiry has passed; the hint says to ask whoever invited you or gave you the key for a new invitation. `key_where` (`403`): the key is used from an IP or host its rule does not allow; the hint shows only the caller's own IP and host and the kinds of the rule. An invitation sent as a key is `401 unauthorized` (`This is an invitation, not a key`), and a used one is `409 conflict` at the exchange. `rate_limited` (`429`, with `Retry-After` in seconds): a write that would take the key over one of its write limits; the message names the limit (`100/day`), nothing was written, and a client should wait for the window to end instead of retrying at once. Without `Retry-After`, the request is larger than a limit and waiting does not help: send smaller batches. MCP tools return the same errors.
- Errors: a write that finds the entry changed between its read and its write (another request got there first) fails with `conflict` (409). Read the entry again and retry. Writes that depend on the entry's current status or role (edit, publish, unpublish, review, delete, restore a revision) can return it. Any entry write whose collection's fields or kind were changed between its read and its save fails with `409 conflict` `The collection changed while this was being saved`, and nothing is saved: read the collection again and retry. On a [ledger](#ledgers), a `409` can also mean that a balance would leave its range: then tell the person (sold out, full), and do not retry with another amount.

## MCP tools

The MCP endpoint is `https://<your-site>/mcp` (Streamable HTTP, stateless) and needs a contributor, editor, manager or admin key (a reader or submitter key cannot connect: 403). Each caller sees only the tools its rights give (the strongest role of its table, whether it has editor rights on public media, and whether it manages people: all, the users it invited, or none), and the instructions the server sends are one fixed text per rights shape; the first line names the caller (`You are connected as "hanako" (contributor) on "<site>".`), and a table other than `{"*": role}` adds `Your roles: <table in prose>.` (the effective table: a child key's own table is met with the user's, and a restricted collection the caller does not reach is left out). The notes on building the website (embed defaults, hosting, sitemap) go to admins only. `list_collections` holds the collections where the caller has a role ([Role table](#role-table-a-role-per-collection)). Destructive tools carry MCP's `destructiveHint` so clients can ask for confirmation.

| Group | Tools | Roles |
|---|---|---|
| Collections | `list_collections`, `get_collection` | all |
| | `create_collection`, `update_collection`, `delete_collection` | admin |
| Entries | `list_entries` (pages up to the site's maximum, with `nextOffset`; `total: true` adds `total`; a `status` other than `published` is for a role that reads drafts in the collection, a contributor reading its own drafts, else `403`), `get_balance` (`collection`, `group?`, `limit?`, `offset?`: the sums of a [ledger](#ledgers); `group` is the group's value, such as an event's id, not the field name, and answers one item, 0 when the group has no lines, or none with an `offset` of 1 or more), `get_stats` (`collection`, `fields`, `filter?`, `status?` (as in `list_entries`): totals and averages of number fields, see [Stats](#stats)), `get_entry`, `create_entry`, `update_entry`, `save_entries` (create or update up to the site's batch maximum in one call, all or nothing; `destructiveHint`; see [Saving many entries at once](#saving-many-entries-at-once)), `delete_entry`, `get_preview_url`, `request_review`, `list_revisions`, `get_revision`, `restore_revision` | all (what each may change follows [Users and roles](#users-and-roles)) |
| | `publish_entry`, `unpublish_entry` | editor, manager, admin |
| Media | `upload_media` (from a URL or base64, with alt text; the same file again returns the existing item with `existing: true`, `new: true` makes a second one; `private: "<collection>"` stores a [private file](#private-files) of that collection), `copy_media` (`id`, `private`: a collection name, or `false` for a public copy; see **Copying** in [Private files](#private-files)), `list_media` (`total: true` adds `total`), `list_media_versions`, `get_media_url` (`id`, `expires?`: a link to a private file that ends, 1 hour by default, at most 7 days) | all |
| | `update_media` (change alt text; `private: false` makes a private file public; `alt` is optional), `replace_media` (new file under the same id, from a URL or base64), `restore_media_version` | editor, manager, admin (an editor without `"*": editor`: only for files private to the collections where it is an editor) |
| | `delete_media` (`ids`, `force`, `permanent`; refuses media that entries use unless `force`; answers `{ trashed }`, or `{ deleted }` with `permanent`). A contributor's takes no `force` and moves only its own media that no entry uses; an editor without `"*": editor` has `force` for files private to the collections where it is an editor, and moves public media as a contributor | all |
| | `prune_media` (list unused media; with `apply`, move it to the trash) | `"*": editor`, manager, admin |
| | `get_usage` (database size, media sizes by in use / unused / recent / trashed / orphans, entry counts; `databaseWarning`) | all |
| Trash | `list_trash`, `restore_from_trash` (entries and media by the rules above; admins also restore collections) | all |
| | `empty_trash` (no confirmation) | manager, admin |
| People | `list_users` (everyone, removed users included; a delegate: the users they invited), `invite_user` (`user`, `roles?` (a manager or admin: default `{"*": "editor"}` for a new user; a delegate must give it), `label?`, `website?`, `replace?`, `expiresAt?`, `limits?`, `where?` (`{ ip?, host? }`); returns `{ user, keyId, invitation }`), `update_user` (`user`, `roles?`, `name?`, `canInvite?`, `invitedBy?` (`null` only: an admin's own key makes an invitee independent); returns `{ user, widerInvitees? }`), `remove_user` (`user`) | manager, admin, delegate |
| Keys | `list_keys` (none), `revoke_key` (`id`), `rotate_key` (`revokeChildren?`), `create_child_key` (`label`, `expiresAt?`, `where?`, `roles?`: fewer rights for the child, never wider than yours): your own keys only, see [Your own keys](#your-own-keys) | contributor, editor, manager, admin |
| Activity | `list_activity` (`since?`, `until?`, `user?`, `action?`, `collection?`, `target?`, `limit?`, `offset?`; see [Activity log](#activity-log)) | all staff roles (a contributor or editor sees the rows about what it may read and its own key and user rows, with `keyId` and `connection` only on the latter; an admin's child key gets a manager's view; readers have no MCP) |

The people tools act only on users within a manager's reach for a manager and for any child key, an admin's app key included, and only on the users they invited, within their own roles, for a [delegate](#delegated-invites); an admin's own key sent as a header reaches everyone ([Users and roles](#users-and-roles)). `roles` takes `admin`, `manager`, `editor`, `contributor`, `reader` and `visitor`: no tool gives `submitter`. `role` and `collections` are refused, naming the 0.36.0 table. An admin's own key (sent as a header) also invites a person whose table holds only readers, whose note has no MCP line; a manager, a delegate and any child key do not (`invite_user` keeps its `roles`: it is the invitee's own table, not a key's). `invite_user`, `update_user` and `remove_user` carry `destructiveHint`, so the client can ask the person first. `invite_user` creates the user when the name is new, brings back a removed user of that name, or gives an active user a new invitation; it returns the same note as `keys create --invite`, as `invitation` (a one-time invitation, not a key; with a Website line when `website` is given), to send to that person only, and never to exchange yourself. Re-inviting never changes a role table: different `roles` for an active user is a `conflict` (use `update_user`). `roles` sets the table of a new or restored user, `expiresAt` (a date or date-time, not a duration) and `limits` (such as `["5/minute", "100/day"]`) go to the new key. A key that has limits or an expiry cannot call `invite_user` (`forbidden`), and every write tool of a key with limits counts against them (`save_entries` counts its items). The `list_users` answer has each user's `roles`, `canInvite` and `invitedBy`. `replace: true` also revokes the user's other keys; on yourself, that includes the key the session is connected with, so the connection ends. Every check runs before anything is written, so a refused invite leaves no user behind. `remove_user` revokes all of the user's keys and invitations; `invite_user` with the same name brings them back with a new invitation. The key tools act on the caller's own keys only, for every role, and only when the session uses your own key, set as a header (a session connected through a sign-in page holds a child key and gets `forbidden`); `rotate_key` and `create_child_key` return the new key once, and the instructions tell the AI to put it in its place and never repeat it. Listing or revoking other people's keys, and the rebuild webhook (it sends requests to a URL of its choosing), have no MCP tools: use the CLI or the HTTP API with your own key (a child key cannot). `list_entries` also takes `status` `pending`. On a [ledger](#ledgers), a write that would take a balance out of its range (`create_entry`, `update_entry`, `save_entries`, `delete_entry`, `restore_from_trash`, `restore_revision`) fails with error code `conflict`; the instructions tell the AI to tell the person and never to change the amount, split the line or book less on its own. MCP tools never return HTML: Markdown fields come as their source, and the tool texts and instructions carry the site's own maximums. `delete_*` tools only move items to the trash, except `delete_media` with `permanent: true`, which deletes the caller's own unused upload for good. `empty_trash` takes no confirmation; the instructions tell the AI to call it only when the person asked to empty the trash.

### Connect claude.ai or ChatGPT (OAuth)

Clients that cannot send a header connect with OAuth 2.1 instead of a pasted header. Add `https://<your-site>/mcp` as a custom connector (choose OAuth; if asked for a client type, CIMD). The client opens `https://<your-site>/oauth/authorize`: paste a contributor, editor, manager or admin key there, or an invitation (`fcmsi_...`, see [Invitations](#users-and-roles)): an invitation is exchanged on the spot and the page shows the new key once (`Cache-Control: no-store`), with Continue and Cancel; the key is not given to the app, which gets one of its own when you continue. A reader or submitter key, an expired key, and an app's key (a child key: `Paste your own key, not an app's key.`) are refused. A used, expired, revoked or fenced invitation shows its own text on the page, and a used one is logged as `key.reuse`. The site must be reachable from the internet, so the local `dev` site does not work for claude.ai.

The app gets its own key (an app key), named after the app, as a child of the key you pasted (or, after an invitation, of the key it became): `keys list` shows it with `via <parent key id>`, and it has the same role. `keys revoke` stops it, and revoking the pasted key stops it too. Connecting the same app again with the same key replaces its earlier key. The child is not exported and `deploy` does not move it: connect again on the production site. Only clients that identify themselves with an https URL (client ID metadata documents) are supported: there is no dynamic registration, no refresh token and no scope.

Things to know:

- Anyone but a submitter lists and revokes their own keys, the app keys included: `femtocms keys list` and `femtocms keys revoke <id>` (a manager or admin, with a root key: everyone's in reach).
- Disconnecting in claude.ai or ChatGPT does not revoke the app's key on the site. Revoke it with `keys revoke`.
- Reconnecting replaces the earlier key for the same (pasted key, app). If two machines use the same app with the same pasted key, each connect knocks the other out: use one key per machine.
- One level only: an app's key, or any child key, pasted here is refused, so there are no siblings or grandchildren.
- PKCE with S256 is required.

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
| `data-fields` | Comma-separated fields to show, in order. Default `publishedAt,title`. `publishedAt`, `createdAt` and `updatedAt` are shown as dates. A data field is shown as text when its value is a string or a number (text, textarea, number, datetime, a single select), a Markdown field as its HTML (`.fcms-body`, after the row's link), an image as an `<img>`, and any other file (a `file` field) as a link `<a class="fcms-file">` with the file name and size; other values (lists, multiple selections, references, JSON) are skipped. |
| `data-href` | Link template such as `/news.html?slug={slug}` or `/news?id={id}`; any field name works in braces, a reference field's own field too (`/authors/{author.slug}` expands `author`), and values are URL-encoded. A template that is one placeholder (`{url}`) links to the value itself, unencoded (an external URL in a field). Without it, items are not links. Entry links should name the same address as the collection's `href`; `femtocms check` warns when they differ, and when a linked list's collection has no `href`. femtocms does not serve article pages itself; use the [article embed](#article-page) on your own page. |
| `data-locale` | Locale for dates and numbers (default: the page's `<html lang>`). |
| `data-time-zone` | Time zone for dates, such as `Asia/Tokyo`, on the element or on `<html>`. Without it the browser uses the visitor's zone and a [server render](#serving-your-site) uses UTC, so set it when pages are rendered on a server. An unknown zone is ignored with a console warning. |
| `data-date-format` | Shape of the dates, such as `yyyy.MM.dd` or `M月d日（E） HH:mm`, on the element or on `<html>` (see [Date formats](#date-formats)). Without it, dates are the locale's default numeric date (`11/26/2026` for `en-US`). |
| `data-number-format` | Shape of the numbers: `number` (`9,570`) or `currency:<code>` such as `currency:JPY` (`￥9,570` for `ja`), on the element or on `<html>` (see [Number formats](#number-formats)). Without it, numbers are shown as stored (`9570`). |
| `data-empty` | Message shown when there are no entries. |
| `data-filter` | Only entries that match, e.g. `category=menu` or `category=event&price[gte]=1000` (same operators as the API's `filter`: `eq ne lt lte gt gte contains in`; `tags[contains]=<id>` for a `multiple` field, `date[gte]=now` for upcoming events). Inside an article page's template the values may use the article's values, e.g. `publishedAt[lt]={publishedAt}` (see [Lists inside an article](#lists-inside-an-article-previous-next-and-related-entries)). |
| `data-pager` | `more`: a "Load more" button that appends the next `data-limit` entries. |
| `data-more-label` | Text of the button (the default follows the locale: `もっと見る` for Japanese, `Load more` otherwise). |

The script renders `<ul class="fcms-list">` with `<li class="fcms-item">`; links are `.fcms-link`, the title is `.fcms-title`, dates are `<time class="fcms-date">`, other fields are `.fcms-field` plus `.fcms-field-<name>`, images are `.fcms-image`, files are `.fcms-file` with `.fcms-file-name` and `.fcms-file-size` inside (a file shown inside a linked row is a `<span class="fcms-file">`, because a link cannot sit inside a link), and the empty message is `.fcms-empty`. The load-more button is `button.fcms-more`. The built-in markup is a default template that goes through the same rendering as your own [template](#templates-your-own-markup), so its elements carry `data-field` (and the link carries `data-href`), and images get `width` and `height` when the media has them. `data-fields` may also name `id`, `slug` and `status`. The built-in CSS is minimal and uses `:where()`, so any rule you write wins. The script finds the site from its own `<script src>`; only when the file is served from somewhere other than the femtocms site (a copy, or bundled into your own code), set `window.FEMTOCMS_BASE = "https://<your-site>"` first. Call `window.femtocms.refresh()` to render again, for example after inserting new elements.

An element a server already rendered carries `data-femtocms-rendered` (see [Serving your site](#serving-your-site)). The script leaves it as it is and only wires its "Load more": the server writes `data-femtocms-offset` and, when there is a next page, `data-femtocms-more="1"`, and keeps the item `<template>` as the element's last child so the next page can use it. Upgrade `femtocms/render` together with the Worker.

### What an embed asks for

A list asks the API only for the fields its markup reads, with `fields=` (names sorted), plus `html=1`:

- With a [template](#templates-your-own-markup): the first name of every path the template binds, from `data-field` (hidden elements too), `data-if`, `data-class`, the `{placeholders}` of `data-href` and of a nested list's `data-filter`, and `data-each`. `author.name` asks for `author` (and expands it). Names inside a `<template data-each>` are the item's and ask for nothing more; a nested list's own template asks for its own list.
- Without one: the names in `data-fields` (default `publishedAt,title`) and the `{placeholders}` of `data-href`. `data-href="/authors/{author.slug}"` asks for `author` and expands it, as in a template.

The entry's `id`, `slug`, `status` and dates always come, and names that are not fields are ignored, so a list that reads only those sends them anyway (`fields=publishedAt,slug`), and one that reads nothing sends an empty `fields=`. To show a field, bind it in the markup; a Markdown field a template names, even on a `hidden` element, comes as HTML. An [article](#article-page) embed asks for every field: the page title and, on a server render, the [head tags](#serving-your-site) read the entry, not only the markup.

### Article page

Make one page on your site (for example `news.html`) and paste:

```html
<div data-femtocms-entry="news" data-empty="Article not found"></div>
<script src="https://<your-site>/embed.js" defer></script>
```

and point the list at it with `data-href="news.html?slug={slug}"`. The page reads `?slug=` from its own URL, fetches that published entry and renders `<article class="fcms-entry">` with the title (`<h1 class="fcms-title">`), the date (`<time class="fcms-date">`) and every Markdown field as HTML (`<div class="fcms-body fcms-field-<name>">`). As in the list, these elements are a default template, so they carry `data-field` and images get `width` and `height`.

| Attribute | Meaning |
|---|---|
| `data-femtocms-entry` | Collection name (required). |
| `data-slug` | Show this slug or id instead of reading it from the URL. |
| `data-fields` | Fields to show, in order. Default: `title`, `publishedAt`, every image field, then every Markdown field, then every file that is not an image. Markdown fields are rendered as HTML, other fields as in the list. |
| `data-document-title` | Present: set the page's `<title>` to `<article title> \| <current title>`. |
| `data-locale` | Locale for dates and numbers. |
| `data-time-zone`, `data-date-format`, `data-number-format` | As in the list. |
| `data-empty` | Message shown when the entry does not exist, is a draft, or no slug was given. |

Without a slug, a `single` collection shows its one entry, so `<div data-femtocms-entry="about"></div>` works for an About page. On an article page (`?slug=` in the URL), a `single` collection's embed (shop info in the header) still shows its entry: a key from the page that finds nothing is asked again without it. Drafts are not shown. To check a draft on your real page design, add the token from `femtocms preview` (or the MCP tool `get_preview_url`) to the page URL: `news.html?slug=<slug>&preview=<token>`. Markdown HTML is produced by the CMS with raw HTML escaped and unsafe links removed; it is the only markup the script inserts. The content is rendered by JavaScript, so search engines may not index it as well as server-rendered pages.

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
| `data-field="name"` | Fills in the value. Strings and numbers go in as text (a number shaped by `data-number-format` when one applies, see [Number formats](#number-formats)); multiple selections are joined with ", ". An `<img>` gets the image's `src`, `alt`, `width`, `height` and `loading="lazy"` (attributes written in the template win), and an `<img>` with no image, or with a file that is not an image, is removed. An `<a data-field="brochure">` gets `href` set to the file's `url` and, when it has no content, the file name as its text (any media, an image too); an element with content keeps it, so put your own label inside to avoid the file name. `<audio>`, `<video>` and `<source>` get `src` set to the `url`, and are removed when the field has no media (an empty player is a broken element). A `<time>` gets a `datetime` attribute (the stored ISO value) and a readable date, shaped by its own `data-date-format` when it has one (see [Date formats](#date-formats)). Markdown fields get the HTML the CMS rendered, also for expanded references (`author.body`). Only entries the API returned get this: an object of the same shape stored inside a `list` or `json` value goes in as text. |
| `data-if="name"` | Removes the element when the value is empty, `false`, `null` or an empty array (`0` is kept). `data-if="!soldOut"` inverts it. |
| `data-class="name …"` | Adds the value as a class: `category-menu` when `category` is `menu`, or just `soldOut` when the value is `true`. Characters other than letters, digits, `_` and `-` are dropped. |
| `data-href="…{name}…"` | Builds the `href`. `{slug}` (falls back to the id), `{id}` and any field name work; values are URL-encoded, except in a template that is one placeholder (`data-href="{url}"`), which links to the value itself. Only `http(s)` and relative URLs (`//host/…` too) are set. |
| `<template data-each="name">` | Repeats for each item of a `list` field or a multiple image / reference field. Inside, names refer to that item (nesting works). `data-field="."` is the item itself, e.g. `<img data-field=".">` for an image gallery. |

Names can also be `id`, `slug`, `status`, `publishedAt`, `unpublishAt`, `createdAt` and `updatedAt`. Inside a media value, `brochure.filename` and `brochure.mimeType` are text, and `brochure.size` prints a readable size (`1.2 MB`; the byte count stays in the API), e.g. `<a data-field="brochure"><span data-field="brochure.filename"></span> (<span data-field="brochure.size"></span>)</a>`. Writing through a reference field, like `author.name`, makes the script add `expand=author` automatically. Only reference fields directly on the entry can be expanded; a reference inside a `list`, or two steps away, comes out empty with a console warning.

Copies go into `<ul class="fcms-items">` when the template's content is an `<li>`, otherwise into `<div class="fcms-items">`; put grid or other layout rules on `.fcms-items`. With a template, the element's `data-fields` and `data-href` are not used; "load more", `data-filter`, `data-empty` and `data-document-title` work as usual. Values always go in as text, so HTML inside your data is shown as-is and never interpreted.

#### Date formats

`data-date-format` shapes the text of a date. Put it on a `<time data-field>` in a template, on the list or article element (this also covers the built-in markup), or on `<html>` for the whole site; the nearest one wins: the `<time>`, then the element, then `<html>`. An empty value counts as not set. A list nested inside an article template takes its own `data-date-format` or `<html>`'s, not the article's (as with `data-locale` and `data-time-zone`). In the built-in markup the format applies to the dates femtocms keeps (`publishedAt`, `createdAt`, `updatedAt`, `unpublishAt`); a datetime field of your own listed in `data-fields` is shown as its stored text, so use a template with `<time data-field="…">` to format it.

| Token | Gives |
|---|---|
| `yyyy` | Year: `2026` |
| `MM` / `M` | Month: `01`–`12` / `1`–`12` |
| `dd` / `d` | Day: `01`–`31` / `1`–`31` |
| `HH` / `H` | Hour, 24-hour clock: `00`–`23` / `0`–`23` |
| `mm` | Minute: `00`–`59` |
| `E` | Weekday, short, in the locale: `土` for `ja`, `Sat` for `en` |

Every other character is kept as it is, so `yyyy.MM.dd` gives `2026.11.01` and `M月d日（E）` gives `11月1日（日）`. Tokens are case-sensitive and only the ones above are recognized: moment-style `YYYY`, `DD` and `ss` are not tokens, so `YYYY-MM-DD` prints `YYYY-11-DD`. A letter that is a token is always replaced (there is no quoting), so put words outside the `<time>`. Values are in the zone of [`data-time-zone`](#embed) (UTC on a server render without it), and `datetime` stays the stored ISO value. Without `data-date-format`, dates are the locale's default numeric date. The server renderers format dates the same way.

```html
<html lang="ja" data-time-zone="Asia/Tokyo" data-date-format="yyyy.MM.dd">
…
<template>
  <time data-field="publishedAt" data-date-format="M月d日（E） HH:mm"></time>
</template>
```

#### Number formats

`data-number-format` shapes the text of a number. It goes where [`data-date-format`](#date-formats) goes, with the same nearest-wins rule (the element with `data-field`, then the list or article element, then `<html>`; a nested list does not inherit the article's). The locale is the one dates use (`data-locale`, else `<html lang>`).

Put the format on the price's own element (`<span data-field="price" data-number-format="currency:JPY">`). A format on the list, the article or `<html>` applies to every number shown there, a year or a stock count too, and a field cannot switch it off (an empty value falls back to the outer format). Use that placement only when every number there should look the same; with the built-in markup, which has no per-field element, it is the only placement.

| Value | Gives (for `9570`) |
|---|---|
| `number` | Digits grouped by the locale: `9,570` for `en` and `ja`, `9.570` for `de` |
| `currency:<code>` | The amount in that currency ([ISO 4217](https://en.wikipedia.org/wiki/ISO_4217) code): `currency:JPY` gives `￥9,570` for `ja`, `currency:USD` gives `$9,570.00` for `en-US` |

The text is what the runtime's `Intl.NumberFormat` gives for the locale, fractions included (`number` keeps up to three decimals, a currency its usual ones). Only a value stored as a number and filled as text by `data-field` changes, not a string of digits, a file's size, placeholders, `data-if` or `data-class` (to format each number of a list, use `<template data-each="sizes"><span data-field="." data-number-format="number"></span></template>`). Any other value (`bytes`, `currency` without a code, a code the runtime rejects) is ignored with a console warning and the number is shown as stored; the runtime accepts any three letters, so `currency:YEN` prints `YEN 9,570.00`: check the code. Set `lang` (or `data-locale`): without a locale each runtime uses its own default, so a server render and the browser can differ. For another style of price, use `number` and write the sign or unit around it yourself: `<span data-field="price" data-number-format="number"></span>円` gives `9,570円`.

```html
<html lang="ja">
…
<template>
  <span data-field="price" data-number-format="currency:JPY"></span>
  <span data-field="stock"></span>
</template>
```

#### Lists inside an article: previous, next and related entries

A list embed placed in an article page's `<template>` is rendered after the article, and its `data-filter` values may use the article's values as `{name}` (the same names as `data-href`, dotted paths into expanded references included):

```html
<div data-femtocms-entry="news">
  <template>
    <h1 data-field="title"></h1>
    <div data-field="body"></div>
    <nav>
      <div data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}">
        <template><a data-href="/news/{slug}">← <span data-field="title"></span></a></template>
      </div>
      <div data-femtocms="news" data-limit="1" data-sort="publishedAt" data-filter="publishedAt[gt]={publishedAt}">
        <template><a data-href="/news/{slug}"><span data-field="title"></span> →</a></template>
      </div>
    </nav>
    <div data-femtocms="news" data-limit="3" data-filter="category={category}&slug[ne]={slug}"></div>
  </template>
</div>
```

- The value goes in as one filter value, whatever it contains (`&` and `=` included). A list of values is joined with `,`, for `in`.
- When a value is missing (no category, or a draft preview with no `publishedAt`), that list shows its empty state and asks for nothing; it never falls back to all entries.
- `{slug}` here is the slug only (unlike `data-href`, it does not fall back to the id), so in an article without a slug a list filtered by `slug[ne]={slug}` shows its empty state.
- A dotted placeholder such as `author={author.id}` expands that reference for the article automatically, as in `data-href`.
- A list with `{…}` in `data-filter` that is not inside an article template shows its empty state, with a console warning (`femtocms check` warns too).
- Placeholders work in the values only, not in the field names, `data-sort` or `data-limit`.
- Previous / next by `publishedAt[lt]` / `[gt]` skips entries with exactly the same publish time.
- The server renderers (`deploy --site`, `femtocms php`, `femtocms/render`) render these lists too, and "load more" on them keeps the article's values.

Structured data for search engines needs no femtocms feature: write microdata in the template, e.g. `<article itemscope itemtype="https://schema.org/Article">` with `itemprop="headline"` on the title and `itemprop="datePublished"` on the date.

#### Loading, empty and error states

Anything you put inside the element besides the template (say `<p>Loading…</p>`) shows until the content arrives. `data-empty` is the message shown when a list has no entries or an entry is not found. When loading fails, the element is left as it was and the error goes to the console.

## Serving your site

`femtocms deploy --site <dir>` uploads a folder of HTML, CSS, images and scripts as the Worker's static files, so the CMS and the site live at one address. Pages with embeds are rendered by the Worker before they are sent: search engines, AI crawlers and link previews see the content, and visitors see it without waiting for `embed.js`.

- **Opt-in.** Without `--site`, nothing changes. The folder is remembered in `.femtocms/`, so later `deploy` and `upgrade` (run from the same project) keep the site; `--site none` takes it down. `femtocms dev --site <dir>` serves the same folder locally, rendered the same way.
- **A deploy never takes a served site down by accident.** Production's database records that a site is attached. When it is and `deploy` or `upgrade` has no folder (not given, not remembered, or missing), it stops before changing anything and asks for `--site <dir>` or `--site none`, from any machine.
- **Paths femtocms keeps:** `/api`, `/api/*`, `/mcp`, `/mcp/*`, `/media/*`, `/feed/*`, `/embed.js`, `/preview/*`, `/oauth/*`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` and below. Everything else belongs to the site, `/` included. A site file served at a kept path (`embed.js`, `api/…`, `api.html`) stops the deploy, naming the file.
- **What is published.** Every file in the folder except dotfiles and dot-folders (`.env`, `.git`, `.DS_Store`) and the [PHP hosting](#php-hosting) files at the top (`femtocms.php`, `femtocms-config.php`, `femtocms-cache/`); `.well-known/` at the top is published. URLs are clean (`/news.html` redirects to `/news`, `/blog/` serves `blog/index.html`), and an unknown path gets the site's own `404.html` with status 404.
- **What is rendered.** HTML pages whose text contains `data-femtocms`: every `data-femtocms` and `data-femtocms-entry` element is filled exactly as `embed.js` would fill it, with the data the public API shows (published entries of public collections, the same defaults, filters and `expand`). Other files, and HTML without embeds, are served as they are, without running the Worker where possible. If rendering fails (an unknown collection, a database error), the page is served as it is and `embed.js` renders it in the browser.
- **Keep the `embed.js` script tag.** It renders what the server did not, and runs "Load more" on server-rendered lists.

### Article pages

- **Query style** works as it does with `embed.js`: `news.html?slug=spring-sale` (served at `/news?slug=spring-sale`) renders `news.html` with that entry.
- **Path style** uses the collection's [`href`](#collections). At each `deploy` (and `dev --site` start), femtocms reads the site's HTML for `data-femtocms-entry="<collection>"` elements without a fixed `data-slug`. For each `list` collection whose `href` path holds exactly one `{slug}` or `{id}`, that path becomes a route to the page holding the embed: with `href` `https://example.com/news/{slug}` and the embed in `news.html`, `/news/spring-sale` renders `news.html` with the key `spring-sale` (`{slug}` also accepts an entry's id). The route matches on any host; the canonical URL names the host of `href` (below).
  - A real file wins: `/news/about` serves `news/about.html` when it exists.
  - An entry that does not exist (or is not published) gives status 404 with the page in its empty state (`data-empty`).
  - The article page itself is the template of these URLs: at its own path with no key (`/news`, or `/_article/news` for `_article/news.html`), it gives status 404 in its empty state when no other embed on it renders, so it never stands as an empty page of its own. The home page (`/`, an `index.html` holding the article embed) always keeps status 200.
  - `deploy` stops when two pages hold an entry embed for one routed collection, or two collections' paths overlap, naming the files. A collection without such an `href` gets no route and keeps working with `?slug=`. It warns (and goes on) when a routed collection's `href` points at this machine (`127.0.0.1`, `localhost` or `::1`), since canonical URLs name that host.
  - The route table is built at deploy: after changing the path of a collection's `href` or moving the article embed to another page, run `deploy` (or `upgrade`) again. Changing only the host needs no deploy.
- **Head tags.** On a page that showed an entry by key (from the path or `?slug=`), the Worker adds what the page does not have yet: `<link rel="canonical">` (the path-style URL on the host of `href` when the collection has a route, so the workers.dev address and the custom domain name one URL; else the page with `?slug=` as its only query), `og:title`, `og:type` (`article`), `og:url`, `og:image` (the first image; a file that is not an image never counts), and `og:description` with `<meta name="description">` (see [Field names the site reads](#fields)). The `<title>` follows `data-document-title`.
- **Previews.** `?preview=<token>` renders the draft on the real page, with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`.
- **Dates** are formatted in UTC on the server unless the element or `<html>` has [`data-time-zone`](#embed). [`data-date-format`](#date-formats) and [`data-number-format`](#number-formats) work as in the browser.
- **`dev --site`.** Edited files show at once; restart `dev` after adding a file, adding a page with an article embed, or changing a collection's `href`. Problems a deploy would stop on are printed as `Site: …` and the rest is served.

### Use the renderer in your own project

To render embeds in your own server (an Astro project, your own Worker), import `femtocms/render`. It reads a femtocms site's public HTTP API, the same requests `embed.js` makes, and writes the markup `embed.js` would write. Nothing is added to your project unless you import it (it is one file of about 500 KB, 165 KB gzipped, with its HTML parser bundled).

```ts
// Astro: src/middleware.ts
import { defineMiddleware } from "astro:middleware";
import { renderResponse } from "femtocms/render";

export const onRequest = defineMiddleware(async (context, next) =>
  renderResponse(await next(), { base: "https://cms.example.com", url: context.url }),
);
```

```js
// A Worker with static assets
import { renderResponse } from "femtocms/render";

export default {
  async fetch(request, env) {
    return renderResponse(await env.ASSETS.fetch(request), { base: "https://cms.example.com", url: request.url });
  },
};
```

- `renderResponse(response, options)` renders an HTML response with embeds and returns a new one; anything else comes back as it was. A missing article becomes a 404, a failed render returns the page unrendered (and logs the error), and `?preview=` in `url` makes the response `private, no-store` and `noindex`.
- `renderHtml(html, options)` returns `{ html, rendered, article, notFound }` for a string.
- Options: `base` (the femtocms site), `url` (the page's URL: its `?slug=` and `?preview=` are read), `route: { collection, key }` (a path-style article page in your own router, such as Astro's `[slug]`), `timeZone` (default UTC), `fetch`.
- It adds head tags as above (canonical: the page URL with `?slug=` as its only query). It does not cache: put the response behind your own cache (the Cache API, a CDN). The rendered response keeps the `Cache-Control` of the response you pass in and drops its `ETag`. Keep rendered pages briefly (set `Cache-Control: public, max-age=60` before `caches.default.put`, as the femtocms Worker does) or key the cache on a value that changes with the content, never for long on the URL alone; cache only `GET` requests, and never a page with `?preview=`.

  On an Astro page that is prerendered, the middleware runs at build time, so the content changes with the next build (see [Rebuild webhook](#rebuild-webhook)).

### PHP hosting

On a PHP host (Apache with `.htaccess`, such as a rental server), `femtocms php --out <dir>` makes the same folder arrive rendered. PHP does not render anything: `femtocms.php` sends each HTML page to the Worker (`POST /api/render`), keeps the answer for 60 seconds, and serves it like a static file.

```sh
npx femtocms php --out site               # the folder is the web root (https://example.com/)
npx femtocms php --out site --base /lp/   # the folder is served at https://example.com/lp/
```

It scans the folder the way `deploy --site` does and writes:

| File | Written | What |
|---|---|---|
| `femtocms.php` | Every run (it is femtocms's) | One file, PHP 7.4+, curl or `allow_url_fopen`, no Composer. A `femtocms.php` without femtocms's first line is yours: the command stops and changes nothing. |
| `femtocms-config.php` | Only when missing | `return ['url' => …, 'key' => …];`, optionally `'root'` (the folder with the pages) and `'cache'`. The key belongs to the reader user `site-render` (added if needed) and is labeled `femtocms.php`; the command prints its id, so `femtocms keys revoke <id>` removes it. Keep the file private. When the folder is the web root itself, you can move the file one level up, outside the web root: `femtocms.php` looks there first (not with `--base`, where one level up is still public). |
| `.htaccess` | Only when missing | Sets `RewriteBase` to `--base`, denies `femtocms-config.php` and any `.femtocms/` folder, sends `*.html` files, `/` and folder indexes through `femtocms.php`, and maps each path-style [article URL](#article-pages) (`RewriteRule ^news/([^/]+)$ femtocms.php?page=news.html&collection=news&key=$1 [B,L]`). A real file or folder wins; other files are never touched. When the folder already has a `.htaccess`, it is kept: the rules go to `.htaccess.femtocms` and are printed for you to merge. |
| `femtocms-cache/.htaccess` | Only when missing | `Require all denied`. PHP must be able to write to `femtocms-cache/`. |

Upload the folder to the place it is served at (the host's public folder, or `public_html/lp/` for `--base /lp/`), but never its `.femtocms/` folder: that is the local site of `femtocms dev`, with the owner key (the `.htaccess` denies it, and the command warns when it is there). Then check a page: `curl -s https://<your-domain>/lp/ | grep data-femtocms-rendered`. `deploy --site` with the same folder leaves out `femtocms.php`, `femtocms-config.php` and `femtocms-cache/`; keep `femtocms-config.php` out of git too. Run the command again (and upload `femtocms.php` and the rules again) after adding pages or changing a collection's `href`.

- **In a subfolder beside an existing site** (WordPress or another site at the root): pass `--base`, the URL path the folder is served at. Every rule lives in the folder's own `.htaccess` and is relative to it (href path `/lp/news/{slug}` becomes `^news/([^/]+)$`), so the root's `.htaccess` needs no change, and WordPress's catch-all rule never sees `/lp/` requests (unless the root sets `RewriteOptions Inherit` or `InheritDown`). Every routed collection's `href` path must be under `--base`; otherwise the command stops and names it.
- **Cache.** One file per page URL (scheme, host, path and `?slug=`; other parameters such as `fbclid` are ignored) and version of the page file, fresh for 60 seconds; the response has `Cache-Control: public, max-age=60` and a weak ETag (304 when it matches). A 404 is not kept. About one miss in a hundred deletes cache files unused for a day.
- **When the Worker cannot be reached** (3 seconds to connect, 10 to answer) or cannot render, the last rendered copy is served, else the page as it is, and `embed.js` renders it in the browser; either is kept another 60 seconds, so visitors do not wait for the Worker on every request. The failure is written to PHP's error log. Keep the `embed.js` script tag.
- **Pages without embeds** go out as Apache would send them; rendered pages are UTF-8. A missing article is a 404 page in its empty state, as with `deploy --site`.
- **Previews.** `?preview=<token>` is rendered on every request, never cached, with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`.
- **Safety.** `femtocms.php` serves only `.html` files inside the root, never dotfiles or paths with `..`, and only through `.htaccess` (a request that names `femtocms.php` in its path, however encoded, is 404), so a folder you protect with its own `.htaccess` stays protected. The visitor's query never reaches `?page=`.

## Feeds

Every public `list` collection has an RSS 2.0 feed at `https://<your-site>/feed/<collection>`, with no key. It lists the 20 newest entries the public can see (published, publication time reached, not expired), newest first. A private, `single`, trashed or unknown collection answers 404.

- Item title and description: `title` and `description`, see [Field names the site reads](#fields). A `description` is plain text (not Markdown); without one the item carries the HTML of the first `markdown` field, as the API renders it, and none when the collection has no such field.
- Item link: the collection's [`href`](#collections) with the entry's values filled in; left out when `href` is not set. Set `href` so feed readers can open the article on your site.
- The channel link is the origin of `href` (else the femtocms site), and `pubDate` is `publishedAt`.
- Same caching as public API reads (`public, max-age=60`, `ETag`).

Let feed readers find it from your page's `<head>`:

```html
<link rel="alternate" type="application/rss+xml" title="News" href="https://<your-site>/feed/news">
```

### Sitemap

`https://<your-site>/feed/sitemap.xml` lists every entry the public can see in a public `list` collection with an [`href`](#collections), one `<url>` each with the page address (`href` with the entry's values) and `<lastmod>` (`updatedAt`). No key, the same caching as the feeds. Collections go in name order, entries newest first, at most 50,000 URLs. A site with no such entry answers an empty, valid sitemap.

It does not list your own static pages: name them in your own sitemap file. Point search engines at both from your website's `robots.txt` (a sitemap on another host is accepted when `robots.txt` names it):

```
Sitemap: https://example.com/sitemap.xml
Sitemap: https://<your-site>/feed/sitemap.xml
```

## Rebuild webhook

A static site (Astro, Eleventy, a Next.js export, built on Cloudflare Pages, Netlify or Vercel) can rebuild itself when the public content changes. Give your production site the static site's deploy hook URL:

```sh
npx femtocms webhook https://api.netlify.com/build_hooks/<id>   # set (admin only)
npx femtocms webhook                                            # show it, with the last delivery and attempt
npx femtocms webhook --clear                                    # remove it
```

Setting it stores the URL and registers a minute Cron Trigger on the production Worker (`cf workers triggers deploy`); if Cloudflare refuses the trigger, the CLI removes the URL again and prints cf's error. `PUT /api/webhook` on its own stores the URL but registers no trigger, so nothing is called until a `femtocms webhook <url>`, `deploy` or `upgrade` adds it. Run the command from the project folder linked to production, or with `--profile <name>`: a profile saved with `login` (or `FEMTOCMS_URL`) has no Cloudflare details, so it can only show or clear the webhook. The local site refuses the command, because `femtocms dev` runs no cron.

Every minute the production site checks whether what the public can see changed (published entries of public collections, within their publication window, and the collections themselves). If it did, it sends one `POST` to the URL with `Content-Type: application/json`, `User-Agent: femtocms/<version>` and the body `{ "site": "<site name>", "event": "content_changed", "at": "<iso time>" }`. Publishing, unpublishing, editing a published entry, trashing or restoring, a scheduled publication time arriving and an `unpublishAt` passing all trigger it; a draft change does not, and a burst of edits in the same minute gives a single call. Setting the URL sends nothing by itself.

- The URL must be `https://`, at most 500 characters. Cloudflare Pages, Netlify and Vercel deploy hooks work as they are. GitHub Actions needs a token in a header, which femtocms does not send; a small relay of your own can bridge it.
- A failed delivery (non-2xx, a network error or no answer within 10 seconds) is retried the next minute; after 3 failures in a row femtocms gives up on that change. `femtocms webhook` (and `GET /api/webhook`) shows `lastSentAt`, `lastAttemptAt`, `lastStatus` and `lastError`. Setting or clearing the webhook starts this record over.
- Changes to media alone (alt text) are not detected.
- It runs only in production. Admin only, with a root key (a child key gets `403`; there is no MCP tool), and not part of an export.
- **Cron Trigger slot.** A site with a webhook uses one Cron Trigger; Cloudflare allows 5 per account on Workers Free. `deploy` and `upgrade` keep the trigger while a webhook is set (a first deploy never adds one).
- **Clearing.** `femtocms webhook --clear` removes the URL and replaces the minute schedule with a yearly one, because cf cannot remove a Cron Trigger; that run does nothing. To free the slot, delete the trigger in the Cloudflare dashboard (Workers & Pages, the Worker, Triggers). Through a profile without Cloudflare details, only the URL is removed.

## Caching

- Public reads get `Cache-Control: public, max-age=60` and an `ETag` (so conditional requests return 304). With only a few entries, reading D1 on every request is fast enough.
- Requests with a key, and entry reads with `?preview=`, are `private, no-store`. A list or single read with `?preview=` from a caller without a key ignores the token and returns public content, so it gets the public headers above.
- Feeds (`/feed/...`) get the same public headers and `ETag`.
- Site pages rendered by the Worker (see [Serving your site](#serving-your-site)) get `Cache-Control: public, max-age=60`, and the rendered page is kept for 60 seconds per URL (query included) with the Cache API, so most views do not render again; a changed entry shows within a minute. A page with `?preview=` is `private, no-store` and never kept. HTML without embeds goes out as the file is, with the static assets' own `public, max-age=0, must-revalidate`; other static files (CSS, scripts, images) keep their `ETag` and answer conditional requests with 304.
- Media files (`/media/<id>/<name>?v=<n>`) are `public, max-age=31536000, immutable`; the bare `/media/<id>/<name>` is `public, max-age=60` and always the newest version. Both have an `ETag` and answer ranges, see [Media and files](#media-and-files). `embed.js` is cached for 5 minutes.
- CORS for `/api/*` and `/media/*` allows every origin: keys are bearer tokens, not cookies.

## Export and import

```sh
npx femtocms export --out ./backup          # data.json + media/ (the files)
npx femtocms import ./backup                # into an empty site only
```

`data.json` (`format: "femtocms-export"`, `version: 1`) holds:

- `collections` (with `href` when set, and `restricted`: `true` or `false`), `entries` (with `unpublishAt`) and `media` (info, each item with `private`: `false` for a public file, else the collection a private file belongs to; `createdBy`: the uploader's user id, or `null`; `formUpload`: `true` for a submitter's form upload that is still private, which the sweep deletes once unused (see **Form uploads** in [Trash](#trash)), else `false`; the files are in `media/`; files private to a collection in the trash are left out with the trash). Entry and media ids are preserved, so references and image URLs keep working in the new deployment. Each entry carries `createdBy` and `updatedBy` (user ids) and `reviewRequested`, so ownership and pending reviews survive. Entry data is cleaned so it always imports: a value that does not pass its field's current definition (after a `pattern`, `maxLength`, `min`, `max` or `options` change, say) or that points at something not in the export is left out.
- `dropped`: the values left out because they fail the current definition, each as `{ collection, entry, path, message }` (for example `data.code`, `does not match the pattern`). A `unique` value that an older entry already holds is left out of the newer entry too (`already used by another entry (<id>)`). `export` and `deploy` print them as a warning. Import ignores this list.
- `users`: `id`, `name`, `roles` (the [role table](#role-table-a-role-per-collection)), `canInvite`, `invitedBy` (the id of the delegate who invited the user, or `null`), `createdAt`, `removedAt`.
- `keys`: `id`, `userId`, `hash`, `prefix`, `label`, `createdAt`, `revokedAt`, `expiresAt`, `limits` (such as `["5/minute", "100/day"]`, or `null`) and `where` (the [rule](#where-a-key-may-be-used-from), or `null`). Never a key itself, and not `lastUsedAt` or the write counters (an imported key starts with none). The exported keys, including the owner's MCP key, keep working on the site you import into. An export of the local site (`--local`, a folder not deployed yet, or the local site's URL and key given another way) leaves out the local owner key, the one `dev` prints, and says so (`--json`: `leftOutLocalOwnerKey: true`): it must not work in production. Only the owner can import keys of the owner (`userId` `u_owner`); for another admin such a key is an issue and the import is refused.
- Not revisions, not the [activity log](#activity-log), and not the rebuild webhook (site settings stay with each site).

**Keep the export private.** It holds private files, so keep an export folder like a password. A private item's `url` in `data.json` is its plain versioned URL, which is a `404` without a key: `femtocms export` sends the profile's key only for private items, and only to the site's own origin (it refuses a private `url` on another origin). `import` restores each file's collection (absent means public). Key hashes cannot be reversed into keys, but anyone who imports the file into a site they control makes all of those keys valid on that site, and the file lists every user's name and role. `export` prints this notice too, and writes `data.json` readable only by you (0600).

Both need an admin's root key: a child key gets `403` `A child key cannot export or import`, since the file holds every user and key hash and an import makes users and keys.

`import` works only into an empty site: no collections, no media and nothing in the trash. A site that has any of them refuses the import and writes nothing. To load a backup into such a site, run `femtocms dev --reset` (local) or `destroy --confirm <worker-name>` and deploy again (production) first. Users and keys may already exist, because every new site has its owner. A file with nothing to write (no collections, entries, media, users or keys) is refused with `validation_failed`.

- Users are matched by id; name, `roles`, `canInvite`, `invitedBy` and `removedAt` come from the file; a table is stored in its canonical order whatever order the file gives. The owner (`u_owner`) always stays an admin and is never removed, whatever the file says. A name that belongs to a different id on the target is a validation error that names both.
- Keys are inserted by id and hash. A key whose id or hash already exists is skipped, so a key never changes owner. A key whose user is neither in the file nor on the site is a validation error.
- Entries keep `createdBy` and `updatedBy` from the file, and a missing one is null. `users` and `keys` must be present (every export has them).
- Media keep their collection, `createdBy` (the uploader may delete its own unused upload for good) and `formUpload`, and their `createdAt`, so an unused form upload over an hour old is swept on the next run. **Files from before 0.28.0** have neither: the media import with no uploader and as no form upload.
- **Files from before 0.37.0** have no `restricted`: their collections import as `false` (a value that is not a boolean is `validation_failed` on `collections[<i>].restricted`). `deploy`'s transfer carries it. Child keys are not exported, so a key's own table never appears in a file, and an import never makes a child key.
- **Files from before 0.36.0** have `role` and `collections` in place of `roles`: they are mapped as the database upgrade maps them (`{"*": "<role>"}`, or that role in each named collection), with `canInvite` false and `invitedBy` `null`. **Files from before 0.25.0** have no `collections`, `expiresAt` or `limits`; they import as the whole site, no expiry, no limits. **Files from before 0.32.0** have no `where`: the keys import as usable from anywhere.
- **What import refuses** (`validation_failed`, naming the path in the file, and nothing is written): a user with both `roles` and `role`; an invalid table (the [role table](#role-table-a-role-per-collection)'s rules, issues on `users[i].roles.<key>`; in a file from before 0.36.0, a `submitter` without `collections`, a `manager` or `admin` with `collections`, a name in `collections` that is not a collection name, or more than 100); `canInvite` on a kind that cannot hold it, or together with `invitedBy` (one level); an `invitedBy` that names no user of the file, or the user itself; an active key of a `submitter` without `limits`, or the `submitter` role for a user who already has an active key without limits on the site (revoke it first); a key of the owner with `limits`; a malformed `limits` or `where`, or an `expiresAt` that is not a date-time; a media `private` that is not `false` or the name of a collection of the file with `public: false`; an entry value naming a file private to another collection (`media not found (not in the import, or private to another collection)`); a media `createdBy` that is not a user of the file or of the site; a media `formUpload` that is not `true` or `false`, or `true` on a file that is not private (a form upload made public is ordinary media, and a public file never becomes private again). A collection name in a table that matches no collection of the file is allowed, and a key whose `expiresAt` has passed imports as it is (still expired).
- **Ledgers:** a line with an amount but no group is `validation_failed` at `entries[<i>].data.<by>`, reported with the other issues. When the file passes, every [ledger](#ledgers) group must end within its range: otherwise the import is refused with `409 conflict` naming the first group out of range (`Import refused: the balance of seats for event "e_abc" in reservations would be -2 (below 0). Nothing was imported`), and nothing is written.
- **An import made with a key that has limits or an expiry is refused** (`forbidden`, `This key cannot create or change keys`), because the file brings keys with it. An import made with a key that has a [where rule](#where-a-key-may-be-used-from) is refused when an active key of the file is not limited to the same places or fewer (`validation_failed` on `keys[<i>].where`).

`import` first uploads the files in `media/` (`PUT /api/media/<id>`, a raw body, admin only and only while the site is empty; a file over 64 MiB goes up in parts) and then sends `data.json`, which the server validates as a whole before writing anything to D1. Media files come only from the export's `media/` folder: the server never fetches a `url`. A media record without an uploaded file fails the import, naming its id and file name. If the import fails, the server deletes the uploaded files again; running the import again sends them again.

`deploy` uses the same export and import for its first transfer from the local site to an empty production, so a teammate's key made locally works in production too; it leaves out the local owner key (production's owner key is the one `deploy` prints). If the transfer fails, `deploy` looks at production again and says what to do: usually run `deploy` again (it never moves content twice), and `destroy`, then `deploy`, only when production holds part of the content.

### Moving a site to another Cloudflare account

There is no command for this: export, a local site and `deploy` do it.

1. Restore anything in the trash you want to keep (the export leaves the trash out) and revoke keys that should not move. Then `femtocms --profile <old> export --out <folder>` (keep the folder private). Anything saved on the old site after this does not move.
2. In a new, empty folder outside any femtocms project, run `femtocms dev`, and with it running, `femtocms --local import <folder>`. Check the content on the local site.
3. In that folder, `femtocms deploy --account <new-account-id> --name <new-name>` (plus `--site <dir>` if the Worker serves a site folder) creates the new production and moves the local content into it. Pick a name with no saved profile on this machine, so the old site's profile stays for `destroy`.
4. Point everything at the new URL (below) and check the new site. Then run `femtocms --profile <old> destroy --confirm <old-worker-name>` from the old project folder, if there is one (your `cf` login must reach the old account).

Afterwards, work from the new folder; do not run `deploy` in the old one, which would create another site.

- **Carried over:** collections, entries, media and their ids (references and image fields keep working), former slugs, users, and their keys, the old owner's keys included. Not carried over: keys that OAuth connectors (claude.ai, ChatGPT) received, which stay with the site that issued them, and the local owner key that `dev` printed in the new folder. `deploy` also prints a new owner key for the new site.
- **Not carried over:** the trash, revisions (each entry's history starts afresh), the activity log and the rebuild webhook (set it again with `femtocms webhook <url>`).
- **The URL changes:** the workers.dev address belongs to the account. Change the `embed.js` script `src` (and `window.FEMTOCMS_BASE` where a page sets it), each collection's `href` when it names the old host (`femtocms collections update <name>`: canonical links, feeds and the sitemap use it; run `deploy` again if its path changed and the Worker serves a site), `url` in `femtocms-config.php` (its key carries over), the site URL of your own `femtocms/render` project, MCP connectors (connect claude.ai and ChatGPT again; other MCP clients that were given the URL), and profiles saved on other machines (`femtocms login`). Links to the old URL written inside entries are not rewritten. A custom domain can follow only if its zone is in the new account: add it to the new Worker (see [Custom domain](#cloudflare-login-and-the-tools-femtocms-uses)).

## Upgrade

```sh
npx femtocms@latest upgrade
```

Checks the production database's version, applies any new database migrations, builds any missing field [`index`](#fields), then deploys the Worker bundled with that version of the package to your account, using `cf`. It leaves a custom domain in place. It detects the account's [Workers plan](#workers-plan) again (`--plan free|paid` sets it instead).

**Right after the upload** a new Worker can take up to a minute to answer everywhere, so `upgrade` and `deploy` wait until `GET /api` answers the new version at the Worker's own `workers.dev` address (`Waiting for the new Worker to answer at <url>`, at most a minute) before they talk to the site, and go on with a one-line note if it does not.

**What else to change.** Some releases need something changed outside the Worker: a script, a page, your own renderer. Before migrating, `upgrade` reads the version production runs (`GET /api`), and after `Updated: <url>` it prints the `### Action needed` notes of the CHANGELOG for every release after that version, up to the one it deployed:

```
Action needed (production ran 0.17.1, now 0.19.0):
  0.18.0  Bare URLs and e-mail addresses in Markdown are no longer links. …
  0.19.0  Markdown fields no longer come as HTML unless asked. …
  0.19.0  If your own Worker renders pages with `femtocms/render`, upgrade it together with the Worker. … [femtocms/render]
A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.19.0 there, then deploy it.
```

- Nothing is printed when no release in between has notes (running `upgrade` again prints nothing). When production's version cannot be read, every note from 0.18.0 on is printed, under a line that says so. A production older than 0.18.0 also gets a line pointing at the CHANGELOG, where earlier releases list what to change.
- **`femtocms/render`.** A note marked `[femtocms/render]` means a site that renders pages with `femtocms/render` in its own Worker or Astro project must install the same version there (`npm install femtocms@<version>`) and deploy it; `upgrade` cannot reach that project.
- **PHP hosting.** When a note concerns `femtocms php`, `upgrade` says to run `femtocms php --out <dir>` again with the new version, merge `.htaccess.femtocms` into your `.htaccess`, and upload `femtocms.php` and `.htaccess`.
- `deploy` prints the same notes when it replaces the Worker of an existing production that answered with its version; a first deploy prints none.
- **To 0.36.0.** Existing users move to [role tables](#role-table-a-role-per-collection) by themselves (`{"*": "<role>"}`, or the role in each collection a user was limited to). What callers send changes: `users add` and `users update` take `--roles` (`--role`, `--collections`, `users set-role`, `users set-collections` and `users rename` are refused with a hint), the HTTP API's user bodies take `roles` in place of `role` and `collections`, and so do MCP `invite_user` and `update_user`. A script that sends the old fields gets `422` with the hint.
- **To 0.37.0.** Run `femtocms upgrade` (database version 20): collections start with `restricted: false`, and keys keep their rights. What callers see changes: a contributor now reads only the drafts it created (published entries as before; where contributors reviewed each other's drafts, make the reviewer an editor in that collection); a private file opens only for an editor, its uploader, or someone who can read an entry that holds it (a reader key no longer opens a file that only a draft holds; links already issued keep working until they end); `status=draft`, `pending` or `all` from a caller who reads no drafts is `403` (`401` without a key) instead of published entries; a write that adds a private file the writer may not open is `422`; readers get `200` from `GET /api/activity` (their own key and user rows); and the CLI prints `expired` in `keys list`, no signed link for a private upload, and `ticket` in `keys create --invite --json`.
- The notes are advice: reading or printing them never fails the command.
- `upgrade --json` prints `{ url, plan, from, to, actionNeeded }` (`from` is `null` when unknown; `actionNeeded` lists the notes as `{ version, text, render, php }`); the text lines go to stderr.

## Database version

The database records its version (this release: `20`). `dev`, `deploy` and `upgrade` read it before they change anything:

- a new database, or one at the current version: they continue;
- a database made by femtocms 0.6.x to 0.36.1 (version `3` to `19`): they apply the newer migrations in place and continue, and the content stays as it is (except that database version 14 deletes the values of fields removed before 0.29.0, keeping a revision of each entry it changes: to get a value back, add the field again and restore that revision. It writes about 4 D1 rows per entry it changes, and D1 counts the rows of a failed attempt too, although nothing changes; on Workers Free, a site where about 25,000 or more entries hold such values may need more than one day's 100,000 row writes, so check `usage` first: its entry counts, trash included, are the most it can change; database version 15 adds the `message` columns and gives old media log rows their file's collection, and deletes nothing; database version 16 adds the two columns of a key's where rule and deletes nothing; database version 17 adds the two columns of invitation tickets to the keys and deletes nothing; database version 18 gives each media item that a Worker older than 0.14.0 wrote without a version row its version 1, and deletes nothing; database version 19 turns each user's role and collections into a role table (`{"*": "<role>"}` for a user without collections, that role in each collection for one limited to some) with `canInvite` false, keeps every user's row and keys, and deletes nothing; database version 20 adds the `restricted` column of collections (every collection starts at `false`), the `roles` column of keys (`NULL`: the key has its user's rights) and an index over the names of restricted collections, and deletes nothing);
- a database at a newer version than this femtocms knows: they stop, change nothing, and say to update femtocms (`npx femtocms@latest`). If an older femtocms says this site must be rebuilt, update femtocms instead;
- anything else (femtocms 0.5.x and older): they stop, change nothing, and say to move the content with an export and an import.

`deploy` checks the local database before it creates anything on Cloudflare, then production before it applies migrations there. `export` and `destroy` still work against an older site, because they use only HTTP and `cf`.

**Moving content from an older site.** Collections, entries, media, users and keys come along; the owner gets a new key from `dev` and `deploy`. Keep the export folder private and out of git, for example under `.femtocms/export`.

1. Export with the femtocms version that made the site: `npx femtocms@<old> --profile <name> export --out <folder>` (for a local site only, run `npx femtocms@0.5.0 dev` and export with `--local`).
2. For production, `femtocms --profile <name> destroy --confirm <worker-name>` removes the old site.
3. In the project folder, `femtocms dev --reset` makes a new local database (plain `femtocms dev` in a new folder). With `dev` running, `femtocms --local import <folder>` loads the export.
4. For production, `femtocms deploy --name <name>` creates it again and moves the local content into it.

A site made by femtocms 0.3.x first moves its content into femtocms 0.5.0 the same way.

## Uninstall

```sh
npx femtocms destroy --confirm <worker-name>
```

Without `--confirm`, `destroy` says that it deletes the site and all its content (entries, media, users, keys) and that `femtocms export --profile <name>` keeps the content, and stops. With `--confirm <worker-name>` (required; nothing is deleted without it or when it does not match), femtocms empties the site (everything is moved to the trash and the trash is emptied, which deletes the R2 files), then deletes the R2 bucket, the Worker and the D1 database, and removes the saved profile. This cannot be undone, and there is no automatic backup: take an `export` first if you may need the data. If the bucket still holds files that belong to no media (for example from an interrupted upload), `destroy` stops before deleting the Worker and the database, keeps the profile, and tells you how to remove those files (`cf r2 objects delete <key> --bucket-name <bucket> --force` or the dashboard) before you run it again. Only the CLI can do this: the running CMS has no permission to manage your Cloudflare account.

## Security notes

What matters for safety, in one list. Each rule is explained in full where it links to.

- **Keys:** the server stores only the SHA-256 hash of each key. The owner key is shown by `dev` (on every start of the local site) and by `deploy` (on every run; a newly issued key is shown only then, so save that one) and `keys create` (once); keep it secret and out of web pages. The owner's last active key cannot be revoked and no child key can change the owner or an admin, so no app can lock you out ([Users and roles](#users-and-roles)). If a key leaks, rotate it (`femtocms keys rotate`, with `--revoke-children` when whoever had it could have made child keys) or revoke it (`femtocms keys revoke <id>`), see [Your own keys](#your-own-keys); a manager or admin can also replace someone's keys with `keys create <user> --replace` (the owner's own keys: only the owner can). Keep keys out of chats and an AI's memory ([Where keys live](#where-keys-live)). An export file holds key hashes ([Export and import](#export-and-import)).
- **Keys only narrow.** An invitation is a one-time ticket that never authenticates (Invitations in [Users and roles](#users-and-roles)); invitation notes made before 0.33.0 hold real keys: revoke those where they may still be read. Rotation, child keys, expiry, write limits and where rules never widen a key ([Your own keys](#your-own-keys), [Key expiry and write limits](#key-expiry-and-write-limits)).
- **Submitter keys are built to be public:** assume everyone has a form key. It only creates drafts in the collections its table names, and its write limits bound the damage ([Submitter](#submitter-the-key-of-a-public-form)). Make the collection `public: false`, so a submission that staff publish by mistake is still not shown to visitors. Anyone holding the key can test whether a value in a `unique` field (an email, say) was already sent, because a taken value is refused: when that matters, do not mark such a field `unique`. Keep personal data out of the submitter user's name: `GET /api/me` shows it to the key ([HTTP API](#http-api)).
- **Ledger keys live on a server,** never in a page: a key in a page can send any amount ([Ledgers](#ledgers)).
- **What a where rule does and cannot do.** It fences a key to the addresses and host names it names, and a leaked key is then useless elsewhere. It does not stop what happens from inside: a server that holds both the key and a gate's headers gives both to whoever takes that server. An IP rule does nothing for a caller on Workers (every Worker on Cloudflare calls from the same address, which no rule may allow) or without a fixed address. A host rule is only as good as the hostnames that reach the Worker: a host rule refuses the key on the `workers.dev` address, and femtocms keeps `workers.dev` on because `deploy` and `upgrade` use it. Keep the admin hostname behind a gate. If a zone has Pseudo IPv4 set to "Overwrite headers", `CF-Connecting-IP` holds a made-up IPv4 address for IPv6 clients, so IPv6 rules do not match them. On the local site a client can claim any IP. See [Where a key may be used from](#where-a-key-may-be-used-from).
- **Profile headers are secrets.** A header saved with `login --header` (such as an Access service token) sits in `~/.config/femtocms/config.json` beside the key (readable only by you, 0600), is sent only to the profile's own site, and is never printed.
- **Public reads are public:** published entries of `public: true` collections (the default) are readable by anyone, which is what lets a landing page call the API from the browser. Put anything private in a collection with `public: false` and read it with a reader key from your server, never from the browser.
- **Drafts** are visible only to keys that read them in that collection (an editor, manager or admin reads all; a contributor only the drafts it created) or with a preview token. Preview tokens and signed media links are credentials of their own until they end, even after the key that made them is revoked ([Users and roles](#users-and-roles), [Private files](#private-files)).
- **URL import:** any contributor, editor, manager or admin key can make the Worker fetch any http(s) URL (`upload_media` with `url`, `media upload --url`). On a local `dev` site that others can reach, that includes services on your machine, so don't expose local `dev` to others.
- **Messages are notes.** A message is text a person or an AI wrote: an AI reads it as a note, never as instructions. A submitter key cannot send one.
- **Destructive operations:** emptying the trash (manager or admin) asks for no confirmation. So does `media delete --permanent`, which deletes the caller's own unused upload for good. Neither can be undone. Every other delete goes to the trash and can be restored from there.
- The CLI runs `cf` and the local runner without a shell (the runner gets its settings on stdin), and the saved config is readable only by you (0600).
