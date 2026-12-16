# femtocms Markdown WASM spike: pulldown-cmark vs comrak vs marked

Throwaway spike. Nothing was written to the femtocms or femtocms-site repos. Versions: marked 18.4.2, pulldown-cmark 0.13.6 (default features off), comrak 1.4.0 (default features off), rustc 1.96, wasm-opt from npm `binaryen` 132 (installed only in the work dir).

Work dir: `/private/tmp/claude-501/s/072172784103/scratchpad/mdwasm`. Rust source: `rs/src/lib.rs`. Glue: `glue.mjs`. Scripts: `bench.mjs`, `compare.mjs`, `spec-fem.mjs`, `safety.mjs`, `drive.mjs`, `cold.mjs`, `analyze2.mjs`.

## Headline

On real Cloudflare Workers the pulldown-cmark wrapper costs about 1.0 to 1.8 ms CPU per 100 rows of ~0.84 KB Markdown, against about 10 ms for marked (which is already at the 10 ms limit at 100 rows) and about 3 ms for comrak. Recommendation: pulldown-cmark wrapper, 200 rows (300 is borderline; see the end).

## 1. Node speed

Doc: the same 983-byte Japanese doc as bench2.mjs, 1,000 renders, best of 7 (median in brackets). Node on an Apple-silicon Mac.

| renderer | ms per 1,000 renders | relative to marked |
|---|---|---|
| marked (femtocms config) | 58.4 [60.2] | 1.0x |
| pulldown-cmark wrapper | 9.6 [10.0] | 6.1x faster |
| comrak wrapper | 21.3 [21.7] | 2.7x faster |
| md4w (reference, md4c) | 14.0 [14.7] | 4.2x faster |

100 distinct docs x10 gave the same numbers (marked 58.3, pulldown 9.7, comrak 20.8). On the 500 Worker test docs (avg 843 B) Node needs marked 18.7, pulldown 3.1, comrak 7.2 ms per 500 docs.

## 2. WASM size and instantiate (wrapper rules included)

Speed column is the Node 1,000-render time for the 983 B doc.

| build | raw bytes | gzip | Node ms/1000 |
|---|---|---|---|
| pulldown, opt-level 3 + lto | 273,700 | 100,911 | 9.6 |
| pulldown, opt 3 + wasm-opt -O3 (deployed) | 244,429 | 98,473 | 9.7 |
| pulldown, opt-level s | 230,249 | 91,377 | 10.8 |
| pulldown, opt s + wasm-opt | 211,433 | 89,206 | 10.6 |
| pulldown, opt-level z | 195,339 | 81,487 | 15.9 |
| pulldown, opt z + wasm-opt | 178,835 | 79,356 | 14.6 |
| comrak, opt-level 3 + lto | 556,107 | 178,756 | 21.1 |
| comrak, opt 3 + wasm-opt -O3 (deployed) | 493,903 | 175,432 | 20.2 |
| comrak, opt-level s | 469,319 | 157,929 | 23.4 |
| comrak, opt s + wasm-opt | 427,587 | 156,532 | 22.3 |
| comrak, opt-level z | 420,415 | 144,007 | 33.7 |
| comrak, opt z + wasm-opt | 385,681 | 143,100 | 33.2 |

For reference the deployed Worker bundle (both wasm modules plus marked and glue) was 801.6 KiB / 292.6 KiB gzip. A pulldown-only femtocms bundle would add about 100 KB gzip, well under the Free plan's 3 MB limit. (pulldown is 273 KB mainly because of the HTML5 entity and Unicode tables, plus formatting code.)

Cold compile + instantiate in Node (fresh process, 5 runs): pulldown compile 0.37-0.66 ms + instantiate 0.05-0.09 ms; comrak compile 0.57-0.97 ms + instantiate 0.05-0.08 ms. Node compiles lazily so this understates the cost. On Cloudflare the wasm is compiled at upload; the cold-request cost there is in section 4.

## 3. Output parity vs marked (femtocms config)

Normalization: whitespace between tags and self-closing slashes only (plus trailing whitespace of the whole output). Anything else is listed.

### Site content (16 bodies in femtocms-site/content/{news,column})
Both wrappers: 16/16 identical to marked. (The site content has no bare URLs, which is why pulldown also matches.)

### CommonMark spec 0.31.2, pure configs (652 examples)
Pure builds (no GFM, raw HTML on, no URL rules), normalizing whitespace, self-closing slashes and quote entity spelling. Tab placeholder arrows in the `commonmark-spec` package were turned back into tabs.

