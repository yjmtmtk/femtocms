# femtocms 0.18.0 design: our own Markdown renderer (pulldown-cmark in WASM)

Date: 2026-12-16. Status: draft for the owner's review; a builder check (2026-12-16) raised eight points, settled as **Controller's call** where they appear. The owner decided the approach and every rule under "Decisions (owner)". Everything marked **Builder's call** is a technical choice with its reason. The read/write work that was planned as 0.18.0 moves to 0.19.0 (docs/superpowers/specs/2026-12-16-femtocms-0-19-0-read-write-design.md).

## Why

1. **marked is too slow for Workers Free.** On real Cloudflare Workers (spike, 2026-12-16, docs/superpowers/specs/2026-12-16-md2html-spike-report.md), rendering 100 entries of ~1 KB Markdown with marked took **11 ms CPU (median), 19 ms (p90)**. That is already over the Free plan's 10 ms per request at today's list maximum of 100. The same work with pulldown-cmark compiled to WASM behind our own HTML writer took **1 ms (median), 3 ms (p90)**; 200 entries took 3 / 6 ms. The first request in a fresh isolate (100 entries) cost 53–144 ms with marked and 9–23 ms with the WASM renderer.
2. **Some of marked's GFM help works against Japanese writers.** `定員は10~20人、予備は30~40人です` strikes through `20人、予備は30`. A bare URL followed by Japanese (`https://example.com/です`) links the Japanese too. A single newline inside a paragraph is not a line break, which a user report (microCMS migration, 0.16.0) asked for, and which today renders as a stray space between Japanese characters in some browsers.
3. Owning the HTML writer lets femtocms decide exactly what Markdown produces, in one place, with the safety rules built in.

## Goals

1. Markdown renders 5–10× faster on Workers, so a page of 100 entries with HTML fits the Free plan with room to spare, and 0.19.0 can return more.
2. Output is the same as today for ordinary content: the 16 bodies of femtocms.yjm.app render byte-identically except where a rule below changes them on purpose.
3. The safety rules of today hold exactly: no live raw HTML, no unsafe URL schemes, from any input.
4. Works the same in `femtocms dev`, the tests (miniflare), `deploy`/`upgrade` (Build Output), and PHP hosting (which renders through the Worker).

## Non-goals

- No API change. Answers keep `data` and `html` exactly as in 0.17. (`html=1` opt-in, page budgets and `nextOffset` are 0.19.0.)
- No new Markdown features beyond the line-break rule: no footnotes, heading ids, smart punctuation, math, or options per field.
- No change to `embed.js` or `femtocms.php`: they use the `html` the Worker returns. `femtocms/render` changes in one place only (below).

**Controller's call (builder check): `describeEntry` treats `<br>` as a space.** worker/src/render/head.ts builds the meta/og description from the rendered HTML's `textContent`. With `<br>` and no newline after it, "line one\nline two" would become "line oneline two" (Latin text; Japanese is unaffected). head.ts replaces each `<br>` with a space before reading the text. The Worker's own server render gets this at once; a project that renders with its own copy of `femtocms/render` gets it when it upgrades that package, which the CHANGELOG says.

## Anti-goals

- Any input that yields a live `<script>`, an event-handler attribute, or an `href`/`src` with a scheme other than http, https, mailto, tel (or none).
- A Markdown input that makes the Worker throw, hang or grow memory without bound (a crash in the renderer is a 500 on every page showing that entry).
- Needing Rust to install, run, test or deploy femtocms. Only changing the renderer itself needs Rust.

## Approaches considered

| | Approach | Node, 1,000 × 1 KB | Workers CPU, 100 / 200 rows (median) | Verdict |
|---|---|---|---|---|
| A | **pulldown-cmark + our own HTML writer, WASM** | 9.6 ms | 1 / 3 ms | **Chosen (owner).** Fastest; CommonMark spec 652/652; we write every tag, so safety and output shape are ours. Size 244 KB (98 KB gzip). |
| B | comrak + AST rewrite, WASM | 21 ms | 3 / 7 ms | Rejected: ~2× slower, twice the size; its only advantage (bare-URL autolinks) is dropped by decision. |
| C | md4w (md4c in WASM, its own writer) | 14 ms | not measured | Rejected: its writer passes `javascript:`/`data:` URLs, adds heading anchors that cannot be turned off, and its `"NO_HTML"` shorthand left HTML blocks live in our test. |
| D | Our own parser in C or Rust | — | — | Rejected: CommonMark has 652 spec examples of edge cases; a parser is ~10k lines to own, and speed would not beat A by much. |
| E | Keep marked | 58 ms | 11 / 19 ms | Rejected: over the Free limit at 100 rows today. |

