# femtocms 0.19.0: AI-misreading check (appendix to the read/write design)

Date: 2026-12-16. This file keeps two scratch files so they survive. They were written while this work was still called 0.18.0, so they say "0.18.0".

- **Part 1, rules.md:** a draft of the user-facing rules for reading and writing entries.
- **Part 2, answer.md:** a blind read of rules.md by another AI. It had only rules.md. It wrote plans for seven tasks, then listed ambiguities (B1), likely mistakes (B2) and surprises (B3).

The design (2026-12-16-femtocms-0-19-0-read-write-design.md) says how each B point is handled, in "AI-misreading check: how each point is handled". Both parts are kept word for word below; their headings are one level down.

## Part 1: rules.md (as read by the AI)

## femtocms 0.18.0 — reading and writing entries (draft of what the docs and tool descriptions will say)

femtocms is a small headless CMS. A site has collections (e.g. `news`, `products`); each entry has `id` (e_…), `slug`, `status` (`draft` | `published`), dates, and `data` holding the collection's fields. Field types include text, number, select, date, image, file, reference, list, json and **markdown**. You can use it over HTTP (`/api/...` with `Authorization: Bearer <key>`; public collections can be read without a key), over MCP (tools `list_entries`, `get_entry`, `save_entries`, …), or with the CLI (`femtocms entries list|get|create|update|batch …`).

### Reading a list: `GET /api/<collection>`

Parameters (all optional):
- `limit` — how many entries you would like, 1–1000 (default 10). A larger value is lowered to 1000.
- `offset` — where to start (default 0).
- `fields` — comma-separated data fields to return (e.g. `fields=title,price`). Fewer fields make each entry lighter.
- `expand` — reference fields whose entries should be included in place of their ids.
- `html=1` — return Markdown fields as HTML (see below).
- `total=1` — also count every match (`total` in the answer).
- filters and `sort` as documented elsewhere.

Answer: `{ items: [...], hasMore: true|false, nextOffset?: number, limit, offset, total? }`

**The server may return fewer items than `limit`.** Each page is kept small enough to answer quickly; heavy entries (long text, `html=1`, `expand`) mean fewer per page. Fewer items does not mean the list has ended: only `hasMore: false` means that. To read everything:

```js
let offset = 0;
for (;;) {
  const page = await (await fetch(`${base}/api/products?fields=title,price&limit=1000&offset=${offset}`)).json();
  items.push(...page.items);
  if (!page.hasMore) break;
  offset = page.nextOffset;
}
```

### Markdown fields: source by default, HTML only with `html=1`

- **Default:** a Markdown field comes as its Markdown source in `data.<field>`. This is what you read, edit and save back.
- **`html=1`:** a Markdown field comes only as rendered HTML in `html.<field>`; `data.<field>` is left out. Links to this site's media already point at the current file versions. Use this only to display content. Never save HTML into a Markdown field.
- The same applies to `GET /api/<collection>/<id-or-slug>` (one entry).
- The MCP tools always return Markdown source; they have no HTML option.
- The site's page embed (`embed.js`) and the `femtocms/render` library ask for HTML themselves; templates need no change.

### Writing many entries: `POST /api/<collection>/batch`

Body: `{ "items": [ ... ] }`, 1–100 items. Each item:
- names its entry with `id` or `slug`. If `slug` is given and no entry has that slug, **a new entry is created** with it. An item with neither is refused.
- `data` (optional): the fields to change. It is merged into the entry's current data like PATCH: fields you leave out stay as they are; `null` clears a field.
- `status` (optional): `"published"` or `"draft"`.

All or nothing: if any item is invalid or not allowed, **nothing is saved**, and the answer (400 `validation_failed`) lists the problems per item (`items[3].data.price: …`). Fix them and send the whole batch again.

Answer when saved: `{ items: [{ id, slug, result: "created" | "updated" | "unchanged", status }], warnings }`.

Same permissions, validation, revisions and unique checks as single writes. MCP: `save_entries` (up to 100 items). CLI: `femtocms entries batch <collection> --file items.json` (a JSON array of items, any length; the CLI sends them 100 at a time).