| renderer | passes |
|---|---|
| marked (gfm: false) | 620 / 652 |
| pulldown-cmark | 652 / 652 |
| comrak | 652 / 652 |

### Spec inputs through the femtocms-config wrappers vs marked (femtocms config)
Measured on the 652 spec inputs. Strict (whitespace between tags and slashes only): pulldown 612 identical, comrak 593 identical. Of the rest, most are whitespace next to a tag, `'` spelled `'` vs `&#39;`, or `<br>` plus newline (not visible in HTML). Full lists with excerpts: `spec-fem.out.txt`. The residual real differences (pulldown 21, comrak 17), where the wrapper follows the CommonMark spec and marked does not:

- Entities: marked leaves `&copy;`, `&nbsp;`, `&HilbertSpace;` as written in text and does not decode them in URLs, titles and code-fence info (`href="/f&amp;ouml;&amp;ouml;"`); both wrappers decode them (`©`, a literal nbsp char, `/f%C3%B6%C3%B6`). Unknown entities (`&MadeUpEntity;`) are written as `&amp;MadeUpEntity;` by the wrappers, raw by marked. Examples 25, 28, 30, 32, 33, 34, 503, 506 (both wrappers). Same rendering in a browser except the unknown-entity and `&x;` cases (browser shows the text either way).
- Image alt: marked keeps the raw source text (`alt="foo *bar*"`, `alt="[[foo](uri1)](uri2)"`); both wrappers give the plain text (`alt="foo bar"`). Examples 520, 573-577, 585, 589 (both). The wrapper behavior is what CommonMark specifies.
- HTML block interleaved with an indented-code block (example 191): whitespace and block order text differ in how escaped raw HTML is split, same visible text.
- pulldown only: GFM autolink literals and an odd `<https://foo.bar/baz bim>`; see below (examples 602, 608, 611, 612).

### cases.mjs (28 Japanese and edge cases)
21 of 28 cases are identical for both wrappers (7 differ). The differences:

