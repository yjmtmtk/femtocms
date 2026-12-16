//! CJK-friendly emphasis: the character classes of the markdown-cjk-friendly specification
//! (https://github.com/tats-u/markdown-cjk-friendly, specification.md and ranges.md, Unicode 18).
//! Not part of upstream pulldown-cmark; see worker/md2html/vendor/README.md in femtocms.

use crate::puncttable::is_punctuation;

/// A CJK character: East Asian Width W, F or H and not a default emoji presentation character, or
/// Hangul. The ranges are ranges.md's "CJK characters", as of Unicode 18.
#[inline]
pub(crate) fn is_cjk(c: char) -> bool {
    if c < '\u{1100}' {
        return false;
    }
    matches!(
        c as u32,
        0x1100..=0x11ff
            | 0x20a9
            | 0x2329..=0x232a
            | 0x2630..=0x2637
            | 0x268a..=0x268f
            | 0x2e80..=0x2e99
            | 0x2e9b..=0x2ef3
            | 0x2f00..=0x2fd5
            | 0x2ff0..=0x303e
            | 0x3041..=0x3096
            | 0x3099..=0x30ff
            | 0x3105..=0x312f
            | 0x3131..=0x318e
            | 0x3190..=0x31e5
            | 0x31ef..=0x321e
            | 0x3220..=0x3247
            | 0x3250..=0xa48c
            | 0xa490..=0xa4c6
            | 0xa960..=0xa97c
            | 0xac00..=0xd7a3
            | 0xd7b0..=0xd7c6
            | 0xd7cb..=0xd7fb
            | 0xf900..=0xfaff
            | 0xfe10..=0xfe19
            | 0xfe30..=0xfe52
            | 0xfe54..=0xfe66
            | 0xfe68..=0xfe6b
            | 0xff01..=0xffbe
            | 0xffc2..=0xffc7
            | 0xffca..=0xffcf
            | 0xffd2..=0xffd7
            | 0xffda..=0xffdc
            | 0xffe0..=0xffe6
            | 0xffe8..=0xffee
            | 0x16fe0..=0x16fe4
            | 0x16ff0..=0x16ff6
            | 0x17000..=0x18cda
            | 0x18cff..=0x18d20
            | 0x18d80..=0x18df2
            | 0x18e00..=0x19191
            | 0x191a0..=0x191d2
            | 0x1aff0..=0x1aff3
            | 0x1aff5..=0x1affb
            | 0x1affd..=0x1affe
            | 0x1b000..=0x1b128
            | 0x1b132
            | 0x1b150..=0x1b152
            | 0x1b155
            | 0x1b164..=0x1b168
            | 0x1b170..=0x1b2fb
            | 0x1d300..=0x1d356
            | 0x1d360..=0x1d376
            | 0x1f1ae
            | 0x1f200
            | 0x1f202
            | 0x1f210..=0x1f219
            | 0x1f21b..=0x1f22e
            | 0x1f230..=0x1f231
            | 0x1f237
            | 0x1f23b
            | 0x1f240..=0x1f248
            | 0x1f260..=0x1f265
            | 0x1f7da
            | 0x20000..=0x3fffd
    )
}

/// A non-emoji general-use variation selector (U+FE00–U+FE0E): skipped when looking at the
/// character before a run.
#[inline]
pub(crate) fn is_non_emoji_vs(c: char) -> bool {
    matches!(c, '\u{fe00}'..='\u{fe0e}')
}

/// An ideographic variation selector (U+E0100–U+E01EF).
#[inline]
pub(crate) fn is_ideographic_vs(c: char) -> bool {
    matches!(c, '\u{e0100}'..='\u{e01ef}')
}

/// Whether a delimiter run can open (is left-flanking) by the CJK-friendly rule, given that the
/// character after it is punctuation and not whitespace, and `before` (the text before the run,
/// ending in `prev`) does not end in whitespace or punctuation, the two cases CommonMark already
/// allows. True when the character after is CJK, or the character before is CJK or an ideographic
/// variation selector, or is a non-emoji variation selector after CJK or punctuation.
pub(crate) fn can_open_cjk(before: &str, prev: char, next: char) -> bool {
    if is_cjk(next) || is_cjk(prev) || is_ideographic_vs(prev) {
        return true;
    }
    is_non_emoji_vs(prev)
        && before[..before.len() - prev.len_utf8()]
            .chars()
            .next_back()
            .is_some_and(|c| is_cjk(c) || is_punctuation(c))
}

/// Whether the text before a delimiter run (`before`, ending in `prev`) ends in a non-CJK
/// punctuation sequence: a punctuation character that is not CJK, optionally followed by a
/// non-emoji variation selector. U+2018, U+2019, U+201C and U+201D followed by U+FE01 are CJK
/// punctuation (their fullwidth form).
pub(crate) fn ends_in_non_cjk_punctuation(before: &str, prev: char) -> bool {
    if !is_non_emoji_vs(prev) {
        return is_punctuation(prev) && !is_cjk(prev);
    }
    before[..before.len() - prev.len_utf8()].chars().next_back().is_some_and(|c| {
        is_punctuation(c)
            && !is_cjk(c)
            && !(prev == '\u{fe01}'
                && matches!(c, '\u{2018}' | '\u{2019}' | '\u{201c}' | '\u{201d}'))
    })
}

/// Whether the text before a delimiter run (`before`, ending in `prev`) ends in a Unicode
/// punctuation sequence: a punctuation character, optionally followed by a non-emoji variation
/// selector.
pub(crate) fn ends_in_punctuation(before: &str, prev: char) -> bool {
    if !is_non_emoji_vs(prev) {
        return is_punctuation(prev);
    }
    before[..before.len() - prev.len_utf8()].chars().next_back().is_some_and(is_punctuation)
}
