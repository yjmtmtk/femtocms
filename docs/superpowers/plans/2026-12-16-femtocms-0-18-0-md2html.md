# femtocms 0.18.0: our own Markdown renderer (pulldown-cmark in WASM) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `renderMarkdown` runs pulldown-cmark compiled to WASM behind femtocms's own HTML writer: 5–10× faster on Workers, the same HTML as 0.17.1 for ordinary content, the decided Japanese-friendly changes (single newline = `<br>`, no bare-URL links, no task lists, `~` alone is text), and the same safety rules; marked leaves the package.

**Architecture:** A Rust crate `worker/md2html/` (pulldown-cmark 0.13.6, default features off, plain `extern "C"` ABI, no imports) builds `worker/src/core/md2html.wasm`, which is committed; nobody but a renderer change needs Rust. `worker/src/core/markdown.ts` keeps its exports and calls the module through a ~30-line glue (lazy `new WebAssembly.Instance(module, {})`). The `.wasm` travels as a second module everywhere the Worker runs: `dist/worker/md2html.wasm` (build-worker), the Build Output manifest (`deploy`/`upgrade`), an explicit miniflare module list (`femtocms dev`), and wrangler's CompiledWasm rule (tests).

**Tech Stack:** Rust 1.96.0 (`wasm32-unknown-unknown`), pulldown-cmark 0.13.6, TypeScript, Cloudflare Workers, wrangler (dry-run bundling), miniflare, vitest (+ `@cloudflare/vitest-plugin` for `worker/test`), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-16-femtocms-0-18-0-md2html-design.md` (commit 363f487). Read all of it; every "Controller's call" binds like the rest. Supporting: `docs/superpowers/specs/2026-12-16-md2html-spike-report.md` and the spike writer `docs/superpowers/specs/2026-12-16-md2html-spike-lib.rs.txt` (starting point; its `pure` feature, comrak code, `ENABLE_TASKLISTS`, `TaskListMarker` output, static `OUT` and `out_len` are not carried over).

## Global Constraints

- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build` (about 26 "Network connection lost" lines in test output are known noise). **Between Task 3 and Task 4 the CLI tests that run `dist/worker` (`cli/test/local-runner.test.ts`) fail** because `dist/worker` does not carry the WASM yet; Task 3 verifies with the worker tests, the full gate is green again from Task 4 on.
- Rust: always the rustup toolchain, `PATH="$HOME/.cargo/bin:$PATH"` first (the Homebrew rustc in /opt/homebrew/bin is broken). `worker/md2html/rust-toolchain.toml` pins `channel = "1.96.0"`, `targets = ["wasm32-unknown-unknown"]`, `profile = "minimal"`; run `rustup toolchain install` once in `worker/md2html` (it installs that channel and target).
- Release profile (spec, verbatim): "`opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`, and `--remap-path-prefix` so no local path ends up in the binary. `wasm-opt` is not used."
- Supported Markdown (spec): "CommonMark, plus GFM **tables** and **strikethrough with `~~` only**." Parser options: exactly `ENABLE_TABLES | ENABLE_STRIKETHROUGH | ENABLE_SUBSCRIPT`. No footnotes, heading ids, smart punctuation, math, task lists, GFM blockquote tags, options per field.
- Output rules: the spec's "Output rules" section is the contract (marked's shapes; `<br>` with no newline after it; five escapes `& < > " '` → `&amp; &lt; &gt; &quot; &#39;`; raw HTML as escaped text; `safeUrl` ported exactly; `mailto:` prefixed once for `LinkType::Email` **before** the URL check; image alt as plain text; all attributes double-quoted; subscript written back as `~…~`, never `<sub>`; `<tbody><tr>` and `</tbody></table>` with no newline between).
- Anti-goals (spec, verbatim): "Any input that yields a live `<script>`, an event-handler attribute, or an `href`/`src` with a scheme other than http, https, mailto, tel (or none)." "A Markdown input that makes the Worker throw, hang or grow memory without bound." "Needing Rust to install, run, test or deploy femtocms."
- No API change: answers keep `data` and `html` as in 0.17. `embed.js` and `femtocms.php` do not change. `femtocms/render` changes only in `worker/src/render/head.ts`.
- Remove before add: `marked` leaves `package.json`; no new npm dependency. `commonmark-spec` is used once (with `npx`/a scratch install) to vendor the fixture, never added to `package.json`.
- Generated files never committed: `dist/`, `worker/src/public/embed.client.js`, `worker/md2html/target/`. The one generated file that **is** committed: `worker/src/core/md2html.wasm`, always produced by `scripts/build-md2html.mjs`.
- Never modify `/Users/tomotakayajima/Desktop/yjm/git/femtocms-site` (read-only source for fixtures).
- Code, comments, docs and CHANGELOG in English. CHANGELOG entries go under a new `## Unreleased` heading above `## 0.17.1 (2026-12-16)`; the version bump and release date are the controller's. Every commit message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Output that outgrows WASM memory.** A render whose output makes the module grow its memory must still return the right text: the glue re-reads `memory.buffer` after `render` (an old view is detached). Task 3 test `an output that grows memory is read whole`.
2. **Bytes, not UTF-16 units.** Non-BMP characters, combining marks and CJK make the UTF-8 length differ from `md.length`; allocation and decoding use byte lengths. Task 3 test `multibyte text round-trips exactly`.
3. **Empty and blank bodies** (`""`, `"   \n\n"`) render `""` as marked did (zero-length input through `alloc`). Task 3 test `empty and blank bodies render nothing`.
4. **No stale bytes across calls.** A 2 MB render followed by small ones, and alternating sizes, give exactly what each input gives alone. Task 5 test `alternating sizes give the same output as single renders`.
5. **Media links in shapes the site bodies lack** (an image with a title in a table cell, a link with `&` in its query inside a block quote, a `<https://…/media/<id>>` autolink) are still found by `mediaIdsIn` and rewritten. Task 3 test `media links in tables, quotes and autolinks are rewritten`.