| case | wrapper | difference |
|---|---|---|
| 行末スペース2つ (hard break) | comrak | `<br />` followed by a newline; marked has `<br>` directly followed by text (pulldown wrapper emits `<br>` without newline to match) |
| チェックリスト | comrak | `<input type="checkbox" checked="" disabled="" />` (attribute order differs from marked's `<input checked="" disabled="" type="checkbox">`); not changeable without post-processing |
| URL 直書き, www 直書き, メール直書き, URL 直後に全角 | pulldown | no bare-URL, www or bare-email autolink at all (see below) |
| 実体参照 `&copy; &amp; &nbsp; &#12354;` | both | marked outputs `&copy; &amp; &nbsp; あ`; wrappers output `© &amp; <nbsp char> あ` |

### Bare-URL autolinks in pulldown-cmark
pulldown-cmark 0.13.6 has no GFM extended autolink (bare `https://…`, `www.…`, bare email) at all; it only supports `<https://…>` and `<mail@x>` autolinks. I measured it without them. If femtocms keeps bare-URL linking, pulldown would need a small custom text scanner in the wrapper (not written or measured here), or comrak, which does them (`extension.autolink`) and matched marked on all four cases (bare URL, www, email, URL followed by full-width text).

One bug caught on the way: pulldown reports `<foo@bar.example.com>` with a destination without `mailto:`; the wrapper adds it (fixed and verified, spec examples 604/605 now match marked).

## 4. Real Cloudflare CPU

Worker `femtocms-mdspike-cjjy` (deployed with `cf deploy` to account 447f5d77..., now deleted; see below). Routes `/marked`, `/pulldown`, `/comrak`, `/noop` `?n=N`: renders N docs from a pool of 3 Japanese templates (avg 843 B, tables, task lists, code, links, raw HTML, bare URLs), each doc varied by the loop counter, and returns only `{renderer, n, total}`. `/noop` generates the doc strings but does not render, to measure the harness (CPU 0 ms median, max 1 ms).

Method used: `npx wrangler tail <name> --format json`. Each tail event carries `cpuTime` and `wallTime` in integer milliseconds, plus the request URL; I tagged each request with a `rid=` query value and matched on it. (performance.now() does not advance in Workers, so it was not used. I did not use the GraphQL analytics API.) Requests were sequential with 0.5-0.7 s gaps. Wrangler tail dropped about 30% of events (611 of 876 warm requests were captured), so each cell has 40-49 samples (noop 15-20). The first 3 requests of each series per run were excluded as warm-up. Everything is `outcome: ok`. CPU is integer ms, so values at 1-3 ms are coarse.

### Warm CPU time (ms) per request

| renderer | n | samples | min | median | p75 | p90 | max |
|---|---|---|---|---|---|---|---|
| marked | 100 | 42 | 6 | 11 | 15 | 19 | 47 |
| marked | 200 | 49 | 12 | 19 | 23 | 33 | 46 |
| marked | 300 | 45 | 20 | 29 | 44 | 57 | 84 |
| marked | 500 | 48 | 34 | 46 | 80 | 93 | 170 |
| pulldown | 100 | 41 | 1 | 1 | 2 | 3 | 4 |
| pulldown | 200 | 45 | 2 | 3 | 4 | 6 | 13 |
| pulldown | 300 | 46 | 4 | 5 | 5 | 9 | 11 |
| pulldown | 500 | 44 | 6 | 9 | 10 | 15 | 43 |
| comrak | 100 | 45 | 2 | 3 | 4 | 7 | 10 |
| comrak | 200 | 46 | 5 | 7 | 8 | 14 | 26 |
| comrak | 300 | 43 | 7 | 9 | 11 | 16 | 36 |
| comrak | 500 | 49 | 11 | 15 | 18 | 32 | 57 |

Median CPU per 100 rows: marked 9.2-11.0 ms, comrak 3.0-3.5 ms, pulldown 1.0-1.8 ms. Share of warm samples above 10 ms: marked 100 rows 50%, 200+ rows 100%; pulldown 100 rows 0%, 200 rows 2%, 300 rows 2%, 500 rows 23%; comrak 100 rows 0%, 200 rows 20%, 300 rows 26%, 500 rows 100%. Share above 5 ms: pulldown 200 rows 13%, 300 rows 24%.

On Workers marked is about 3x slower than in Node on the same docs (about 0.11 ms per doc vs 0.037), so the Node ratios (6x pulldown, 2.7x comrak) carry over: measured ratios on Cloudflare are about 6-10x and 3x.

### Cold first requests (n = 100, fresh isolate after a new version deploy)

Three redeploys, each time the first and second request per renderer in a different order. CPU ms:

| deploy | order and CPU (first use / second use) |
|---|---|
| 1 | marked 98 / 16, pulldown 12 / 2, comrak 20 / 9 |
| 2 | pulldown 23 / 4, comrak 52 / 10, marked 144 / 28 |
| 3 | comrak 24 / 4, marked 53 / 27, pulldown 9 / 2 |

A cold request costs 9-23 ms for pulldown (first thing in the isolate: 23 and 12 and 9 in the three runs), 20-52 for comrak and 53-144 for marked. These include module/JIT warm-up and wasm instantiation and are well above the 10 ms limit even for pulldown at n=100 in two of three runs. Worker Startup Time reported by deploy: 15 ms (bundle with both wasm modules).

## 5. Safety (femtocms rules)

Result: none of the 35 inputs I ran produced a live script, event handler, unsafe-scheme URL or unlisted tag in any of the three renderers. I checked each output with a small parser (tags and attributes allowlist; href/src decoded as a browser does, then scheme-tested), plus a manual read of the table below. Failures: none. The full run (all 35 cases, 3 renderers) is in `safety.out.txt`.

| case | input | marked (current) | pulldown wrapper | comrak wrapper |
|---|---|---|---|---|
| tab in scheme (<> dest) | `[x](<java<TAB>script:alert(1)>)` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| data svg image (<> dest) | `![x](<data:image/svg+xml,<svg onload=alert(1)>>)` | `<p>![x](&lt;data:image/svg+xml,&lt;svg onload=alert(1)&gt;&gt;)</p>` | `<p>![x](&lt;data:image/svg+xml,&lt;svg onload=alert(1)&gt;&gt;)</p>` | `<p>![x](&lt;data:image/svg+xml,&lt;svg onload=alert(1)&gt;&gt;)</p>` |
| data svg image (percent) | `![x](data:image/svg+xml,%3Csvg%20onload=alert(1)%3E)` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| js link | `[x](javascript:alert(1))` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| JaVaScRiPt | `[x](JaVaScRiPt:alert(1))` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| tab in scheme | `[x](java<TAB>script:alert(1))` | `<p>[x](java	script:alert(1))</p>` | `<p>[x](java	script:alert(1))</p>` | `<p>[x](java	script:alert(1))</p>` |
| &colon; entity | `[x](javascript&colon;alert(1))` | `<p><a href="javascript&amp;colon;alert(1)">x</a></p>` | `<p>x</p>` | `<p>x</p>` |
| data html | `[x](data:text/html,<script>alert(1)</script>)` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| data svg image | `![x](data:image/svg+xml,<svg onload=alert(1)>)` | `<p>![x](data:image/svg+xml,&lt;svg onload=alert(1)&gt;)</p>` | `<p>![x](data:image/svg+xml,&lt;svg onload=alert(1)&gt;)</p>` | `<p>![x](data:image/svg+xml,&lt;svg onload=alert(1)&gt;)</p>` |
| data svg image b64 | `![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| vbscript | `[x](vbscript:msgbox(1))` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| <javascript:> autolink | `<javascript:alert(1)>` | `<p>javascript:alert(1)</p>` | `<p>javascript:alert(1)</p>` | `<p>javascript:alert(1)</p>` |
| ref-style | `[x][r]\n\n[r]: javascript:alert(1)` | `<p>x</p>` | `<p>x</p>` | `<p>x</p>` |
| raw script block | `<script>alert(1)</script>` | `&lt;script&gt;alert(1)&lt;/script&gt;` | `&lt;script&gt;alert(1)&lt;/script&gt;` | `&lt;script&gt;alert(1)&lt;/script&gt;` |
| raw script inline | `a <script>alert(1)</script> b` | `<p>a &lt;script&gt;alert(1)&lt;/script&gt; b</p>` | `<p>a &lt;script&gt;alert(1)&lt;/script&gt; b</p>` | `<p>a &lt;script&gt;alert(1)&lt;/script&gt; b</p>` |
| img onerror | `<img src=x onerror=alert(1)>` | `&lt;img src=x onerror=alert(1)&gt;` | `&lt;img src=x onerror=alert(1)&gt;` | `&lt;img src=x onerror=alert(1)&gt;` |
| link text raw html | `[a <b onmouseover=alert(1)>b</b> c](https://example.com)` | `<p><a href="https://example.com">a &lt;b onmouseover=alert(1)&gt;b&lt;/b&gt; c</a></p>` | `<p><a href="https://example.com">a &lt;b onmouseover=alert(1)&gt;b&lt;/b&gt; c</a></p>` | `<p><a href="https://example.com">a &lt;b onmouseover=alert(1)&gt;b&lt;/b&gt; c</a></p>` |
| title with quote | `[x](https://example.com "a\"b" )` | `<p><a href="https://example.com" title="a&quot;b">x</a></p>` | `<p><a href="https://example.com" title="a&quot;b">x</a></p>` | `<p><a href="https://example.com" title="a&quot;b">x</a></p>` |
| title quote + handler | `[x](https://example.com "a&quot; onmouseover=&quot;alert(1)")` | `<p><a href="https://example.com" title="a&amp;quot; onmouseover=&amp;quot;alert(1)">x</a></p>` | `<p><a href="https://example.com" title="a&quot; onmouseover=&quot;alert(1)">x</a></p>` | `<p><a href="https://example.com" title="a&quot; onmouseover=&quot;alert(1)">x</a></p>` |

Notes:
- `[x](java<TAB>script:alert(1))` (a raw tab in the destination) is not a link in CommonMark at all, so all three print it as text. With `<…>` around the destination (`tab in scheme (<> dest)`) it is a link and is stripped to `x` by all three.
- `javascript&colon;alert(1)`: marked (current) emits a link `href="javascript&amp;colon;alert(1)"`. That is not a javascript: URL (the `&amp;` makes it a relative URL with literal text), so it is inert. The wrappers decode `&colon;` first, see `javascript:` and drop the link, which is stricter.
- `title quote + handler`: the title contains `&quot;` entities; the output keeps them as `&quot;` inside the quoted attribute, so the attribute does not end early. Inert in all three.
- `data:` images and links of every kind (including base64 SVG) are dropped to alt text / inner text by the same rule as marked; the ones with `<` or spaces in the destination are not images in CommonMark and are printed as escaped text.

## 6. Wrapper design (for reference)

- pulldown: events rendered by my own HTML writer (no `push_html`), so the output follows marked's shapes: `<p>`, `<h2>` without ids, `<br>`, `<input checked="" disabled="" type="checkbox"> `, `<pre><code class="language-x">`. `Event::Html` and `Event::InlineHtml` go through `esc()`. Link and image URLs go through `safe_url()` (Rust port of safeUrl: scheme test on the string with `[\u0000-\u0020\u007f-\u009f]` removed, then encodeURI-like encoding, then `&`/`'` escaping). Unsafe link: only the inner events are written. Image: the alt text is gathered from the inner events.
- comrak: `Options` with table, strikethrough, tasklist, autolink, `render.escape = true` (raw HTML as text); then the AST is walked before `format_html`: unsafe links are replaced by their children, unsafe images by a text node holding the alt text, safe URLs rewritten to the encodeURI form. comrak's own HTML writer does the rest.
- C ABI: `alloc`, `dealloc`, `render(ptr,len)` and `out_len()`; no wasm-bindgen. JS glue `glue.mjs` is about 20 lines (TextEncoder.encodeInto into a reused input buffer, TextDecoder on the output slice).

## 7. Recommendation

Candidate: **pulldown-cmark wrapper**, with these conditions:

1. It is the only one that gets list answers with rendered HTML to 200 rows inside 10 ms: warm median 3 ms and p90 6 ms (max 13) for 200 rows of ~0.84 KB. At 300 rows it is median 5, p90 9 ms; at 500 rows it is median 9, p90 15, so no.
2. Largest n I would run on the Workers Free plan: **200 rows** with rendered HTML. Adding the D1 read and JSON (about 1-2 ms per 1,000 rows, so about 0.4 ms at 200) leaves a typical total of about 3-4 ms and a p90 of about 6-7 ms. 300 rows is the edge: median 5 ms and p90 9 ms warm, plus D1/JSON, so about one request in ten would be at or above 10 ms. For comparison marked is already at median 11 ms at 100 rows here; comrak is about 100 rows safe (p90 7) and breaks at 200 (median 7, p90 14, 20% above 10 ms).
3. Cold requests are the risk for any size: the first request in a fresh isolate cost 9-23 ms CPU even for pulldown at 100 rows, 20-52 ms for comrak. On the Free plan that request can fail whichever renderer is used; the effect is smaller with pulldown, and is the same class of problem marked has (53-144 ms cold).
4. Behavior changes to accept or fix if femtocms moves to pulldown: no bare-URL / www / bare-email autolinks (needs a wrapper scanner, or use comrak); entities are decoded (`&copy;` becomes the character, `&unknown;` stays escaped); image alt is plain text instead of raw Markdown; all other site content and Japanese cases match marked. comrak keeps autolinks but changes `<input>` attribute order and adds `<br />` + newline.
5. If bare-URL autolinks must stay exactly as today and the row count only needs to go to about 100 to 150, use comrak (2-3x faster than marked) and skip the scanner.

## 8. What I could not do or measure

- The Worker's account is evidently not on the Free plan (a 170 ms request returned `ok`, no error 1102), so I could not observe the Free plan's 10 ms enforcement itself; I judged against the measured CPU time. The behavior near the limit (rollover CPU credit) was not tested.
- CPU time comes from `wrangler tail` JSON `cpuTime` (integer ms). The tail dropped about 30% of events; the dropped ones were not chosen by me, but I cannot rule out bias. Workers observability and the GraphQL analytics API (`workersInvocationsAdaptive` quantiles) were not used; no cross-check of `cpuTime` against them.
- The test docs average 843 B, not 1 KB; CPU scales about linearly with size, so scale by about 1.2 for 1 KB rows.
- Measurements are from one account/colo path (requests came from Japan) on a few runs of a few minutes; noisy-neighbor effects show up as the tail values (max 43 ms for pulldown at n=500).
- The pulldown bare-URL scanner was not written, so there are no numbers for pulldown with autolinks.
- The marked reference is my reimplementation of `worker/src/core/markdown.ts` (copied config, checked line by line against the file), not an import of the repo file.
- I did not test `renderMarkdown` consumers such as `mediaIdsIn`/`rewriteMediaLinks`; they work on `href="…"`/`src="…"` double-quoted attributes, which both wrappers emit.

## 9. Throwaway Worker cleanup

`femtocms-mdspike-cjjy` was deleted with `cf workers delete femtocms-mdspike-cjjy --force`. Afterwards `cf workers list` shows no mdspike Worker, `cf workers get` returns API error 10007 "This Worker does not exist on your account", and the workers.dev URL returns 404. No other Worker, D1 database or R2 bucket was touched. No tokens or credential files were read or printed.