### Upgrading

`femtocms upgrade` ends with the "action needed" notes of every release between the version production ran and the new one, e.g. "upgrade femtocms/render together with the Worker".

## Part 2: answer.md (the blind read)

## femtocms 0.18.0 rules.md — blind read (only rules.md was read)

Base = https://cms.example.com, header `Authorization: Bearer <editor key>` on every request unless stated.
Anything marked (GUESS) is not in the text; see Part B.

### Part A — paper plans

#### 1. Read title + price of all ~2,630 products
1. `GET /api/products?fields=title,price&limit=1000&offset=0&total=1`
   (total=1 only on the first request, to cross-check the count at the end.)
2. Append `items`. If `hasMore === true`, request again with `offset=<page.nextOffset>` (never offset+limit, never offset+items.length by my own arithmetic), same `fields` and `limit`. Do not send `total=1` again.
3. Guard: if the new `nextOffset` is not greater than the old offset, abort (avoids an endless loop on an empty page).
4. Done only when a page says `hasMore: false`. Not when `items.length < limit`, not when 2,630 reached. After that, check collected count against first-page `total` and de-duplicate by `id`. If they differ (entries changed during reading), say so. Expect 3 to ~6 requests, since pages may be short.
5. Keep `id` (and slug) of each item. I assume they come with `fields` (GUESS).

#### 2. Raise every price by 3 %, floor to whole yen
1. Read all products exactly as in task 1 but `fields=price` (add `code` if I want a human-readable log). Read EVERYTHING first, write afterwards (paging while writing could reorder/skip entries; default sort is not stated).
2. Save the originals to a local file (id, price). Skip and report items with price null or non-numeric.
3. New price = `Math.floor(price * 103 / 100)` (integer arithmetic, avoids 1.03 float noise).
4. Write in chunks of 100: `POST /api/products/batch`
   `{"items":[{"id":"e_...","data":{"price":1030}}, ... 100 items]}`
   Only `id` and `data.price`. No `status` (keeps drafts as drafts), no other fields.
   ~27 requests (2,630 / 100).
5. Per chunk: 200 with every `result` = `updated` (or `unchanged` for e.g. price 0) means done. On 400 `validation_failed`: nothing was saved in that chunk; read `items[n]...`, fix or exclude that item, resend the chunk. On a timeout/5xx: do NOT blindly resend, first GET those ids and compare with the originals file (a second send is harmless only because I send absolute new values computed from the stored originals, never "current*1.03").
6. Done when all 27 chunks are acknowledged, then verify: re-read all with `fields=price` (full pagination loop) and check each equals the expected value.

#### 3. Fix typo "値下" -> "値下げ" in body of news `spring-sale`
1. `GET /api/news/spring-sale` (no `html=1`) -> Markdown source in `data.body`; note `id`.
2. If 404: stop (do not go on to write; a slug in a write would create a new entry).
3. In the source, replace only occurrences not already followed by "げ": regex `値下(?!げ)`. Look at every occurrence (also 値下がり, 値下し etc.; if there is anything but a plain typo, show the user). Otherwise "値下げ" would become "値下げげ".
4. Save the whole new body: `POST /api/news/batch` `{"items":[{"id":"<id from step 1>","data":{"body":"<entire corrected markdown>"}}]}`. By id, not by slug. No `status`.
5. Done when `result` is `updated` (if `unchanged`, the typo was not there). Optional: GET again and diff against the old text: only the intended characters differ.

