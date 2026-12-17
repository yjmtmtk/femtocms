# femtocms 0.19.1: embeds ask only for the fields they show

Date: 2026-12-17. Branch `emb0191` from 0.19.0 (5d19d68).

## Goal

Page embeds (`embed.js` in the browser, `femtocms/render`, `deploy --site` and PHP hosting on the server) share one
renderer, `worker/src/render/core.js`, which builds every API query in `requestSearch`. In 0.19.0 that query always
carries `html=1` and no `fields`, so a title-and-date news list reads every entry's whole `data` and renders every
entry's Markdown body, only to drop it. A list should ask for the fields its markup reads, with `fields=`.

No server change: `fields=` already drops names that are not fields of the collection, and the built-ins always come
(checked below).

## Rules

**Lists** (`data-femtocms`) always send `fields=`, the names sorted (so a request, and the fixtures keyed by it, stay
the same however the template is written):

- **With a `<template>`:** the top-level name of every path the template's own content binds, read from exactly the
  attributes `fill()` reads (the same scan `expandsOf` already does for `expand`):
  - `data-field` (hidden elements included: `fill()` binds them too),
  - `data-if` (without a leading `!`),
  - `data-class` (each space-separated name),
  - `{name}` placeholders in `data-href` and in `data-filter` (a nested list's filter is filled from the entry around it),
  - `data-each` (the list field itself).

  The top-level name of a path is its first segment: `author.name` asks for `author`, which also drives `expand` as
  before. `.` (the scope itself) names nothing. Names inside a `<template data-each>` are not read: `stamp()` fills
  that content with the item as the only scope (`lookup` never falls back to the outer entry), and `querySelectorAll`
  does not enter a template's content. The same holds for a nested list's own `<template>`: its names are that list's.
- **Without a template (built-in rows):** the names in `data-fields` (default `publishedAt,title`), plus the top-level
  names of the `{placeholders}` in the element's `data-href` (the built-in row link is filled from the item).
- Built-in names (`id`, `slug`, `publishedAt`, ...) stay in the set when the markup reads them. The server ignores names
  that are not fields, and the built-ins always come, so `{slug}`'s fallback to `id` keeps working.
- **No data field read at all** (only built-ins, or nothing): `fields=` still goes out with whatever names there are,
  possibly none (`fields=` with an empty value). The server then answers the built-ins only, which is all the markup
  can show. Falling back to every field would silently undo the rule for exactly the lists that need the least.
- `html=1` stays: it renders only the Markdown fields that come, so a hidden or shown Markdown field the template names
  still arrives as HTML.

**Entries** (`data-femtocms-entry`) keep asking for every field, with or without a template or `data-fields`. Decided
against the first draft (which narrowed template entries too) because an entry's answer is read by more than its
markup:

- On a server render, the article (the entry keyed by the URL) fills the page's head tags: `og:title` from `title`,
  `og:image` from the first image field, and `og:description` / `<meta name="description">` from a `description` field,
  else the first Markdown field. The reference documents these as properties of the entry. A template that shows the
  body but not `description` (the official site's column pages do exactly this: `description` is the summary for
  search results and SNS) would lose its meta description and `og:image`, a change no template edit should be needed for.
- `data-document-title` reads `title` whether or not the template shows it.
- It is one entry per element: narrowing it saves at most the rendering of its other Markdown fields.

So the rule stays one sentence: **a list asks for the fields its markup reads; an entry asks for all of itself.**
A list inside an article template is a list: it narrows its own request, and its `{placeholders}` read the article,
which has every field.

## Order of the query

`limit`, `sort`, `offset`, the filters, `fields`, `expand`, `html` (the order the reference lists the parameters in).

## What was checked

- **Server:** `parseListParams` reads `fields` with `csv`, so `fields=` gives `[]`. `presentEntries` keeps only
  `collection.fields` named in it (`shapeEntry`'s `shown`), and the built-ins (`id`, `slug`, `status`, the dates) are
  set outside that filter: they always come. `projectionSql` puts only real field names into the SQL, and `[]` gives
  `json_object()` (an empty object). Expanded references are shaped without the filter (whole entries). Unknown names
  in `fields` are not refused (`assertKnownParams` checks parameter names only). New worker tests pin these.
- **Page scripts:** the embed never hands its data to the page. `window.femtocms` exposes only `refresh` and `more`;
  the rendered DOM is all a page script can read, and that is exactly what the markup binds. So no page loses data it
  showed: no `### Action needed`.
- **"Load more":** the next page is asked with the same request object, so it carries the same `fields`. A list the
  server rendered keeps its template (or its `data-fields` / `data-href` attributes), so the browser computes the same
  `fields` when it picks up "load more".
- **PHP hosting:** `cli/assets/femtocms.php` builds no API query. It posts the page to the Worker's `/api/render`,
  which renders with `coreLoader` and the same `requestSearch`, so it follows the rule with no change.
- **Fixtures:** `spec/render` and the test-dom fixtures are keyed by `requestKey`, so the list keys gain `fields=`.
  Their list answers keep only the fields asked, and both fixture harnesses now fail a list answer whose `data` or
  `html` holds a field the request did not ask for, so a fixture cannot show more than the server would send.
