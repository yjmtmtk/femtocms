# femtocms 0.18.1 design: emphasis next to Japanese punctuation (CJK-friendly emphasis)

Short design (small change). Owner approved the approach on 2026-12-16.

## Why

A site owner reported two news entries where `**` showed as text:
`会場は**「まあぶオートキャンプ場」**です`. CommonMark's flanking rules decide whether a `**` run can
open or close emphasis by looking at its neighbours. A closing `**` right after punctuation (`」`, `）`,
`%`, `！`) must be followed by whitespace or punctuation. English puts a space there; Japanese, Chinese
and Korean do not, so emphasis fails. 0.16 and 0.17 (marked) behaved the same as 0.18 (pulldown-cmark):
this is not a regression, but it bites every Japanese writer and every AI that writes `**「…」**`.

The markdown-cjk-friendly specification (https://github.com/tats-u/markdown-cjk-friendly) fixes it by
treating a neighbouring CJK character like whitespace or punctuation in the flanking checks. comrak
(`extension.cjk_friendly_emphasis`), Markdig, GitLab, remark, markdown-it, marked and micromark adopt it.
pulldown-cmark does not (issue #846: the maintainer would accept it only as an extension).

## Goals

- `**…**`, `*…*` and `~~…~~` work when their inner edge is CJK or ASCII punctuation and the outer
  neighbour is a CJK character: `「」『』【】（）〈〉《》〔〕［］｛｝“”‘’ () [] "" ''`, `！？。…％★🎉` etc.
  (owner checked a table of these with marked-cjk-friendly; every case that failed now bolds).
- Everything that renders today renders the same: all text without a CJK neighbour (English, `2 * 3 * 4`),
  the CommonMark 0.31.2 fixture (652 examples, our pinned HTML), the 16 femtocms.yjm.app bodies and the
  marked-parity fixture stay byte-identical.
- The two reported entries render bold without being rewritten.

## Non-goals

- `__…__` / `_…_` next to CJK stays as CommonMark has it (the intraword rule for `_` protects names such as
  `file_name`; the spec keeps it, and marked-cjk-friendly leaves `__「重要」__です` as text). Follow the spec.
- No option, no setting: it applies to every site, like the 0.18.0 line-break rule.
- No API, CLI or MCP change. No change to the HTML writer or the safety rules.

## Approach (owner picked 1)

1. **Patch pulldown-cmark (picked).** Vendor pulldown-cmark 0.13.6 into the repo and change only its two
   flanking functions (`delim_run_can_open`, `delim_run_can_close` in `src/firstpass.rs`) plus a CJK
   character table, following the markdown-cjk-friendly spec. Cost: the repo carries a pulldown-cmark copy;
   upgrading it means re-applying a small, documented patch.
2. Switch to comrak with `cjk_friendly_emphasis`: one setting, but about half the speed of pulldown-cmark
   and 0.18.0's parity work would be redone.
3. Do not fix; warn on save when rendered HTML still shows `**`: display stays broken.

## Decided

- **Vendoring:** `worker/md2html/vendor/pulldown-cmark/` holds pulldown-cmark 0.13.6 as published on
  crates.io (keep `LICENSE`, `Cargo.toml`, `src/`, `build.rs` if the build needs it; drop `examples/`,
  `tests/`, benches). `worker/md2html/Cargo.toml` uses it through `[patch.crates-io]` (or a path
  dependency), still `default-features = false`. A `README.md` beside it names the upstream version, the
  spec and its commit/version used, and how to re-apply; the diff against upstream is also kept as
  `cjk-friendly.patch` so a reviewer sees exactly what changed.
- **Rules:** port the spec, not an approximation. That includes its CJK ranges (`ranges.md`), the
  ideographic variation selectors (U+E0100–E01EF) and the non-emoji variation selectors (U+FE00–FE0E)
  that must be skipped when looking at the previous character, and the ambiguous quotes
  (U+2018, U+2019, U+201C, U+201D) rule. Apply it to `*` and to `~~` strikethrough (the spec has a GFM
  strikethrough variant). Leave `_` as the spec says. comrak 1.4.0's implementation
  (`src/parser/inlines/cjk.rs` and its flanking code) is a reference; the spec wins where they differ.
- **Build:** the reproducible build (rust-toolchain.toml, `scripts/build-md2html.mjs`, RUSTC_WRAPPER with the
  fixed Linux host) stays as is. Path dependencies are hashed differently from registry ones; the CI
  `md2html` job must still rebuild byte-identical. Commit the rebuilt `worker/src/core/md2html.wasm`.
- **Tests:**
  - Rust: port the spec's test cases (and comrak's `src/tests/cjk_friendly_emphasis.rs` cases) into
    `cargo test`.
  - JS (`worker/test`): the owner's tables as fixtures: the 15 bracket pairs in the three positions
    (`**「重要」**です`, `これは**「重要」**`, `これは**「重要」**です`), the punctuation list
    (`**注意！**です`, `**本当？**です`, `**以上。**次へ`, `**続く…**です`, `**１００％**です`,
    `**おすすめ★**です`, `**祝🎉**です`), `*「強調」*です`, `~~「旧価格」~~です`, the reported
    sentences, and the unchanged ones (`__「重要」__です` stays text, `2 * 3 * 4 です`,
    `He said **"hello"**world` stays text, `これは**重要**です`).
  - Existing fixtures (CommonMark 652, site bodies, marked parity, safety inputs, memory) unchanged.
- **Docs:** `docs/reference.md` `### Markdown` gets one sentence (emphasis works next to Japanese/Chinese/
  Korean punctuation; `__` does not). CHANGELOG `## Unreleased` → `### Changed`; no "Action needed" (text
  that showed `**` now shows bold, which is what the writer meant).
- **Version:** 0.18.1, bumped at release (not in the branch).

## Left to the builder

File layout inside the vendored crate, how the CJK table is generated or written, test file names,
whether the patch is an `Options` flag (always on in our wrapper) or unconditional.

## Acceptance

Gate (`npm run build:worker && npm run typecheck && npm test && npm run build`, `cargo test`), the CI
`md2html` rebuild, then a throwaway site on real Cloudflare: an entry with the reported sentences renders
`<strong>` on the article page, the list and the feed; destroy it afterwards.
