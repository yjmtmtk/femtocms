# 0.24.0: five gaps from walking through real site uses

Approved by the owner on 2026-12-18 ("オススメでGO"). Source: a walk-through of 12 site types (news, blog, catalog,
events, jobs, shop, staff/FAQ, portfolio, multilingual, podcast, docs, landing page), report kept in the session
scratchpad (gapcheck-report.md). The `json` field type stays: it is the escape hatch for unusual data.

Deferred until a real request: feed `<enclosure>` (podcasts), per-entry hreflang (multilingual).

## 1. Bug: a single collection's embed takes the page's `?slug=`

On a page opened with `?slug=` (and on server-rendered routes), a `data-femtocms-entry` embed of a `single`
collection (shop info in a header or footer) uses the page's slug as its key. It renders empty, and when it comes
before the article in a server-rendered page the page answers 404 without head tags. Places:
worker/src/render/document.js (~line 76) and the browser embed (embed.browser.js ~line 119).

Rule: a single collection's embed never takes a key from the page (neither `?slug=` nor the route). `data-slug`
on the element still applies if given. A single collection is known from the collection definition the renderer
already has, or, if the renderer does not have kinds at that point, from the element (decide the smallest correct
way; the browser embed and the server renderer must agree). Tests in both paths, including the 404 case.

## 2. A field's value as a whole link: `data-href="{url}"`

Today every placeholder value in `data-href` is URL-encoded, so `data-href="{url}"` becomes `https%3A%2F%2F…`.

Rule: when the whole attribute is exactly one placeholder (`{name}`, optional surrounding whitespace), the value is
used as is (not encoded), then passes the existing `safeHref` check (only relative URLs and http(s); control
characters stripped). Placeholders inside a larger template stay encoded as today. `{slug}` alone keeps its
fallback to the id. Same rule in the browser embed, the server renderer and femtocms.php. No new attribute (no
`data-src`): an iframe can be built by the site's own script, and keeping one rule is smaller.

## 3. Filtering on a multi-reference field

Today `filter[tags][contains]=…` on a `reference` field with `multiple: true` is refused, and `eq` silently returns
nothing.

Rule: a multiple reference filters like a multiple select: `contains` (the list holds this id) works; `eq`, `ne`
and other operators that cannot mean anything on a list are refused with a validation error that names
`contains`. Check what multiple select accepts today and match it exactly (including `in` if select supports it).
Works in the API, MCP list_entries, embeds (`data-filter`), and the PHP renderer. Field indexes (0.23.0) are not
needed for this.

## 4. `now` in date filters

Rule: for date/datetime fields and the built-ins `publishedAt`, `createdAt`, `updatedAt`, `unpublishAt`, a filter
value of exactly `now` means the request's current time (ISO 8601), so `filter[startsAt][gte]=now` lists upcoming
events. Only for comparison operators on date values; `now` on a non-date field stays a plain string (or is refused
if the field type would refuse it anyway). Embeds and server render pass it through unchanged; the API resolves it.
Public list caching (60 s) is acceptable; say so in the reference.

## 5. Markdown inside a list is refused at definition

A `markdown` field nested inside a `list` field is accepted today but never rendered to HTML. Rule: the collection
definition refuses it (validation_failed at the field path, hint: use a text field, or a top-level markdown field).
Existing collections that already have one: `upgrade`/deploy must not break; check how other definition rules
treat existing definitions (warn rather than fail) and follow that. Fix the reference example that builds a FAQ
with markdown inside a list.

## Docs

Reference sections for each; CHANGELOG 0.24.0 with an "Action needed" note for 5 if existing definitions are
affected, and for 3 if a site relied on `eq` returning nothing (it returned nothing, so no data changes).