#### 4. Web-page script: latest 20 news, full body as formatted text
No key in the browser (public read; if news is not public I must use a server-side proxy, not a key in the page).
```js
const base = 'https://cms.example.com';
async function latest(n = 20) {
  const out = []; let offset = 0;
  for (;;) {
    const r = await fetch(`${base}/api/news?html=1&limit=${n}&sort=-publishedAt&offset=${offset}`); // sort name/syntax and status filter = GUESS
    const page = await r.json();
    out.push(...page.items);
    if (out.length >= n || !page.hasMore) break;   // html=1 pages may be short -> keep going
    offset = page.nextOffset;
  }
  return out.slice(0, n);
}
latest().then(items => {
  document.querySelector('#news').innerHTML = items.map(e =>
    `<article><h2>${esc(e.data.title)}</h2><div>${e.html.body}</div></article>`).join('');
});
```
Body comes from `item.html.body` (with `html=1`, `data.body` is absent). Title is plain text, so it is escaped by `esc()` (my helper). Never write `data.body` as HTML. Done when 20 items collected or `hasMore:false`.

#### 5. Create 3 new products, publish at once, one duplicate `code`
1. Pick 3 slugs. For each, `GET /api/products/<slug>` must be 404 (otherwise the batch would UPDATE that existing product). Also fetch existing codes (`GET /api/products?fields=code&limit=1000`, full loop) and compare the 3 new codes before sending.
2. The duplicate is found now: I would NOT invent a new code. Options: (a) ask the user, (b) create the two good ones and hold back the third and report. Since the request said "all three at once" I would stop and ask, unless the user allowed (b).
3. If the user gives the right code (or I skipped the pre-check), send
   `POST /api/products/batch`
   `{"items":[{"slug":"a","status":"published","data":{"title":"..","code":"A1","price":1000,"body":".."}}, {...b}, {...c}]}`
   `status:"published"` explicitly on each (default on create is not stated).
4. If the server returns 400 `validation_failed` with e.g. `items[2].data.code: ...`: nothing was saved (not even the two valid ones). Fix item 3 as above and resend all three.
5. Done when response has 3 results `created` with `status: published`.

#### 6. Publish the 250 draft news
1. Collect ids first: `GET /api/news?status=draft&fields=title&limit=1000&total=1&offset=0` (the filter syntax is a GUESS; I would check that `total` is about 250 and that every returned item has `status: draft`). Loop with `nextOffset` until `hasMore:false`. Do NOT publish while paging (the draft list shrinks, offset paging would skip entries).
2. Chunk the ids by 100 -> 100 / 100 / 50: `POST /api/news/batch` `{"items":[{"id":"e_..","status":"published"}, ...]}`. No `data`.
3. 400 `validation_failed`: nothing in that chunk saved. Read which `items[n]` failed, remove them, resend the rest, and list the removed ones for the user.
4. Done when 3 acknowledged chunks, and a re-query `GET /api/news?status=draft&total=1&limit=1` shows `total: 0` (or only the ones I reported as failed).

#### 7. MCP only: shorten body of every news entry longer than 2,000 characters
(tool parameters are not documented -> GUESS: same names as HTTP.)
1. `list_entries` {collection:"news", fields:"title,body", limit:1000}, follow `nextOffset` while `hasMore` (if the tool returns them). MCP returns Markdown source, so lengths are of the source.
2. Candidates = items with `data.body.length > 2000`. (Which unit "characters" is is unclear; I would use code points and aim for ~1,700 to be safe.)
3. For each candidate, if I doubt the list shows the full body, `get_entry` to be sure. Then I rewrite the body myself (keep headings, links, image/file URLs; shorten prose).
4. `save_entries` with up to 100 items: `[{id, data:{body:"<shorter markdown>"}}]`. No status, no other fields. All-or-nothing per call; on error fix named items and resend.
5. I cannot count characters reliably as an LLM and have no code tool here. So: after saving, run step 1 again, find any still > 2,000, redo only those. Done when a full re-read finds none above 2,000 and nothing was cut off mid-sentence/mid-link.

---

### Part B — honest report

