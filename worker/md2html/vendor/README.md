# Vendored pulldown-cmark

`pulldown-cmark/` is pulldown-cmark **0.13.6** as published on crates.io (MIT, see `pulldown-cmark/LICENSE`):
`LICENSE`, `Cargo.toml`, `build.rs` and `src/`, byte for byte, plus one patch, `cjk-friendly.patch`. The upstream
`examples/`, `tests/`, `README.md`, `Cargo.lock`, `Cargo.toml.orig` and `.cargo_vcs_info.json` are left out; cargo
builds only the library of a path dependency, so the `[[example]]` and `[[test]]` entries in `Cargo.toml` are never
used. `worker/md2html/Cargo.toml` uses the copy as a path dependency (`default-features = false`, as before).

## The patch: CJK-friendly emphasis

CommonMark's flanking rules decide whether a run of `*` can open or close emphasis from its neighbours. A closing
`**` right after punctuation must be followed by whitespace or punctuation, so `会場は**「まあぶオートキャンプ場」**です`
shows its asterisks: Chinese, Japanese and Korean put no space there. The markdown-cjk-friendly specification fixes
it by treating a neighbouring CJK character like whitespace or punctuation. pulldown-cmark does not implement it
(upstream issue #846), so femtocms patches it.

- Specification: https://github.com/tats-u/markdown-cjk-friendly, `specification.md` and `ranges.md` (Unicode 18)
  at commit `caa37236186e0d294cd6da255a1bdde81dbc0f50` (2026-09-19, the last change to either file; still current
  at `main` `3e5ccf50d5ea15aab84dd2e0f35f29b7b1247bdd`, 2026-12-16).
- `src/cjk.rs` (new): the spec's CJK character ranges (ranges.md "CJK characters", the same 64 ranges as comrak
  1.4.0), the non-emoji variation selectors U+FE00–U+FE0E that are skipped when looking at the character before a
  run, ideographic variation selectors U+E0100–U+E01EF, and U+2018/U+2019/U+201C/U+201D followed by U+FE01 counting
  as CJK punctuation.
- `src/firstpass.rs`, `delim_run_can_open` / `delim_run_can_close`: for `*`, the spec's left- and right-flanking
  rules; for `~~`, its right-flanking rule when closing (pulldown-cmark already lets `~~` open before anything but
  whitespace, which covers everything the spec allows); for `_`, the spec's "preceded by a Unicode punctuation
  sequence" (punctuation, optionally followed by a variation selector) when opening. Nothing else changes: `_`
  still cannot open or close inside a word next to CJK (`__「重要」__です` stays text), and a single `~`, `^` and the
  smart-punctuation quotes are untouched. The rules are always on; there is no `Options` flag.
- `src/lib.rs`: `mod cjk;`.

Text without CJK characters or variation selectors renders exactly as upstream does. Around variation
selectors (U+FE00–U+FE0E, U+E0100–U+E01EF) the spec changes what CommonMark does in both directions: for example
`**♠︎**A` (U+2660 U+FE0E) stays text, where CommonMark sees the selector as a letter and bolds it, while
`♠︎_x_` now renders italic.

Tests: `worker/md2html/src/cjk_tests.rs` (the spec repository's test cases in `worker/md2html/testdata/cjk-friendly`,
with its reference implementation's output, plus comrak 1.4.0's cases) and `worker/test/md2html-cjk.test.ts`.

## Upgrading pulldown-cmark

1. Replace `pulldown-cmark/` with the new version's `LICENSE`, `Cargo.toml`, `build.rs` and `src/` (from
   `~/.cargo/registry/src/*/pulldown-cmark-<version>/` after `cargo fetch`, or the `.crate` file).
2. Re-apply the patch: `patch -p1 -d worker/md2html/vendor/pulldown-cmark < worker/md2html/vendor/cjk-friendly.patch`.
   If the flanking functions moved, port the same changes by hand.
3. Update the version in `worker/md2html/Cargo.toml` and this file, then regenerate the patch from a clean copy:
   `diff -ruN a b > cjk-friendly.patch` with `a` a copy of only the upstream `LICENSE`, `Cargo.toml`, `build.rs`
   and `src/` (not the whole crate, or the patch would delete `examples/`, `tests/` and the rest), and `b` this
   directory's `pulldown-cmark/`.
4. `cargo test` in `worker/md2html`, `node scripts/build-md2html.mjs`, and the JS tests.
