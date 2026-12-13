# femtocms 0.11.0: entry values in nested lists, and an entries sitemap

Date: 2026-12-13. Status: approved direction; this document is the design.

## Intent

Since 0.9.0 (Cloudflare) and 0.10.0 (PHP), article pages arrive rendered on the server. What the server renders is the
embed markup and nothing else, so anything a page builds with its own JavaScript is missing from the HTML that search
engines, AI crawlers and link previews see.

The owner's rule for this release: **add only what an AI cannot reproduce without it.** If an AI can do something with the
markup and files it already writes, femtocms does not add it.

Two gaps pass that rule:

1. **Article pages cannot show other entries chosen relative to the article**: previous / next, related entries in the
   same category, other entries by the same author. A list embed's `data-filter` is fixed text, so it cannot say "older
   than this article". Doing it in page JavaScript works in the browser only, not in server-rendered HTML.
   (0.3 had built-in `data-prevnext`; 0.4.0 removed it as client-side work, and 0.6.0 removed the cursors behind it.
   Server rendering changed that judgement.)
2. **A sitemap of the entries.** Entries are added without the AI, so a sitemap file the AI writes goes stale. Only
   femtocms can keep one current.

## Goals

- A list embed inside an entry embed's template may use the entry's values in `data-filter`, as `{field}` placeholders.
  Previous / next, related and same-author lists are then markup an AI composes, with full control of the look.
- The same result from all three renderers: the Worker's site serving and `POST /api/render` (so PHP), `femtocms/render`,
  and embed.js in the browser.
- `GET /feed/sitemap.xml`: every public entry that has a page (`href`), always current.

## Non-goals

- No dedicated previous / next feature: no `prev`/`next` in API responses, no `data-prevnext` attribute.
- No JSON-LD or other structured data. An AI writes microdata (`itemscope`, `itemprop="headline"`) in its templates
  with today's markup.
- The sitemap does not list the site's own static pages. They change only when the AI changes them, so the AI writes
  them in its own sitemap file. robots.txt can name several sitemaps.
- No placeholders anywhere other than a nested list's `data-filter` (not in `data-sort`, `data-limit` or a top-level list).

## Anti-goals