#### B1. Ambiguities / guesses (quoted)
1. "filters and `sort` as documented elsewhere." I have no filter syntax and no sort syntax. Tasks 4 ("latest") and 6 ("drafts") depend on it. I guessed `sort=-publishedAt`, `status=draft`. Which date field is "latest" (`dates` is never named: created/updated/published)? If an unknown parameter is silently ignored, a wrong guess yields a plausible but wrong list.
2. "`limit` — how many entries you would like, 1–1000 (default 10). A larger value is lowered to 1000." vs batch "1–100 items". Clamping for list, but for batch is >100 clamped, truncated or refused? Not said. Also `limit=0`/negative?
3. "`nextOffset?: number`" is optional. Always present when `hasMore:true`? Is it always `offset + items.length`? The example uses it blindly; an empty page with `hasMore:true` would loop forever (no statement that each page has at least 1 item).
4. "`fields` — comma-separated data fields to return". Are `id`, `slug`, `status`, dates always kept? I assumed yes (needed for task 2/6). With `html=1` and `fields=title`, is `html.body` present or not?
5. Default sort / stability is never stated. Offset paging while entries are created/changed (task 2 writing, task 6 publishing) can skip or repeat. The text does not warn about it.
6. "`id` or `slug`. If `slug` is given and no entry has that slug, **a new entry is created**". A typo in a slug creates a junk entry (task 3); a new product with an existing slug silently updates that product (task 5). What if both `id` and `slug` are given and disagree? What if `id` is unknown? Not said.
7. "merged into the entry's current data like PATCH". Shallow per field, or deep (JSON merge patch) for `json`/`list` fields? A text field sent is replaced whole (not a patch of the text) - I inferred it, not stated.
8. `status` "(optional)". Default when CREATING a new entry with no `status` is not stated (draft?). Does publishing run stricter validation than saving a draft (required fields)?
9. "All or nothing" - per request. For the CLI: "(a JSON array of items, any length; the CLI sends them 100 at a time)" - so the CLI is NOT all-or-nothing as a whole; the text does not say so, and does not say what happens when chunk 7 of 27 fails.
10. "Same permissions ... as single writes." Single-write endpoints are not described anywhere here; I used batch for single edits. Can an editor key publish ("not allowed" is mentioned, not defined)?
11. "public collections can be read without a key". Are drafts returned to a keyed list by default? Does "all ~2,630 products" include drafts? Is the unkeyed list published-only? Unclear.
12. "Links to this site's media already point at the current file versions." Absolute or relative URLs? In a page on another origin a relative URL breaks. Also implies the Markdown SOURCE links may be older versions - unclear if I should keep them untouched when rewriting (task 7).
13. "The site's page embed (`embed.js`) and the `femtocms/render` library ask for HTML themselves; templates need no change." For task 4 this may be the intended way, but no usage is given; I wrote plain fetch.
14. MCP: parameters of `list_entries`/`get_entry`/`save_entries` are not described, nor whether `list_entries` has `hasMore`/`nextOffset`/`limit`/`fields`, nor whether results are truncated. "up to 100 items" is the only fact.
15. "characters" (> 2,000): UTF-16 units, code points, bytes? For Japanese text it matters little with UTF-16 vs code points, a lot for bytes.
16. `expand`: "reference fields whose entries should be included in place of their ids" - not stated that these must never be written back (relevant only for read-modify-write, see mistakes).
17. No statement about rate limits, retries, timeouts, or what to do after a timeout (was the batch applied?).
18. Is `html` XSS-safe (sanitised) for `innerHTML`? Not said.

