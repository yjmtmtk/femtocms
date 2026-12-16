//! CJK-friendly emphasis (docs/superpowers/specs/2026-12-16-femtocms-0-18-1-cjk-emphasis-design.md): `**`, `*` and
//! `~~` next to Chinese, Japanese and Korean text, following https://github.com/tats-u/markdown-cjk-friendly. The
//! files in testdata/cjk-friendly are that repository's test cases with its reference implementation's output
//! (see worker/md2html/vendor/README.md for the commit).

use super::to_html;

fn p(inner: &str) -> String {
    format!("<p>{inner}</p>\n")
}

#[track_caller]
fn same(md: &str, html: &str) {
    assert_eq!(to_html(md), html, "{md:?}");
}

/// Every paragraph of a test-case file renders as the reference implementation's output.
#[track_caller]
fn testdata(md: &str, html: &str) {
    let got = to_html(md);
    for (n, (g, w)) in got.lines().zip(html.lines()).enumerate() {
        assert_eq!(g, w, "paragraph {}", n + 1);
    }
    assert_eq!(got.trim_end(), html.trim_end());
}

#[test]
fn spec_strong() {
    testdata(include_str!("../testdata/cjk-friendly/strong.md"), include_str!("../testdata/cjk-friendly/strong.html"));
}

#[test]
fn spec_korean() {
    testdata(include_str!("../testdata/cjk-friendly/korean.md"), include_str!("../testdata/cjk-friendly/korean.html"));
}

#[test]
fn spec_pseudo_emoji() {
    testdata(
        include_str!("../testdata/cjk-friendly/pseudo-emoji.md"),
        include_str!("../testdata/cjk-friendly/pseudo-emoji.html"),
    );
}

#[test]
fn spec_non_bmp_punctuation_is_not_cjk() {
    testdata(include_str!("../testdata/cjk-friendly/non-bmp.md"), include_str!("../testdata/cjk-friendly/non-bmp.html"));
}

#[test]
fn spec_underscore_after_punctuation_with_variation_selector() {
    testdata(
        include_str!("../testdata/cjk-friendly/underscore-cjk-punct.md"),
        include_str!("../testdata/cjk-friendly/underscore-cjk-punct.html"),
    );
}

#[test]
fn spec_gfm_strikethrough() {
    testdata(
        include_str!("../testdata/cjk-friendly/gfm-strikethrough.md"),
        include_str!("../testdata/cjk-friendly/gfm-strikethrough.html"),
    );
}

#[test]
fn spec_strikethrough_after_text_presentation_selector() {
    // U+2660 is East Asian Width A: with U+FE0E it is a non-CJK punctuation sequence.
    same("~~\u{2660}\u{fe0e}~~漢", &p("<del>\u{2660}\u{fe0e}</del>漢"));
    same("~~\u{2660}\u{fe0e}~~A", &p("~~\u{2660}\u{fe0e}~~A"));
    same("**\u{2660}\u{fe0e}**漢", &p("<strong>\u{2660}\u{fe0e}</strong>漢"));
    same("**\u{2660}\u{fe0e}**A", &p("**\u{2660}\u{fe0e}**A"));
}

#[test]
fn spec_does_not_loosen_core_markers() {
    same("a*_*", &p("a*_*"));
    same("*x_*a", &p("*x_*a"));
    same("a**_**", &p("a**_**"));
    same("**x_**a", &p("**x_**a"));
}

#[test]
fn spec_readme_example() {
    same(
        "**このアスタリスクは強調記号として認識されず、そのまま表示されます。**この文のせいで。\n\n\
         **这些星号不会被识别为强调标记，而是就这么原样显示出来。**都是因为这个句子。\n\n\
         **이 애스터리스크는 이 괄호(parenthesis)**가 있는 바람에 강조 기호로 인식되지 않고 그대로 표시됩니다.",
        "<p><strong>このアスタリスクは強調記号として認識されず、そのまま表示されます。</strong>この文のせいで。</p>\n\
         <p><strong>这些星号不会被识别为强调标记，而是就这么原样显示出来。</strong>都是因为这个句子。</p>\n\
         <p><strong>이 애스터리스크는 이 괄호(parenthesis)</strong>가 있는 바람에 강조 기호로 인식되지 않고 그대로 표시됩니다.</p>\n",
    );
}

/// comrak 1.4.0's src/tests/cjk_friendly_emphasis.rs cases not already in testdata.
#[test]
fn comrak_cases() {
    same("**true。︁**false", &p("<strong>true。︁</strong>false"));
    same("禰󠄀**(ね)**豆子", &p("禰󠄀<strong>(ね)</strong>豆子"));
    same("〽︎**(庵点)**は、", &p("〽︎<strong>(庵点)</strong>は、"));
    same("大塚︀**(U+585A U+FE00)** 大塚**(U+FA10)**", &p("大塚︀<strong>(U+585A U+FE00)</strong> 大塚<strong>(U+FA10)</strong>"));
}