- A page without placeholders renders exactly as it does today.
- A placeholder that has no value must never widen a list to "all entries".
- No new kept path on a served site (the owner's own `/sitemap.xml` and `/robots.txt` stay theirs).

## Approaches considered

Article-relative lists:

- **A. `prev`/`next` in the single-entry response.** It is narrow: it covers previous / next only, and related or
  same-author lists would each need another feature. Rejected.
- **B. Entry values in a nested list's `data-filter` (chosen).** One general rule, built from parts that already exist
  (list embeds, filters and operators, sort, limit, templates). It covers previous / next, category-scoped
  previous / next, related and same-author lists.
- **C. Leave it to page JavaScript.** It does not appear in server-rendered HTML. This is the reason for the release.
  Rejected.

Sitemap:

- **A. `GET /feed/sitemap.xml` on the Worker, entries only (chosen).** `/feed/` is already femtocms's path on a served
  site. A collection name cannot contain a dot, so `sitemap.xml` cannot collide with `/feed/<collection>`.
- **B. `GET /sitemap.xml`.** It collides with the owner's own file on a served site. Rejected.
- **C. Include the site's pages.** The Worker would need the page list at runtime. Those pages are also what the AI can
  list itself. Rejected.

## Design

### 1. Entry values in nested lists

**Where.** A list embed (`data-femtocms`) that sits in the template of an entry embed (`data-femtocms-entry`), and so ends
up inside the rendered entry. Its `data-filter` values may contain `{name}` placeholders with the same names `data-href`
accepts: `slug`, `id`, `publishedAt`, the other entry properties, top-level fields, and dotted paths into expanded
references.

```html
<div data-femtocms-entry="news">
  <template>
    <article>
      <h1 data-field="title"></h1>
      <div data-field="body"></div>
    </article>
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

**Order.** An entry renders first. Then every list inside it renders with that entry as its context. Lists elsewhere on
the page render as today. A nested list without placeholders also renders, as a plain list.

**Substitution.** The filter is split into its parts (`&`) and each part into name and value (`=`) first. Only then are
placeholders in the value replaced, so an entry value holding `&` or `=` cannot change the filter's structure.

- A string or number value is used as it is.
- An array of strings and numbers is joined with `,`, for the `in` operator.
- The request's normal URL encoding applies.
- A part whose name holds a placeholder is ignored with a warning, like any malformed part today.

**Missing values.** If any placeholder in the filter has no value (missing, `null`, empty string, empty array, an object),
the list makes no request and shows its empty state (`data-empty`, or nothing). Examples: a draft preview has no
`publishedAt`, and an entry may have no category.

**Outside an entry.** A list with placeholders in `data-filter` that is not inside a rendered entry warns once ("filter
placeholders need an entry embed around the list") and shows its empty state without a request.

**Already rendered.** A nested list the server rendered carries `data-femtocms-rendered` like any other, and embed.js
leaves it alone.

**Load more.** "Load more" on a nested list (`data-pager="more"`) must keep the entry's values, in the browser and after
a server render. How the resolved filter is carried is the builder's choice; it must not depend on parsing the resolved
values back out of `data-filter` text.

**Ties.** Previous / next by `publishedAt[lt]` / `[gt]` skips entries with exactly the same publish time. This is
documented, not handled.

**Cost.** Each nested list is one more public list request (cached like any list). A page without nested lists makes no
extra request.

### 2. `GET /feed/sitemap.xml`

- One sitemaps.org `<urlset>` for every **public `list` collection with an `href`**. Each entry the public can see gets
  one `<url>`, with `<loc>` from `expandHref(href, entry)` and `<lastmod>` from the entry's `updatedAt`.
- Single, private and trashed collections are left out, and so are collections without `href`. Expired, scheduled and
  draft entries are left out by the same public visibility as the feed.
- At most 50,000 URLs, the sitemaps.org limit, newest first. Beyond that the newest 50,000 are listed. This is
  documented, and there is no sitemap index.
- No site, or no collection with `href`: an empty `<urlset>` with 200. It is valid, so robots.txt can point at it before
  the first article exists.
- `Content-Type: application/xml; charset=utf-8`, with the same public caching and ETag handling as `/feed/<collection>`.
- XML escaping as in `feed.ts`. Share the helper rather than copy it.
- On a served site, `/feed/` is already routed to the Worker, so nothing changes in the kept paths or `run_worker_first`.
- Docs: robots.txt gets `Sitemap: https://<femtocms-site>/feed/sitemap.xml`. Google accepts a sitemap on another host
  when robots.txt names it, which covers PHP hosts and other static hosts. On a served site the owner's own robots.txt
  says the same with the site's host.

### 3. Docs and AI guidance

- docs/reference.md: the placeholder rule for nested lists, with the previous / next and related examples; the ties
  note; the sitemap endpoint and the robots.txt line.
- `femtocms guide news`: the article page HTML includes previous / next links built this way and still passes
  `femtocms check`.
- MCP instructions: one line each for nested lists and the sitemap.
- `femtocms check`: a nested list with placeholders is not flagged. A list with placeholders that is not inside an entry
  template gets the same warning as the renderer.
- CHANGELOG 0.11.0.

## Constraints

- No schema change, no migration, no new dependency, no new binding.
- embed.js grows as little as possible. Report its size before and after.
- Shared fixtures run the same nested-list pages through the server renderer and embed.js, and must give the same output.
- Reserved collection names do not change: collection names match `^[a-z][a-z0-9-]{0,39}$`, so none can be `sitemap.xml`.

## Left to the builder

- How the resolved filter is carried for "Load more".
- How `listEntryRecords` is paged to reach 50,000 sitemap URLs within the Worker's limits (D1 reads stay one query per
  collection page).
- Whether the entry context is passed as an argument to the list renderer or attached to the element.
- Test layout, following the existing worker, render-fixture and CLI test files.

## Calls made in this document (owner to check)

- The sitemap lives at `/feed/sitemap.xml`, not `/sitemap.xml`, to keep the owner's site paths free.
- The sitemap is entries only. Static pages go in the AI's own sitemap file.
- A missing placeholder value means an empty list, never an unfiltered one.
- Placeholders work only in a nested list's `data-filter`.
- Same-time ties are documented, not handled.