#### B2. Likely mistakes of another AI (ranked: likelihood x harm)
1. **Stopping at the first short page / not paginating at all** (`items.length < limit`, or forgetting that default is 10). Harm: missed entries, silently (2,630 products -> a part of them repriced, only some news shortened, some drafts left). The text covers it well in one bold sentence, but only inside the "Reading a list" section. Prevent: repeat at the batch/MCP sections and in each tool description: "Always loop until `hasMore` is false; `limit` is a request, not a promise; default is only 10."
2. **Paging with offset while changing the entries that make up the list** (publishing drafts with `status=draft&offset+=100`, or repricing while paging). Harm: half of the entries skipped. Not mentioned at all. Prevent: "If your writes change what a filter or sort matches, first collect all ids, then write; or always re-read from offset 0."
3. **Guessing filter/sort syntax** (`?sort=date_desc`, `?status=draft`, `?filter[status]=draft`) and unknown params being ignored -> wrong "latest" or ALL news treated as drafts. Harm: wrong data shown/wrong entries published. Prevent: put one example of each (`sort=...`, status filter) in this doc and say "unknown parameters are rejected with 400".
4. **Retrying a price change after a timeout/partial run with "current*1.03"** -> price raised twice. Harm: wrong data saved. Prevent: "A request that timed out may have been saved. Compute from values you stored before writing, or re-read before resending." 
5. **Typo/wrong slug in a write creates a new entry** (task 3), or reuse of an existing slug for a "new" product updates the old one (task 5). Prevent: next to "a new entry is created": "To change an existing entry use its `id`. A misspelled slug creates a stray entry; an existing slug overwrites that entry's fields. Check with GET first."
6. **Sending only a text fragment or the whole entry**: (a) `data.body` = just the changed sentence -> body replaced by the fragment (data loss, but revisions exist); (b) read-modify-write of the full entry (`...item.data`), also with `expand` objects or `html` output written back. Prevent: "A field you send replaces that field completely; send only the fields you change; send the entire new text for a text/markdown field; never send `expand`ed or `html` values back."
7. **"Fixing" the duplicate `code` by itself** (appending -2, dropping the item, saving the other two and calling it done). Harm: wrong data, or 2 of 3 published when the user wanted all-or-none. Prevent: "On `validation_failed` nothing is saved. Do not change values yourself; tell the owner which item and field failed."
8. **Creating without `status`** -> three drafts, not published. Prevent: "A new entry is a `draft` unless `status` is given" (or whatever the truth is).
9. **Putting the editor key into the web page script** (task 4). Harm: key leak. Prevent: "Public collections need no key; never put a key in browser code."
10. **Using `data.body` in the page script with `html=1`** (undefined body) or setting Markdown with `innerHTML` unrendered / saving HTML back to Markdown. The doc is explicit (bold); likelihood low. Prevent: example showing `item.html.body`.
11. **Assuming the list in task 4 returns 20 with `html=1`** (heavy entries -> fewer). Covered but easy to forget. Prevent: put the "collect until you have N or `hasMore` false" loop with an N-limited example.
12. **Bulk "all-or-nothing" misread**: sending 250 or 2,630 items in one request (wasted request) or assuming a chunked run is atomic (CLI). Harm: wasted requests / half-applied job. Prevent: "Max 100 per request; each request is atomic, a series of requests is not."
13. **Task 7: LLM miscounts characters, shortens carelessly** (breaks Markdown links/media URLs, still > 2,000, or reports done without re-reading). Also: calling `get_entry` per entry (thousands of calls) when `list_entries` already has the body, or truncation of tool output. Prevent: tool descriptions should return `bodyLength` or support a length filter; and say whether the list result is complete.
14. Floating point `price * 1.03` then floor (e.g. 3-yen errors at exact multiples). Not about the text, but "whole yen" invites it.

#### B3. Contradictory / surprising
- "how many entries you would like" with a hard range "1-1000" and a silent clamp, next to the batch "1-100 items" (looks like a refusal): two policies for out-of-range numbers.
- `nextOffset` is optional in the type yet the sample loop reads it unconditionally.
- "Fewer fields make each entry lighter" and "heavy entries ... mean fewer per page": so `fields=title,price` pages will usually be full, but `html=1` pages short; nothing says how short (a page of 1?).
- "Upgrading" (femtocms upgrade, action-needed notes, `femtocms/render`) is unrelated to reading/writing entries and sits in the middle of this reference; a reader may wonder if the Worker must be upgraded before using `html=1`/batch (it does not say which version has these).
- The title says "draft of what the docs and tool descriptions will say": it is unclear whether the three are the same text (HTTP / MCP / CLI) - MCP and CLI details are almost absent.
- The `slug` in the answer is returned even for items addressed by `id` (fine), but `warnings` has no described shape.
- "`null` clears a field" - what if the field is required or `unique` (e.g. `code`)? Not said.