#[test]
fn ideographic_variation_selector_before_opener() {
    // 葛 U+845B + U+E0100: the run after it is preceded by an Ideographic Variation Selector.
    same("葛\u{e0100}**(かつ)**です", &p("葛\u{e0100}<strong>(かつ)</strong>です"));
}

#[test]
fn ambiguous_quote_with_fe01_is_cjk_punctuation() {
    // “︁ (U+201C U+FE01) is a CJK punctuation sequence: the closing run after it is right-flanking before a letter.
    same("**“︁Git”︁**Hub", &p("<strong>“︁Git”︁</strong>Hub"));
    // Without the selector, ” is non-CJK punctuation and needs a space, punctuation or CJK after it.
    same("**“Git”**Hub", &p("**“Git”**Hub"));
}

// ---------- the owner's tables (2026-12-16) ----------

const PAIRS: [(&str, &str); 15] = [
    ("「", "」"),
    ("『", "』"),
    ("【", "】"),
    ("（", "）"),
    ("〈", "〉"),
    ("《", "》"),
    ("〔", "〕"),
    ("［", "］"),
    ("｛", "｝"),
    ("“", "”"),
    ("‘", "’"),
    ("(", ")"),
    ("[", "]"),
    ("\"", "\""),
    ("'", "'"),
];

fn esc(s: &str) -> String {
    s.replace('"', "&quot;").replace('\'', "&#39;")
}

#[test]
fn owner_bracket_pairs_in_three_positions() {
    for (a, b) in PAIRS {
        let inner = esc(&format!("{a}重要{b}"));
        same(&format!("**{a}重要{b}**です"), &p(&format!("<strong>{inner}</strong>です")));
        same(&format!("これは**{a}重要{b}**"), &p(&format!("これは<strong>{inner}</strong>")));
        same(&format!("これは**{a}重要{b}**です"), &p(&format!("これは<strong>{inner}</strong>です")));
    }
}

#[test]
fn owner_punctuation() {
    for inner in ["注意！", "本当？", "以上。", "続く…", "１００％", "おすすめ★", "祝🎉", "A、B", "・項目", "＃タグ", "★おすすめ", "🎉祝", "〜まで"] {
        same(&format!("**{inner}**です"), &p(&format!("<strong>{inner}</strong>です")));
    }
    same("**以上。**次へ", &p("<strong>以上。</strong>次へ"));
    same("**10〜20**人", &p("<strong>10〜20</strong>人"));
}

#[test]
fn owner_single_star_and_strikethrough() {
    same("*「強調」*です", &p("<em>「強調」</em>です"));
    same("~~「旧価格」~~です", &p("<del>「旧価格」</del>です"));
    same("これは~~「旧価格」~~です", &p("これは<del>「旧価格」</del>です"));
}

#[test]
fn owner_reported_sentences() {
    same("会場は**「まあぶオートキャンプ場」**です", &p("会場は<strong>「まあぶオートキャンプ場」</strong>です"));
    same("**7日（土曜）、14日（土曜）**の2日間は休業", &p("<strong>7日（土曜）、14日（土曜）</strong>の2日間は休業"));
    same("価格は**税込み（10%）**です", &p("価格は<strong>税込み（10%）</strong>です"));
    same("**（注）**詳細は下記", &p("<strong>（注）</strong>詳細は下記"));
    same("**100%**です", &p("<strong>100%</strong>です"));
    same("**Note:**です", &p("<strong>Note:</strong>です"));
    same("**「A」と「B」**の違い", &p("<strong>「A」と「B」</strong>の違い"));
    same("「**A**」と**「B」**", &p("「<strong>A</strong>」と<strong>「B」</strong>"));
}

#[test]
fn unchanged() {
    // `_` keeps CommonMark's rule, which protects names such as file_name.
    same("__「重要」__です", &p("__「重要」__です"));
    same("_「重要」_です", &p("_「重要」_です"));
    same("file_name_です", &p("file_name_です"));
    same("2 * 3 * 4 です", &p("2 * 3 * 4 です"));
    same("He said **\"hello\"**world", &p("He said **&quot;hello&quot;**world"));
    same("これは**重要**です", &p("これは<strong>重要</strong>です"));
    same("**「重要」** です", &p("<strong>「重要」</strong> です"));
    same("会場は「**まあぶオートキャンプ場**」です", &p("会場は「<strong>まあぶオートキャンプ場</strong>」です"));
    same("a**\"b\"**c", &p("a**&quot;b&quot;**c"));
    same("~~a~~b", &p("<del>a</del>b"));
}