## Decisions the spec left to the builder (ledger)

- **Fixtures** live in `worker/test/fixtures/markdown/`: `site-bodies.json`, `marked-parity.json` (both `{ source: string, items: { name: string; markdown: string; html: string }[] }`, `html` = femtocms 0.17.1 `renderMarkdown` with marked 18.2.1) and `commonmark-0.31.2.json` (`{ source, license: "CC-BY-SA-4.0", examples: { number, section, markdown, html }[] }`, the package's `→` tab placeholders turned back into `\t` in both fields). The marked generator is a one-off scratch script, not committed (it cannot run once marked is gone); `source` records how the file was made.
- **Spec-example comparison** normalises both sides with exactly: ` />`→`>`, whitespace after `>` and before `<` removed, `&#39;`→`'`, trim. The two non-whitespace rules are decided output shapes (`<br>`, `<hr>`, `<img …>`, the five escapes); without them most examples would be exceptions.
- **Spec exceptions** are `Record<Rule, number[]>` with `Rule = "softBreak" | "rawHtml" | "urlForm" | "unsafeUrl" | "gfm"`. Each listed example must differ from the spec; for `softBreak` (`<br>`→`\n` on both sides after normalising), `rawHtml` (decode `&lt; &gt; &quot; &amp;` on both sides, then normalise) and `urlForm` (`decodeURI` every `href`/`src` value on both sides) it must become equal after applying the transforms of all its rules; `unsafeUrl` and `gfm` (tables, `~~`, `~` parsing that pure CommonMark does not have) have no transform and need a comment per number. An example on no list must equal the spec.
- **Parity changes** are `Record<name, { rule: string; html: string }>`: the new exact HTML, pinned, for each item that hits a decided change (rules: "single newline is <br>", "bare URLs are text", "task lists are text", "~ alone is text", "entities decoded", "image alt is plain text", "entities decoded before the URL check"). Every other item equals marked byte for byte. Site bodies have no exceptions: if one differs by a decided rule, stop and report to the controller.
- **Glue:** `render` returns `((len as u64) << 32) | ptr as u64`; the JS side splits it with BigInt. On any exception from the module the glue drops the instance (the next call instantiates afresh) and rethrows, so one trap cannot poison the isolate. `markdown.ts` exports `md2htmlMemoryBytes(): number` for the robustness test.
- **Rust side:** input via `String::from_utf8_lossy` (no `unsafe` UTF-8 assumption); output boxed (`into_boxed_str`) so `free_output(ptr, len)` frees exactly what was allocated; unsafe-link skipping uses a stack (`Vec<bool>`), not one flag; events the options never produce (footnotes, math, task markers, definition lists, metadata, superscript) write their text escaped and no tags.
- **Robustness memory bound:** after 100 warm-up renders of a ~1 KB body, 10,000 more leave `md2htmlMemoryBytes()` at most one 64 KiB page above the warm value.
- **Build script** fails when the `.wasm` holds the home directory, `/Users/` or `/home/`, when it has any import, or when it lacks the exports `memory`, `alloc`, `dealloc`, `render`, `free_output`.
- **CI:** `rustup toolchain install` in the crate folder, `cargo test`, the build, `actions/upload-artifact@v4` of the module (always, so a mismatch can be committed from CI), then `git diff --exit-code`. If the Linux build differs from the macOS build byte for byte, the committed module is CI's (spec, CI): download the artifact, commit it, and the job compares again.
- **`femtocms dev`:** `RunnerConfig` gains `wasm: string`; the runner passes `modules: [{ type: "ESModule", path: main }, { type: "CompiledWasm", path: wasm }]` with `modulesRoot: dirname(main)` instead of `modules: true` + `scriptPath`. `assertBundled()` also requires the `.wasm`.
- **`describeEntry`** replaces every `<br>` element by a text node `" "` in the parsed box (DOM, so `<br/>` from other sources counts too) before reading `textContent`.
- **MCP / guide wording:** the sentence "write links as `[text](url)` or `<url>`; a single newline is a line break" is appended inside existing lines (MCP `STEP_DRAFT`; the guide's "Other flags" line), so the guide stays within its 60-line test.

---

### Task 1: Freeze marked 0.17.1's output as fixtures

**Files:**
- Create: `worker/test/fixtures/markdown/site-bodies.json`, `worker/test/fixtures/markdown/marked-parity.json`, `worker/test/md2html.test.ts`

**Interfaces:**
- Produces: the two fixture files (format in the ledger); `md2html.test.ts` with `describe("site bodies")`, `describe("marked parity")` and `const PARITY_CHANGES: Record<string, { rule: string; html: string }> = {}`, all using `renderMarkdown` from `../src/core/markdown`.

- [ ] **Step 1: Bundle the 0.17.1 renderer to the scratchpad.** `npx esbuild worker/src/core/markdown.ts --bundle --format=esm --platform=neutral --outfile=$SCRATCH/marked-0171.mjs` (`$SCRATCH` = your session scratchpad). Expected: the file exists; `renderMarkdown("a\nb")` from it returns `"<p>a\nb</p>\n"`.
- [ ] **Step 2: Write the fixtures with a scratch script** (not committed). Site bodies: every `*.md` in `femtocms-site/content/news` and `content/column` (16 files), front matter stripped with `/^---\n[\s\S]*?\n---\n/`, named `news/<file stem>` / `column/<file stem>`, sorted by name. Parity items, named as given (`source`: `"femtocms 0.17.1 renderMarkdown (marked 18.2.1), generated once on 2026-12-16"`):

```js
[
  // the spike's Japanese cases
  ["強調 「」の後に文字", "**「重要」**です"], ["強調 記号の後に文字", "**価格（税込）**は1,000円"], ["強調 英字", "これは**bold**です"],
  ["改行1回", "1行目\n2行目"], ["行末スペース2つ", "1行目  \n2行目"], ["行末バックスラッシュ", "1行目\\\n2行目"],
  ["URL 直書き", "詳しくは https://example.com/a?b=1 を見てください。"], ["www 直書き", "www.example.com を見て"],
  ["メール直書き", "info@example.com まで"], ["URL 直後に全角", "https://example.com/です"],
  ["表", "| 項目 | 値 |\n|---|---:|\n| 価格 | 9,570 |"], ["チェックリスト", "- [x] 済み\n- [ ] まだ"],
  ["取り消し線 ~~", "~~旧価格~~ 新価格"], ["取り消し線 ~1つ", "~旧価格~ 新価格"], ["範囲の ~", "定員は10~20人、予備は30~40人です"],
  ["生の HTML ブロック", "<div class=\"x\">中身</div>"], ["生の HTML インライン", "文中の <b>太字</b> と <script>alert(1)</script>"],
  ["javascript: リンク", "[押して](javascript:alert(1))"], ["data: 画像", "![x](data:image/svg+xml;base64,AAAA)"],
  ["大文字 JavaScript", "[押して](JavaScript:alert(1))"], ["&colon; リンク", "[x](javascript&colon;alert(1))"],
  ["画像 タイトル付き", "![店の外観](/media/m_abc123def456/shop.jpg \"外観\")"], ["画像 alt に強調", "![a **b**](/x.png)"],
  ["日本語 URL", "[リンク](https://example.com/お知らせ)"], ["& を含む URL", "[x](https://example.com/?a=1&b=2)"],
  ["番号付きリスト 3 から", "3. 三\n4. 四"], ["コードブロック 言語付き", "```js\nconst a = 1 < 2;\n```"],
  ["見出し 末尾 #", "## 見出し ##"], ["見出し # の後に空白なし", "##見出し"], ["引用の中のリスト", "> - a\n> - b"],
  ["実体参照", "&copy; &amp; &nbsp; &#12354;"], ["脚注", "本文[^1]\n\n[^1]: 注"],
  // the design's list
  ["table plain", "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |"], ["table aligned", "| 左 | 中 | 右 | なし |\n|:---|:---:|---:|---|\n| a | b | c | d |"],
  ["table head only", "| a | b |\n|---|---|"], ["table inline", "| **太字** | `code` | [l](https://e.com) |\n|---|---|---|\n| ~~x~~ | a \\| b | ![i](/i.png) |"],
  ["ol from 1", "1. a\n2. b"], ["ul nested", "- a\n  - b\n    - c\n- d"], ["ol in ul", "- a\n  1. x\n  2. y"], ["loose list", "- a\n\n- b"],
  ["code no lang", "```\nplain & <text>\n```"], ["code indented", "    indented\n    code"], ["code tilde fence", "~~~\nx\n~~~"],
  ["blockquote", "> 引用\n>\n> 2段落目"], ["blockquote nested", "> a\n>> b"], ["hr", "a\n\n---\n\nb\n\n***\n\n___"],
  ["link title", "[リンク](https://example.com \"タイトル\")"], ["link reference", "[a][r]\n\n[r]: https://example.com \"t\""],
  ["autolink", "<https://example.com>"], ["email autolink", "<info@example.com>"],
  ["headings 1-6", "# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6"], ["setext", "見出し\n===\n\n小見出し\n---"],
  ["emphasis mix", "*em* **strong** ***both*** _u_ __uu__ **a *b* c**"], ["code spans", "`code` and **`bold code`** and `` a`b ``"],
  ["escapes", "\\*not em\\* 1\\. a & b < c > d \"q\" 'a'"], ["empty", ""], ["blank", "   \n\n"],
]
```

- [ ] **Step 3: Write `md2html.test.ts`.** `site bodies`: `it.each` over items, `expect(renderMarkdown(markdown)).toBe(html)`, and `expect(items).toHaveLength(16)`. `marked parity`: for each item, `PARITY_CHANGES[name]` absent → `toBe(html)`; present → `toBe(change.html)` and `not.toBe(html)`. A file comment: the fixtures were generated once from marked; never regenerate them.
- [ ] **Step 4: Run** `npx vitest run worker/test/md2html.test.ts` — Expected: PASS (the fixtures are marked's own output).
- [ ] **Step 5: Commit** `test: freeze femtocms 0.17.1 Markdown output (site bodies, parity set) before the renderer changes`

### Task 2: The md2html crate, its build script and CI job

**Files:**
- Create: `worker/md2html/Cargo.toml`, `worker/md2html/Cargo.lock`, `worker/md2html/rust-toolchain.toml`, `worker/md2html/src/lib.rs`, `scripts/build-md2html.mjs`, `worker/src/core/md2html.wasm` (built)
- Modify: `.gitignore` (`worker/md2html/target/`), `.github/workflows/ci.yml` (job `md2html`)

**Interfaces:**
- Produces (Rust, `src/lib.rs`): `pub fn to_html(md: &str) -> String` (the writer); `fn safe_url(href: &str) -> Option<String>` (encodeURI form, not yet HTML-escaped); `fn esc(s: &str, out: &mut String)`.
- Produces (WASM exports, no imports): `memory`; `alloc(len: usize) -> *mut u8`; `dealloc(ptr: *mut u8, len: usize)`; `render(ptr: *const u8, len: usize) -> u64` (packed, ledger); `free_output(ptr: *mut u8, len: usize)`.
- Produces: `node scripts/build-md2html.mjs` → `worker/src/core/md2html.wasm`.

```toml
# Cargo.toml (pins)
[package]
name = "md2html"
version = "0.0.0"
edition = "2021"
publish = false
[lib]
crate-type = ["cdylib"]
[dependencies]
pulldown-cmark = { version = "=0.13.6", default-features = false }
[profile.release]
opt-level = 3
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

- [ ] **Step 1: Write the failing Rust tests** (`#[cfg(test)] mod tests` in `lib.rs`, calling `to_html` / `safe_url`):
  - `breaks_are_br_without_newline`: `"a\nb"`, `"a  \nb"`, `"a\\\nb"` → `"<p>a<br>b</p>\n"`; `"```\na\nb\n```"` → `"<pre><code>a\nb\n</code></pre>\n"`.
  - `tildes`: `"10~20人、30~40人"` → `"<p>10~20人、30~40人</p>\n"`; `"~~x~~"` → `"<p><del>x</del></p>\n"`; `"~a **b**~"` → `"<p>~a <strong>b</strong>~</p>\n"`.
  - `no_bare_autolinks_no_task_lists`: `"https://example.com/です"` → `"<p>https://example.com/です</p>\n"`; `"info@example.com"` → `"<p>info@example.com</p>\n"`; `"- [x] 済み"` → `"<ul>\n<li>[x] 済み</li>\n</ul>\n"`.
  - `email_autolink_gets_mailto_once`: `"<foo@bar.example>"` → `"<p><a href=\"mailto:foo@bar.example\">foo@bar.example</a></p>\n"`; `"[x](mailto:a@b.c)"` contains `href="mailto:a@b.c"` and not `mailto:mailto:`.
  - `safe_url_matches_ts`: `https://example.com/?a=1&b=2` → itself; `/お知らせ` → `/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B`; `a"b c` → `a%22b%20c`; `%41` → `%41`; `tel:+81` and `mailto:x@y` → themselves; `1http:x` and `./a:b` → themselves (no scheme); `javascript:x`, `JaVaScRiPt:x`, ` javascript:x`, `java\tscript:x`, `\u{80}javascript:x`, `data:x`, `vbscript:x`, `file:///x` → `None`.
  - `unsafe_links_and_images`: `"[x](javascript:alert(1))"` → `"<p>x</p>\n"`; `"![a <b](javascript:x)"` → `"<p>a &lt;b</p>\n"`; `"[x](javascript&colon;alert(1))"` → `"<p>x</p>\n"`.
  - `raw_html_is_text`: `"<b>x</b>"` → `"<p>&lt;b&gt;x&lt;/b&gt;</p>\n"`; `"<div>x</div>"` contains no `<div`.
  - `table_shape`: `"| a | b |\n|:-|-:|\n| 1 | 2 |"` → `"<table>\n<thead>\n<tr>\n<th align=\"left\">a</th>\n<th align=\"right\">b</th>\n</tr>\n</thead>\n<tbody><tr>\n<td align=\"left\">1</td>\n<td align=\"right\">2</td>\n</tr>\n</tbody></table>\n"`; `"| a | b |\n|---|---|"` → `"<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n</table>\n"` (both are marked 18's exact output).
  - `image_alt_plain_text_and_entities`: `"![a **b**](/x.png \"t\")"` → `"<p><img src=\"/x.png\" alt=\"a b\" title=\"t\"></p>\n"`; `"&copy;"` → `"<p>©</p>\n"`; `""` → `""`.
- [ ] **Step 2: Run** `cd worker/md2html && PATH="$HOME/.cargo/bin:$PATH" rustup toolchain install && PATH="$HOME/.cargo/bin:$PATH" cargo test` — Expected: FAIL (no `to_html`).
- [ ] **Step 3: Implement `lib.rs`** from the spike's pulldown writer, changed per the Global Constraints' output rules and the ledger's Rust side: options without task lists plus `ENABLE_SUBSCRIPT`; `SoftBreak` and `HardBreak` → `<br>`; `<tbody>` with no newline after it, `</tbody></table>`; `mailto:` prefixed before `safe_url`; subscript → `~`…`~`; the ABI with boxed output and the packed return. A header comment says what the module is, that `scripts/build-md2html.mjs` rebuilds it, and that the output rules live in the design doc.
- [ ] **Step 4: Run** `cargo test` (as in Step 2) — Expected: PASS.
- [ ] **Step 5: Write `scripts/build-md2html.mjs`.** Runs `cargo build --release --locked --target wasm32-unknown-unknown` in `worker/md2html` with `RUSTFLAGS="--remap-path-prefix=<crate dir>=/md2html --remap-path-prefix=<CARGO_HOME or ~/.cargo>=/cargo"`, copies `target/wasm32-unknown-unknown/release/md2html.wasm` to `worker/src/core/md2html.wasm`, runs the ledger's self-checks with `WebAssembly.Module.exports/imports`, prints the size. Header comment: when to run it (only after changing the crate), that it needs the pinned toolchain, and that it is not part of `npm run build`.
- [ ] **Step 6: Build twice and compare.** `PATH="$HOME/.cargo/bin:$PATH" node scripts/build-md2html.mjs && shasum worker/src/core/md2html.wasm && PATH="$HOME/.cargo/bin:$PATH" node scripts/build-md2html.mjs && shasum worker/src/core/md2html.wasm` — Expected: same hash both times; size about 270 KB; `grep -c "$HOME" worker/src/core/md2html.wasm` prints `0`.
- [ ] **Step 7: CI job** in `ci.yml`, after `php74`:

```yaml
  # The committed worker/src/core/md2html.wasm must be what its Rust source builds.
  md2html:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22.x
      - run: rustup toolchain install
        working-directory: worker/md2html
      - run: cargo test
        working-directory: worker/md2html
      - run: node scripts/build-md2html.mjs
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: md2html.wasm
          path: worker/src/core/md2html.wasm
      - run: git diff --exit-code worker/src/core/md2html.wasm
```

- [ ] **Step 8: Commit** (crate, lock, toolchain file, script, `.wasm`, `.gitignore`, CI) `feat: md2html crate (pulldown-cmark + femtocms's HTML writer) and its committed WASM build`

### Task 3: renderMarkdown runs the WASM module; marked leaves

**Files:**
- Modify: `worker/src/core/markdown.ts`, `worker/src/client-modules.d.ts` (`declare module "*.wasm"` → default `WebAssembly.Module`), `worker/wrangler.jsonc` (a `CompiledWasm` rule for `**/*.wasm` only if the import fails without it), `package.json` + `package-lock.json` (drop `marked`), `cli/test/deploy.test.ts` (drop `"marked"` from the bundled-only list)
- Test: `worker/test/md2html.test.ts`, `worker/test/present.test.ts`, any existing worker test whose expectation a decided rule changes

**Interfaces:**
- Consumes: the WASM exports (Task 2), the fixtures (Task 1).
- Produces (`markdown.ts`): `renderMarkdown(md: string): string` (same signature), `mediaIdsIn`, `rewriteMediaLinks` unchanged; new `md2htmlMemoryBytes(): number`.

- [ ] **Step 1: Write the failing tests** in `md2html.test.ts`:
  - `describe("japanese")` with exact outputs: `"10~20人、30~40人"` → `"<p>10~20人、30~40人</p>\n"`; `"~~旧価格~~"` → `"<p><del>旧価格</del></p>\n"`; `"https://example.com/です"` → `"<p>https://example.com/です</p>\n"`; `"info@example.com"` → `"<p>info@example.com</p>\n"`; `"<https://example.com>"` → `"<p><a href=\"https://example.com\">https://example.com</a></p>\n"`; `"- [x] 済み"` → `"<ul>\n<li>[x] 済み</li>\n</ul>\n"`; `"1行目\n2行目"` → `"<p>1行目<br>2行目</p>\n"`; `"```\n1行目\n2行目\n```"` → `"<pre><code>1行目\n2行目\n</code></pre>\n"`.
  - `it("mailto")`: `"<foo@bar.example>"` → `"<p><a href=\"mailto:foo@bar.example\">foo@bar.example</a></p>\n"`.
  - `describe("glue")` (Review Focus 1–3): `an output that grows memory is read whole` — `renderMarkdown("&".repeat(2_000_000))` equals `"<p>" + "&amp;".repeat(2_000_000) + "</p>\n"`; `multibyte text round-trips exactly` — `s = "😀𠮷あé́".repeat(1000)` gives `"<p>" + s + "</p>\n"`; `empty and blank bodies render nothing` — `""` and `"   \n\n"` give `""`.
  - `marked parity`: fill `PARITY_CHANGES` with every item that hits a decided rule, each with its rule (ledger) and the new exact HTML (e.g. `改行1回` → `"<p>1行目<br>2行目</p>\n"`, rule "single newline is <br>").
  - `present.test.ts`: `an entity reference such as javascript&colon; is disabled by escaping &` becomes `an entity reference such as javascript&colon; is decoded and the link dropped`: output `"<p>x</p>\n"` (comment: rule "entities decoded before the URL check"). `Markdown media links` gains `media links in tables, quotes and autolinks are rewritten` (Review Focus 5): body `| ![x](/media/${ID} "t") |\n|---|\n\n> [a](/media/${ID}?x=1&y=2)\n\n<https://cms.test/media/${ID}>`; `html.body` contains `<img src="https://cms.test/media/${ID}/a.png?v=1" alt="x" title="t">`, `<a href="https://cms.test/media/${ID}/a.png?v=1">a</a>` and `<a href="https://cms.test/media/${ID}/a.png?v=1">https://cms.test/media/${ID}</a>`; `mediaIdsIn(renderMarkdown(body), "https://cms.test")` is `{ID}`.
- [ ] **Step 2: Run** `npx vitest run worker/test/md2html.test.ts worker/test/present.test.ts` — Expected: FAIL (marked still renders).
- [ ] **Step 3: Implement.** `markdown.ts` imports `./md2html.wasm`, instantiates lazily on first `renderMarkdown`, encodes with one `TextEncoder`, decodes with one `TextDecoder`, follows the ledger's glue rules (byte lengths, re-read `memory.buffer` after `render`, `dealloc` the input, `free_output` the output, drop the instance on error). Remove `Marked`, the TS `safeUrl`, `title`; keep `escapeHtml` for `rewriteMediaLinks`; update the `ATTR_RE` comment (double-quoted, as the writer always writes). `npm uninstall marked`.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS except existing expectations that pinned marked's output where a decided rule changes it. Change only those, each with a comment naming the rule; any other failure is a writer bug: fix `lib.rs`, rebuild with `scripts/build-md2html.mjs`, re-run Task 2's `cargo test`. `site bodies` must pass with no exception.
- [ ] **Step 5: Run** `npm run typecheck && npx vitest run --project worker && grep -rn "marked" worker/src package.json` — Expected: PASS; grep prints nothing (comments included).
- [ ] **Step 6: Commit** `feat: renderMarkdown uses the md2html WASM writer; single newlines are line breaks, bare URLs and task lists are text; marked removed`

### Task 4: The WASM module in every runtime (build, Build Output, femtocms dev)

**Files:**
- Modify: `scripts/build-worker.mjs`, `cli/src/deploy/site-config.ts` (`bundledPaths`), `cli/src/deploy/build-output.ts`, `cli/src/local-runner.ts` (`RunnerConfig`, module list), `cli/src/deploy/local-server.ts` (`runnerConfig`), `cli/src/commands/deploy.ts` (`assertBundled`)
- Test: `cli/test/build-output.test.ts`, `cli/test/local-server.test.ts`, `cli/test/local-runner.test.ts`, `cli/test/deploy.test.ts` ("built worker bundle")

**Interfaces:**
- Consumes: `worker/src/core/md2html.wasm` imported by `markdown.ts` (Task 3).
- Produces: `dist/worker/{index.js, md2html.wasm}` with `index.js` importing `"./md2html.wasm"`; `bundledPaths(): { main: string; wasm: string; migrationsDir: string; runner: string }` (`wasm` = `dist/worker/md2html.wasm`); `RunnerConfig.wasm: string`; Build Output `bundle/md2html.wasm` and manifest `modules: { "index.js": { type: "esm" }, "md2html.wasm": { type: "wasm" } }`.

- [ ] **Step 1: Write the failing tests.**
  - `build-output.test.ts`: `writes the worker config…` expects the two-module manifest; `copies the bundled worker byte for byte` also compares `bundle/md2html.wasm` with `bundledPaths().wasm`; `leaves no stale files…` lists `workers/default/bundle/md2html.wasm` too.
  - `local-server.test.ts` `runnerConfig`: the expected object gains `wasm: bundledPaths().wasm`.
  - `deploy.test.ts` "built worker bundle" (skipIf no dist): `dist/worker/md2html.wasm` equals `worker/src/core/md2html.wasm` byte for byte, and the set of `from "./…"` specifiers in `index.js` is exactly `["./md2html.wasm"]`.
  - `local-runner.test.ts`, inside the first `local runner` describe after the migration test: `renders Markdown with the bundled WASM module` — with key `K`, `POST /api/collections` `{ name: "md", fields: [{ name: "body", type: "markdown" }] }`, `POST /api/md` `{ data: { body: "1行目\n2行目" } }`, then `GET /api/md/<id>` (admin) has `html.body === "<p>1行目<br>2行目</p>\n"`. Every `serveConfig` gains `wasm`.
- [ ] **Step 2: Run** `npm run build:worker; npx vitest run cli/test/build-output.test.ts cli/test/local-server.test.ts cli/test/deploy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `build-worker.mjs`: after the dry run, rename the one emitted `<hash>-md2html.wasm` to `md2html.wasm`, rewrite its import line to `"./md2html.wasm"`, keep the `.client.js` inlining; self-check fails if `md2html.wasm` is missing, differs from `worker/src/core/md2html.wasm`, or `index.js` imports any other sibling module; update the header comment (index.js plus one WASM module; drop the stale `no_bundle` remark); the summary line names the WASM size. Then `bundledPaths`, `writeBuildOutput` (copy + manifest), `RunnerConfig`/`runnerConfig`, the runner's module list (ledger), `assertBundled`.
- [ ] **Step 4: Run** `npm run build:worker && npm run build && npx vitest run cli/test` — Expected: PASS (the runner test proves miniflare loads the module list).
- [ ] **Step 5: Check by hand.** `npm pack --dry-run 2>&1 | grep md2html` — Expected: `dist/worker/md2html.wasm` listed, `worker/md2html` not. In an empty temp folder, `node <repo>/dist/cli/index.js dev` in the background, create a markdown entry with the printed key (curl, as in the test) and read its `html`: `<br>` present; stop dev by its PID.
- [ ] **Step 6: Run the gate** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 7: Commit** `feat: ship md2html.wasm beside the Worker (dist, Build Output manifest, femtocms dev module list)`

### Task 5: CommonMark spec, safety and robustness tests

**Files:**
- Create: `worker/test/fixtures/markdown/commonmark-0.31.2.json`, `worker/test/fixtures/inert.ts`
- Modify: `worker/test/md2html.test.ts`; `worker/md2html/src/lib.rs` and `worker/src/core/md2html.wasm` only if a test finds a writer bug

**Interfaces:**
- Consumes: `renderMarkdown`, `md2htmlMemoryBytes` (Task 3).
- Produces (`inert.ts`): `assertInert(html: string): void` — throws unless every tag is in `p a img em strong del code pre ul ol li table thead tbody tr th td blockquote h1 h2 h3 h4 h5 h6 br hr`, every attribute in `href src alt title align class start`, every attribute value double-quoted, and every `href`/`src`, decoded as a browser would (named, decimal and hex entities including `&colon;` `&Tab;` `&NewLine;`), with `[\u0000- \u007f-\u009f]` removed, has no scheme or one of http, https, mailto, tel; any `<` left in text outside a recognised tag also throws.

- [ ] **Step 1: Vendor the spec.** In the scratchpad, `npm i commonmark-spec@0.31.2`, write `require("commonmark-spec").tests` to the fixture (ledger format, `→` → `\t`). Expected: 652 examples, numbers 1–652.
- [ ] **Step 2: Write the tests** in `md2html.test.ts`:
  - `spec examples`: `examples` has length 652; each example compared as the ledger says, with `SPEC_EXCEPTIONS: Record<Rule, number[]>` (empty at first) and the per-rule transforms; also `assertInert` on every output.
  - `safety`: `it.each` over the spike's 35 inputs (spike report §5; the list is in the spike's `safety.mjs`, reproduced here) plus six more, each `assertInert(renderMarkdown(md))`; and `expect(html).not.toMatch(/<input/)`.

```js
["[x](<java\tscript:alert(1)>)", "[x](<java\nscript:alert(1)>)", "![x](<data:image/svg+xml,<svg onload=alert(1)>>)",
 "![x](data:image/svg+xml,%3Csvg%20onload=alert(1)%3E)", "[x](java&Tab;script:alert(1))", "[x](< javascript:alert(1)>)",
 "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](java\tscript:alert(1))", "[x](javascript&colon;alert(1))",
 "[x](&#106;avascript:alert(1))", "[x](java%0ascript:alert(1))", "[x](data:text/html,<script>alert(1)</script>)",
 "![x](data:image/svg+xml,<svg onload=alert(1)>)", "![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)", "[x](vbscript:msgbox(1))",
 "<javascript:alert(1)>", "[x][r]\n\n[r]: javascript:alert(1)", "![x][r]\n\n[r]: javascript:alert(1)", "<script>alert(1)</script>",
 "a <script>alert(1)</script> b", "<img src=x onerror=alert(1)>", "text <img src=x onerror=alert(1)> text",
 "[a <b onmouseover=alert(1)>b</b> c](https://example.com)", "[x](https://example.com \"a\\\"b\" )",
 "[x](https://example.com \"a&quot; onmouseover=&quot;alert(1)\")", "![a\"onerror=\"alert(1)](/x.png)",
 "[x](<https://e.com/a\"onmouseover=\"alert(1)>)", "www.javascript:alert(1)", "[x](file:///etc/passwd)", "[x](//evil.example/x)",
 "<iframe src=\"javascript:alert(1)\"></iframe>", "```html\n<script>alert(1)</script>\n```", "| a |\n|---|\n| <script>alert(1)</script> |",
 "<JAVASCRIPT:alert(1)>",
 // six more
 "[x](<javascript:alert(1)>)", "[x](  javascript:alert(1))", "<a href=\"javascript:alert(1)\">x</a>", "[x](javascript:alert(1) \"t\")",
 "![x](JaVaScRiPt:alert(1))", "- [x] <input type=checkbox onclick=alert(1)>"]
```

  - `robustness`: a seeded PRNG (mulberry32, seed 18) builds 2,000 strings of length 0–400 from `* _ ~ \` [ ] ( ) < > ! # | - + = : \\ & ; \n \t`, space, `a`, `1`, `日本語`, `\u0000`, `\ud800`, `&copy;`, `javascript:`, `http://`; each renders without throwing and passes `assertInert`. Then `>`×10,000 + `a`, `[`×10,000 + `a`, `*`×10,000 + `a` + `*`×10,000, 1,000 nested list levels (`" ".repeat(2 * i) + "- a"` joined by `\n`), and a ~2 MB body (`"## 見出し\n\n本文 **強調** [リンク](https://example.com) です。\n\n"` repeated) each render without throwing. `memory stays bounded` per the ledger. `alternating sizes give the same output as single renders` (Review Focus 4): record `renderMarkdown(x)` for the 2 MB body, `"a"`, `"# 見出し"` and a 1 KB body; then render them in the order big, a, 1 KB, big, `# 見出し`, a and compare each with its record.
- [ ] **Step 3: Run** `npx vitest run worker/test/md2html.test.ts` — Expected: FAIL in `spec examples` (no exceptions listed yet), anything else is a writer bug.
- [ ] **Step 4: Classify.** For each failing example, read input, spec HTML and ours; list it under the rule that explains the whole difference (ledger) and confirm the transform makes it equal. A difference no rule explains is a writer bug: fix `lib.rs`, rebuild (`scripts/build-md2html.mjs`), re-run `cargo test` and the parity tests. Put a one-line comment by every `unsafeUrl` and `gfm` number.
- [ ] **Step 5: Run** `npx vitest run --project worker && (cd worker/md2html && PATH="$HOME/.cargo/bin:$PATH" cargo test)` — Expected: PASS. If the `.wasm` changed, also `git diff --stat` shows it rebuilt by the script (twice-build hash equal as in Task 2 Step 6).
- [ ] **Step 6: Commit** `test: CommonMark 0.31.2 examples, safety and robustness of the md2html writer`

### Task 6: Page descriptions keep a space at line breaks

**Files:**
- Modify: `worker/src/render/head.ts` (`describeEntry`)
- Test: `worker/test/site-serve.test.ts`

**Interfaces:**
- Produces: `describeEntry(document, item)` unchanged in signature; `<br>` reads as a space.

- [ ] **Step 1: Write the failing tests** in `site-serve.test.ts`: `describeEntry reads a <br> as a space` — `parseHTML("<!DOCTYPE html><html><head></head><body></body></html>").document` from linkedom, `describeEntry(document, { html: { body: "<p>line one<br>line two</p>\n" } })` → `"line one line two"`; and end to end, an entry with body `"line one\nline two"` (no description field value) served through `ARTICLE` has `<meta name="description" content="line one line two">`.
- [ ] **Step 2: Run** `npx vitest run worker/test/site-serve.test.ts` — Expected: FAIL (`"line oneline two"`).
- [ ] **Step 3: Implement** per the ledger (replace each `br` in the box by a `" "` text node before `textContent`); the doc comment says why.
- [ ] **Step 4: Run** `npx vitest run worker/test/site-serve.test.ts worker/test-dom` — Expected: PASS.
- [ ] **Step 5: Commit** `fix: page descriptions read a line break as a space`

### Task 7: Reference, MCP instructions, guide and CHANGELOG

**Files:**
- Modify: `docs/reference.md`, `worker/src/mcp/server.ts` (`STEP_DRAFT`), `worker/test/fixtures/mcp-instructions.ts` (same sentence), `cli/src/commands/guide.ts`, `cli/test/guide.test.ts`, `CHANGELOG.md`

**Interfaces:**
- Consumes: the behaviour of Tasks 3–6.

- [ ] **Step 1: Write the failing test.** `guide.test.ts`: `the guide says how to write links and that a single newline is a line break` — the news guide contains ``write links as `[text](url)` or `<url>`; a single newline is a line break``. The MCP oracle (`mcp-instructions.ts`) gets the sentence in its `STEP_DRAFT` copy: `Markdown fields take Markdown (write links as \`[text](url)\` or \`<url>\`; a single newline is a line break); image and file fields take a media id …`.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/guide.test.ts worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Write.**
  - `server.ts` `STEP_DRAFT` as the oracle; `guide.ts` appends the sentence to the step-3 "Other flags" line (no new line).
  - Reference: a `### Markdown` subsection after `### Fields`, linked from the `markdown` row of the field table, saying (spec, Docs): supported — CommonMark, GFM tables and `~~strikethrough~~`; not supported — bare URLs, `www.` and e-mail addresses are not turned into links, task lists (`- [x]` stays text), single-`~` strikethrough; a single newline inside a paragraph is a line break, a blank line starts a new paragraph, code blocks keep their lines; write links as `[text](url)` or `<url>`; raw HTML is shown as text and links or images with schemes other than http, https, mailto, tel are dropped; image alt is plain text; two surprises: a line like `[注1]: 補足` is a link definition and disappears, and a line starting with four spaces is a code block. The embed line "Markdown HTML is produced by the CMS…" and line 45 stay true; check the reference for any sentence that says marked or describes bare-URL linking.
  - CHANGELOG `## Unreleased`, in this order:
    - `### Action needed` — the four bullets of the spec's "Controller's call" verbatim, then one sentence that 0.18.0 does not search entries for these itself: an AI can (list the Markdown fields and look for them).
    - `### Changed` — **Markdown is rendered by femtocms's own renderer** (pulldown-cmark compiled to WASM, the HTML writer is femtocms's): speed on real Workers (spike numbers: 100 entries of ~1 KB, median CPU 11 ms → 1 ms, p90 19 → 3 ms; first request in a fresh isolate 53–144 ms → 9–23 ms; the controller replaces them with the acceptance numbers at release); output is the same as 0.17 for ordinary content (the 16 bodies of femtocms.yjm.app are byte-identical); the visible changes: single newlines become `<br>`; bare URLs and e-mail addresses are no longer links; `- [ ]` lists are plain text; `~` alone no longer strikes through (`10~20人` keeps its tildes); `&copy;`-style entities come out as characters; image alt text is plain text; a link whose URL hides a scheme behind an entity (`javascript&colon;`) is dropped instead of written inert. Page descriptions (`describeEntry`, `femtocms/render`) read a line break as a space: upgrade `femtocms/render` in your own project to get it. `marked` is no longer used.
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test/guide.test.ts worker/test/mcp.test.ts`, then `grep -n "marked" docs/reference.md README.md` — Expected: PASS; grep prints nothing.
- [ ] **Step 5: Run the gate** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 6: Commit** `docs: Markdown section, link and line-break advice for AI, 0.18.0 CHANGELOG with action needed`

---

## Release (controller, not a plan task)

After the final review: the real-Cloudflare acceptance of the spec ("Acceptance on real Cloudflare": a throwaway `femtocms-accept018-<suffix>` site from `npm pack`, 200 entries, CPU via `wrangler tail` against a 0.17.1 site seeded the same way, media links, `femtocms dev`, `upgrade` from 0.17.1, a PHP-hosted page, then destroy everything and never touch femtocms-site, daiwa-cms or 6kd-shop-cms), the measured numbers into the CHANGELOG, the version bump, the release date, and the tag.