## Decisions (owner)

1. **Core:** pulldown-cmark parses; femtocms owns everything after the parse: the HTML writer, the safety rules, and the output shape.
2. **Supported Markdown:** CommonMark, plus GFM **tables** and **strikethrough with `~~` only**.
3. **Not supported (written as plain text):**
   - bare URLs, `www.` and e-mail addresses are **not** turned into links. Links are written `[text](url)` or `<url>` (`<…>` autolinks are CommonMark and stay);
   - task lists: `- [x] done` is a list item whose text is `[x] done`;
   - single-tilde strikethrough: `10~20人` keeps its tildes.
4. **A single newline inside a paragraph is a line break** (`<br>`), everywhere Markdown is rendered. Not an option: one rule for every site. A blank line still starts a new paragraph; code blocks keep their newlines as they are.
5. **API and templates unchanged.**

## Output rules (the contract the writer and its tests pin)

The writer emits marked's shapes, so ordinary content is byte-identical. **Builder's call:** matching marked byte for byte where the rules do not change on purpose keeps cached pages, feeds and tests stable, and makes the parity test a plain comparison.

- Blocks: `<p>`, `<h1>`…`<h6>` (no `id`, no anchor), `<blockquote>\n…</blockquote>`, `<hr>`, `<ul>`/`<ol>` with `start="n"` when the list does not start at 1, `<li>`, `<pre><code class="language-x">…</code></pre>` (`language-` only when a language is given), tables as `<table>\n<thead>\n<tr>\n<th align="left|center|right">` with `align` only on aligned columns, `<tbody>` rows likewise. Newlines between block tags as marked writes them (pin by the parity test).
- Inline: `<em>`, `<strong>`, `<del>` (`~~` only), `<code>`, `<a href="…" title="…">`, `<img src="…" alt="…" title="…">`.
- **Line breaks:** a soft break and a hard break (two spaces or `\` at line end) both become `<br>` with **no newline character after it**. **Builder's call:** sites that worked around the old behaviour with `white-space: pre-line` would otherwise show two breaks; the microCMS report did exactly that.
- **Text:** HTML-escaped with the same five escapes as today (`& < > " '` → `&amp; &lt; &gt; &quot; &#39;`). Entities in the source are decoded by the parser and re-escaped, so `&copy;` becomes `©` (today marked keeps `&copy;`; the browser shows the same).
- **Raw HTML** (block and inline) is written as escaped text, never as markup. Same as today.
- **URLs:** the rules of `safeUrl` in worker/src/core/markdown.ts, ported exactly: strip `[\u0000- \u007f-\u009f]` to test the scheme; only `http`, `https`, `mailto`, `tel` or no scheme pass; the URL is written in `encodeURI` form with `%25` turned back into `%`, then HTML-escaped. An unsafe link writes only its content (no `<a>`). An unsafe image writes its alt text, escaped.
- **E-mail autolinks** (`<foo@bar.example>`, pulldown-cmark's `LinkType::Email`): pulldown-cmark gives the destination without `mailto:`. **Controller's call:** the writer prefixes `mailto:` exactly once, for this link type only, **before** the URL check, so the check sees `mailto:` and nothing else adds it again. Pinned by a test: `href="mailto:foo@bar.example"`, never `mailto:mailto:`.
- **Image alt: plain text (a decided change).** **Controller's call (builder check):** with femtocms's renderer, marked writes the alt's Markdown source (`alt="a **b**"` for `![a **b**](…)`). The new writer writes the plain text (`alt="a b"`), which is what a screen reader should read. It is listed with the visible changes in the CHANGELOG and named in the tests.
- All attributes are double-quoted. **Builder's call:** `mediaIdsIn` and `rewriteMediaLinks` (TypeScript, unchanged) find `href="…"`/`src="…"` with a double-quoted regex.
- Strikethrough with one tilde: **Controller's call (builder check):** enable pulldown-cmark's `ENABLE_SUBSCRIPT` together with `ENABLE_STRIKETHROUGH` (0.13.x): `~~x~~` comes as a strikethrough (`<del>`) and `~x~` as a subscript, which the writer writes back as text with its tildes (`~x~`). No `<sub>` is ever written.
- Tables: marked writes `<tbody><tr>` and `</tbody></table>` with no newline between those tags. The writer matches; the site bodies have no table, so table fixtures are added (below).

## Code layout

- `worker/md2html/` — the Rust crate:
  - `Cargo.toml`, `Cargo.lock` (pulldown-cmark pinned, default features off),
  - `rust-toolchain.toml` (channel `1.96.0`, target `wasm32-unknown-unknown`),
  - `src/lib.rs` (the writer and rules; the spike's 288 lines, kept at docs/superpowers/specs/2026-12-16-md2html-spike-lib.rs.txt, are the starting point).
- `worker/src/core/md2html.wasm` — **the built module, committed.** Nobody but a renderer change needs Rust.
- `scripts/build-md2html.mjs` — runs `cargo build --release --target wasm32-unknown-unknown` with the profile below and copies the result. Not part of `npm run build`.
- `worker/src/core/markdown.ts` — keeps its exports (`renderMarkdown`, `mediaIdsIn`, `rewriteMediaLinks`). `renderMarkdown` calls the WASM module; marked and the TS `safeUrl` renderer go away. `marked` leaves `package.json` (remove before add).

**Builder's call, the WASM interface:** plain `extern "C"` exports, no wasm-bindgen: `alloc(len) -> ptr`, `dealloc(ptr, len)`, `render(ptr, len) -> u64` (packed output ptr and len), `free_output(ptr, len)`. The module has no imports. It is instantiated once per isolate, lazily on first use, with `new WebAssembly.Instance(module, {})` (Workers forbid compiling WASM from bytes at runtime, so the module must arrive as a WASM module, see below). Input is UTF-8 from `TextEncoder`, output decoded with `TextDecoder`.

**Builder's call, the release profile:** `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`, and `--remap-path-prefix` so no local path ends up in the binary. `wasm-opt` is not used (not available everywhere; it saved ~11 %).

## Getting the WASM module into every runtime

Workers cannot compile WASM from a string or bytes at runtime; a module must be uploaded as a module. Today the Worker is one file, and three places assume that:

- `scripts/build-worker.mjs` bundles with `wrangler deploy --dry-run` and inlines the `.client.js` text modules; its self-check fails on leftover `.client.js` files. (`dist/worker` also holds wrangler's `README.md` and `index.js.map`.) It must keep the `.wasm` file wrangler emits under a stable name, `dist/worker/md2html.wasm`, point `index.js`'s import at that name, and its self-check must fail if `md2html.wasm` is missing or `index.js` imports any other sibling module.
- `cli/src/deploy/build-output.ts` writes the Build Output manifest with `modules: { "index.js": { type: "esm" } }`. It must copy `md2html.wasm` next to `index.js` and list it as `"md2html.wasm": { "type": "wasm" }` (the type the spike's Build Output used).
- `femtocms dev` runs miniflare from `cli/src/local-runner.ts` with `modules: true` and `scriptPath`; miniflare then loads only `index.js`, and it rejects `modulesRules`. The runner must pass an explicit module list (the ES module `index.js` and the compiled WASM module `md2html.wasm`), so `RunnerConfig` and `bundledPaths()` (cli/src/deploy/site-config.ts) carry the WASM path.
- The tests (worker/vitest.config.ts, `cloudflareTest` with worker/wrangler.jsonc) import `./md2html.wasm` from source; add a `CompiledWasm` rule for `**/*.wasm` to worker/wrangler.jsonc if wrangler's default does not cover it.
- `package.json` `files` already ships `dist`; check `npm pack --dry-run` lists `dist/worker/md2html.wasm`.

The builder confirms each with the real command (`npm run build`, `femtocms dev`, `deploy` to a throwaway site), not only with unit tests.

## CI

A new CI job `md2html` (ubuntu-latest): install the pinned toolchain from `rust-toolchain.toml`, run `node scripts/build-md2html.mjs`, then `git diff --exit-code worker/src/core/md2html.wasm`. This keeps the committed module equal to its source. **Builder's call:** if a macOS build and the Linux build differ byte for byte even with the profile above, the committed module is the one CI builds (the job uploads it as an artifact, and the developer commits that file), and the job still compares.

## Tests

- **md2html.test.ts (worker tests, the real WASM module):**
  - `spec examples`: the 652 CommonMark 0.31.2 examples (vendor `spec.json` under worker/test/fixtures) pass, normalised only for whitespace between tags, **except** the examples whose expected output differs by our decided rules (soft break → `<br>`, raw HTML escaped, unsafe URLs). Those are listed by number in the test with the rule that changes them, so a new difference fails the test.
  - `site bodies`: the 16 femtocms.yjm.app bodies (copied into fixtures with the marked output of 0.17.1 as the expected HTML) are identical. (The builder check found they contain none of the decided changes, so no exceptions.)
  - `marked parity`: a fixture set generated once from marked 18 with femtocms's 0.17.1 renderer, covering what the site bodies do not: tables with and without alignment, ordered lists starting at 3, nested lists, code blocks with and without a language, block quotes, `---`, images with titles, links with titles, headings 1–6, emphasis mixes. Identical, except examples that hit a decided change, each listed with its rule.
  - `safety`: the 35 inputs of the spike report, each asserted with a small checker: no tag outside the writer's allowlist, no `on*` attribute, every `href`/`src` decoded as a browser would and scheme-tested. Plus raw `<script>`, `<img onerror>`, `javascript&colon;`, mixed-case and tab-split schemes, reference-style and `<…>` autolinks.
  - `japanese`: `10~20人、30~40人` keeps its tildes; `~~旧価格~~` is `<del>`; `https://example.com/です` and `info@example.com` are plain text; `<https://example.com>` is a link; `- [x] 済み` is `<li>[x] 済み</li>`; `1行目\n2行目` is `<p>1行目<br>2行目</p>`; a code block keeps its newline.
  - `robustness`: 2,000 random strings (seeded) of Markdown punctuation, CJK, NUL, lone surrogates replaced by U+FFFD, very deep nesting (`>` × 10,000, `[` × 10,000) and a 2 MB body all render without throwing, and memory does not grow over 10,000 renders of the same input (check `memory.buffer.byteLength` stays bounded).
- Existing tests that pin marked's output (the `renderMarkdown` block in worker/test/present.test.ts, feeds, server-render) change only where a decided rule changes output; each changed expectation names the rule in a comment.
- head.ts: `describeEntry` of `"line one\nline two"` is `"line one line two"`.
- `mailto`: `<foo@bar.example>` gives `href="mailto:foo@bar.example"`.
- `build-worker` self-check and a CLI test that the Build Output manifest lists `md2html.wasm`.

## Docs and CHANGELOG

- docs/reference.md, a "Markdown" section: what is supported (CommonMark, tables, `~~`), what is not (bare URL / e-mail autolinks, task lists, `~` strikethrough), the line-break rule, how to write links (`[text](url)` or `<url>`), and two CommonMark rules that surprise writers: a line like `[注1]: 補足` is a link definition and disappears; a line starting with four spaces is a code block.
- MCP instructions and the CLI guide: one line, "write links as `[text](url)` or `<url>`; a single newline is a line break".
- CHANGELOG 0.18.0, "Changed": the renderer, the speed numbers from the acceptance run, and the visible changes: single newlines become line breaks; bare URLs and e-mail addresses are no longer links; `- [ ]` lists are plain text; `~` alone no longer strikes through; `&copy;`-style entities come out as characters; image alt text is plain text.
- **Controller's call (builder check): CHANGELOG 0.18.0 gets a `### Action needed` section now**, in the format 0.19.0's upgrade notes will read (so 0.19.0 copies it instead of writing it after the fact):
  - "Bare URLs and e-mail addresses in Markdown are no longer links. Ask your AI to find them in your entries and write them as `<https://…>` or `[text](https://…)`."
  - "Task lists (`- [ ]`) are plain text and a single `~` no longer strikes through; check entries that used them."
  - "If you added `white-space: pre-line` or similar to show line breaks, remove it."
  - "If your own Worker renders pages with `femtocms/render`, upgrade it too, so page descriptions keep spaces at line breaks."
  0.18.0 does not search entries for these itself: an AI can (list the Markdown fields and look for them).

## Acceptance on real Cloudflare (controller, after the final review)

1. Throwaway site `femtocms-accept018-<suffix>` deployed from the packed tarball (`npm pack`), seeded with 200 news entries of ~1 KB Markdown (Japanese, links, a table, images pointing at uploaded media).
2. Measure Worker CPU (`wrangler tail --format json`, `cpuTime`) for `GET /api/news?limit=100` (warm, ≥40 samples, median and p90), the article page (server render), and `/feed/news`, and the same on a 0.17.1 site seeded the same way.
3. Check: media links in rendered Markdown point at the current versions; `femtocms dev` renders the same HTML locally; `upgrade` from 0.17.1 works; a PHP-hosted page renders.
4. Destroy every throwaway resource and confirm. Never touch femtocms-site, daiwa-cms, 6kd-shop-cms.

## Left to the builder

The writer's internals, the exact glue code, how the parity fixtures are generated (once, from marked 0.17.1, then frozen), the spec fixture's vendoring, and anything not pinned above, provided the output rules, the safety rules and the anti-goals hold.
