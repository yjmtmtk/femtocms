//! md2html: femtocms's Markdown renderer. pulldown-cmark parses (CommonMark plus GFM tables and `~~` strikethrough,
//! with CJK-friendly emphasis: a copy in vendor/pulldown-cmark, patched as vendor/README.md describes);
//! the writer below emits HTML in the shapes marked wrote before 0.18.0, under femtocms's rules: raw HTML is text,
//! links and images keep only http, https, mailto, tel or scheme-less URLs, and every line break is `<br>`. The output
//! rules are the contract in docs/superpowers/specs/2026-12-16-femtocms-0-18-0-md2html-design.md ("Output rules").
//!
//! The crate is compiled to WebAssembly and committed as worker/src/core/md2html.wasm. After changing it, rebuild
//! that file with `node scripts/build-md2html.mjs`.

use pulldown_cmark::{Alignment, CodeBlockKind, Event, LinkType, Options, Parser, Tag, TagEnd};
use std::fmt::Write as _;

/// Writes `s` HTML-escaped with the five escapes femtocms has always used.
fn esc(s: &str, out: &mut String) {
    let mut last = 0;
    for (i, b) in s.bytes().enumerate() {
        let r = match b {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'"' => "&quot;",
            b'\'' => "&#39;",
            _ => continue,
        };
        out.push_str(&s[last..i]);
        out.push_str(r);
        last = i + 1;
    }
    out.push_str(&s[last..]);
}

/// Whitespace and control characters, which browsers ignore inside a scheme (`java\tscript:`).
fn ignored_in_scheme(c: char) -> bool {
    c <= ' ' || ('\u{7f}'..='\u{9f}').contains(&c)
}

/// The URL as `encodeURI` writes it (with `%` kept as is), not yet HTML-escaped; `None` when it has a scheme other
/// than http, https, mailto or tel. A port of femtocms 0.17's `safeUrl`.
fn safe_url(href: &str) -> Option<String> {
    let mut probe = href.chars().filter(|&c| !ignored_in_scheme(c));
    if let Some(first) = probe.next().filter(char::is_ascii_alphabetic) {
        let mut scheme = String::from(first.to_ascii_lowercase());
        for c in probe {
            if c == ':' {
                if !matches!(scheme.as_str(), "http" | "https" | "mailto" | "tel") {
                    return None;
                }
                break;
            }
            if !(c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')) {
                break;
            }
            scheme.push(c.to_ascii_lowercase());
        }
    }
    Some(encode_uri(href))
}

/// `encodeURI(s).replace(/%25/g, "%")`: every byte outside encodeURI's kept set (plus `%`) as `%XX`.
fn encode_uri(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut o = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b';' | b',' | b'/' | b'?' | b':' | b'@' | b'&' | b'=' | b'+' | b'$' | b'-' | b'_' | b'.' | b'!'
                    | b'~' | b'*' | b'\'' | b'(' | b')' | b'#' | b'%'
            );
        if keep {
            o.push(b as char);
        } else {
            o.push('%');
            o.push(HEX[(b >> 4) as usize] as char);
            o.push(HEX[(b & 15) as usize] as char);
        }
    }
    o
}

fn title_attr(t: &str, out: &mut String) {
    if !t.is_empty() {
        out.push_str(" title=\"");
        esc(t, out);
        out.push('"');
    }
}

/// Renders Markdown to HTML (see the module comment for the rules).
pub fn to_html(md: &str) -> String {
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_SUBSCRIPT;
    let mut events = Parser::new_ext(md, opts);
    let mut out = String::with_capacity(md.len() + md.len() / 2);
    let mut aligns: Vec<Alignment> = Vec::new();
    let mut in_head = false;
    let mut cell = 0;
    let mut body_open = false;
    // Where the open code block's text starts in `out`.
    let mut code_start = 0;
    // One entry per open link: whether its <a> was written (false for an unsafe URL, whose content stays as text).
    let mut links: Vec<bool> = Vec::new();
    while let Some(ev) = events.next() {
        match ev {
            Event::Start(tag) => match tag {
                Tag::Paragraph => out.push_str("<p>"),
                Tag::Heading { level, .. } => {
                    let _ = write!(out, "<h{}>", level as usize);
                }
                Tag::BlockQuote(_) => out.push_str("<blockquote>\n"),
                Tag::CodeBlock(kind) => {
                    out.push_str("<pre><code");
                    if let CodeBlockKind::Fenced(info) = kind {
                        if let Some(lang) = info.split_whitespace().next() {
                            out.push_str(" class=\"language-");
                            esc(lang, &mut out);
                            out.push('"');
                        }
                    }
                    out.push('>');
                    code_start = out.len();
                }
                Tag::List(None) => out.push_str("<ul>\n"),
                Tag::List(Some(1)) => out.push_str("<ol>\n"),
                Tag::List(Some(n)) => {
                    let _ = writeln!(out, "<ol start=\"{n}\">");
                }
                Tag::Item => out.push_str("<li>"),
                Tag::Table(a) => {
                    aligns = a;
                    body_open = false;
                    out.push_str("<table>\n");
                }
                Tag::TableHead => {
                    in_head = true;
                    cell = 0;
                    out.push_str("<thead>\n<tr>\n");
                }
                Tag::TableRow => {
                    if !body_open {
                        body_open = true;
                        out.push_str("<tbody>");
                    }
                    cell = 0;
                    out.push_str("<tr>\n");
                }
                Tag::TableCell => {
                    out.push_str(if in_head { "<th" } else { "<td" });
                    match aligns.get(cell) {
                        Some(Alignment::Left) => out.push_str(" align=\"left\""),
                        Some(Alignment::Center) => out.push_str(" align=\"center\""),
                        Some(Alignment::Right) => out.push_str(" align=\"right\""),
                        _ => {}
                    }
                    out.push('>');
                }
                Tag::Emphasis => out.push_str("<em>"),
                Tag::Strong => out.push_str("<strong>"),
                Tag::Strikethrough => out.push_str("<del>"),
                // `~x~` stays text with its tildes: only `~~` strikes through.
                Tag::Subscript => out.push('~'),
                Tag::Link { link_type, dest_url, title, .. } => {
                    // An e-mail autolink's destination comes without the scheme; add it before the check, once.
                    let url = if link_type == LinkType::Email {
                        safe_url(&format!("mailto:{dest_url}"))
                    } else {
                        safe_url(&dest_url)
                    };
                    links.push(url.is_some());
                    if let Some(u) = url {
                        out.push_str("<a href=\"");
                        esc(&u, &mut out);
                        out.push('"');
                        title_attr(&title, &mut out);
                        out.push('>');
                    }
                }
                Tag::Image { dest_url, title, .. } => {
                    // The alt is the plain text of the image's content, nested images included.
                    let mut alt = String::new();
                    let mut depth = 1;
                    for e in events.by_ref() {
                        match e {
                            Event::Start(Tag::Image { .. }) => depth += 1,
                            Event::End(TagEnd::Image) => {
                                depth -= 1;
                                if depth == 0 {
                                    break;
                                }
                            }
                            Event::Text(t) | Event::Code(t) | Event::InlineHtml(t) | Event::Html(t) => alt.push_str(&t),
                            // `~x~` keeps its tildes here too: only `~~` strikes through.
                            Event::Start(Tag::Subscript) | Event::End(TagEnd::Subscript) => alt.push('~'),
                            Event::SoftBreak | Event::HardBreak => alt.push(' '),
                            _ => {}
                        }
                    }
                    match safe_url(&dest_url) {
                        Some(u) => {
                            out.push_str("<img src=\"");
                            esc(&u, &mut out);
                            out.push_str("\" alt=\"");
                            esc(&alt, &mut out);
                            out.push('"');
                            title_attr(&title, &mut out);
                            out.push('>');
                        }
                        None => esc(&alt, &mut out),
                    }
                }
                // Raw HTML blocks write their text (below) and no tags; so do constructs the options never produce.
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph => out.push_str("</p>\n"),
                TagEnd::Heading(level) => {
                    let _ = writeln!(out, "</h{}>", level as usize);
                }
                TagEnd::BlockQuote(_) => out.push_str("</blockquote>\n"),
                TagEnd::CodeBlock => {
                    // As marked: code that does not end with a newline gets one (an empty block stays empty).
                    if out.len() > code_start && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str("</code></pre>\n");
                }
                TagEnd::List(false) => out.push_str("</ul>\n"),
                TagEnd::List(true) => out.push_str("</ol>\n"),
                TagEnd::Item => out.push_str("</li>\n"),
                TagEnd::Table => {
                    if body_open {
                        out.push_str("</tbody>");
                    }
                    out.push_str("</table>\n");
                }
                TagEnd::TableHead => {
                    in_head = false;
                    out.push_str("</tr>\n</thead>\n");
                }
                TagEnd::TableRow => out.push_str("</tr>\n"),
                TagEnd::TableCell => {
                    out.push_str(if in_head { "</th>\n" } else { "</td>\n" });
                    cell += 1;
                }
                TagEnd::Emphasis => out.push_str("</em>"),
                TagEnd::Strong => out.push_str("</strong>"),
                TagEnd::Strikethrough => out.push_str("</del>"),
                TagEnd::Subscript => out.push('~'),
                TagEnd::Link => {
                    if links.pop() == Some(true) {
                        out.push_str("</a>");
                    }
                }
                _ => {}
            },
            Event::Text(t) => esc(&t, &mut out),
            Event::Code(t) => {
                out.push_str("<code>");
                esc(&t, &mut out);
                out.push_str("</code>");
            }
            // Raw HTML is shown as text, never live.
            Event::Html(t) | Event::InlineHtml(t) => esc(&t, &mut out),
            Event::SoftBreak | Event::HardBreak => out.push_str("<br>"),
            Event::Rule => out.push_str("<hr>\n"),
            // Not produced with these options; written as their text, without tags.
            Event::InlineMath(t) | Event::DisplayMath(t) | Event::FootnoteReference(t) => esc(&t, &mut out),
            Event::TaskListMarker(done) => out.push_str(if done { "[x] " } else { "[ ] " }),
        }
    }
    out
}

// ---------- WebAssembly interface (no imports; the glue is worker/src/core/markdown.ts) ----------
//
// The host allocates the UTF-8 input with `alloc`, calls `render`, reads the output, then frees both with `dealloc`
// and `free_output`. Every buffer is a boxed slice, so freeing it with its length releases exactly what was allocated.

/// A buffer of `len` bytes for the host to write input into.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Frees a buffer from `alloc`.
///
/// # Safety
/// `ptr` and `len` must be a pointer `alloc(len)` returned, not freed yet.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// Renders the `len` bytes at `ptr` (UTF-8; invalid sequences become U+FFFD) and returns the output's
/// `(len << 32) | ptr`. The host frees the output with `free_output(ptr, len)`.
///
/// # Safety
/// `ptr` and `len` must describe readable memory, such as a buffer from `alloc(len)`.
#[no_mangle]
pub unsafe extern "C" fn render(ptr: *const u8, len: usize) -> u64 {
    let md = String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len));
    let html = to_html(&md).into_boxed_str();
    let out_len = html.len();
    let out_ptr = Box::into_raw(html) as *mut u8;
    ((out_len as u64) << 32) | out_ptr as usize as u64
}

/// Frees an output of `render`.
///
/// # Safety
/// `ptr` and `len` must be an output `render` returned, not freed yet.
#[no_mangle]
pub unsafe extern "C" fn free_output(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len) as *mut str));
}

#[cfg(test)]
mod cjk_tests;

#[cfg(test)]
mod tests {
    use super::{safe_url, to_html};

    #[test]
    fn breaks_are_br_without_newline() {
        assert_eq!(to_html("a\nb"), "<p>a<br>b</p>\n");
        assert_eq!(to_html("a  \nb"), "<p>a<br>b</p>\n");
        assert_eq!(to_html("a\\\nb"), "<p>a<br>b</p>\n");
        assert_eq!(to_html("```\na\nb\n```"), "<pre><code>a\nb\n</code></pre>\n");
    }

    #[test]
    fn tildes() {
        assert_eq!(to_html("10~20人、30~40人"), "<p>10~20人、30~40人</p>\n");
        assert_eq!(to_html("~~x~~"), "<p><del>x</del></p>\n");
        assert_eq!(to_html("~a **b**~"), "<p>~a <strong>b</strong>~</p>\n");
    }

    #[test]
    fn no_bare_autolinks_no_task_lists() {
        assert_eq!(to_html("https://example.com/です"), "<p>https://example.com/です</p>\n");
        assert_eq!(to_html("info@example.com"), "<p>info@example.com</p>\n");
        assert_eq!(to_html("- [x] 済み"), "<ul>\n<li>[x] 済み</li>\n</ul>\n");
    }

    #[test]
    fn email_autolink_gets_mailto_once() {
        assert_eq!(
            to_html("<foo@bar.example>"),
            "<p><a href=\"mailto:foo@bar.example\">foo@bar.example</a></p>\n"
        );
        let html = to_html("[x](mailto:a@b.c)");
        assert!(html.contains("href=\"mailto:a@b.c\""), "{html}");
        assert!(!html.contains("mailto:mailto:"), "{html}");
    }

    #[test]
    fn safe_url_matches_ts() {
        let same = |u: &str| assert_eq!(safe_url(u).as_deref(), Some(u), "{u:?}");
        same("https://example.com/?a=1&b=2");
        assert_eq!(safe_url("/お知らせ").as_deref(), Some("/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B"));
        assert_eq!(safe_url("a\"b c").as_deref(), Some("a%22b%20c"));
        same("%41");
        same("tel:+81");
        same("mailto:x@y");
        same("1http:x");
        same("./a:b");
        for u in [
            "javascript:x",
            "JaVaScRiPt:x",
            " javascript:x",
            "java\tscript:x",
            "\u{80}javascript:x",
            "data:x",
            "vbscript:x",
            "file:///x",
        ] {
            assert_eq!(safe_url(u), None, "{u:?}");
        }
    }

    #[test]
    fn unsafe_links_and_images() {
        assert_eq!(to_html("[x](javascript:alert(1))"), "<p>x</p>\n");
        assert_eq!(to_html("![a <b](javascript:x)"), "<p>a &lt;b</p>\n");
        assert_eq!(to_html("[x](javascript&colon;alert(1))"), "<p>x</p>\n");
    }

    #[test]
    fn raw_html_is_text() {
        assert_eq!(to_html("<b>x</b>"), "<p>&lt;b&gt;x&lt;/b&gt;</p>\n");
        assert!(!to_html("<div>x</div>").contains("<div"));
    }

    #[test]
    fn table_shape() {
        assert_eq!(
            to_html("| a | b |\n|:-|-:|\n| 1 | 2 |"),
            "<table>\n<thead>\n<tr>\n<th align=\"left\">a</th>\n<th align=\"right\">b</th>\n</tr>\n</thead>\n<tbody><tr>\n<td align=\"left\">1</td>\n<td align=\"right\">2</td>\n</tr>\n</tbody></table>\n"
        );
        assert_eq!(
            to_html("| a | b |\n|---|---|"),
            "<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n</table>\n"
        );
    }

    #[test]
    fn code_blocks_keep_their_text_as_marked() {
        assert_eq!(to_html("```\n```"), "<pre><code></code></pre>\n");
        assert_eq!(to_html("~~~\n~~~"), "<pre><code></code></pre>\n");
        assert_eq!(to_html("```js\n```"), "<pre><code class=\"language-js\"></code></pre>\n");
        assert_eq!(to_html("```\n\n```"), "<pre><code>\n</code></pre>\n");
        assert_eq!(to_html("```\na\n\n```"), "<pre><code>a\n\n</code></pre>\n");
        assert_eq!(to_html("    a\n"), "<pre><code>a\n</code></pre>\n");
        assert_eq!(to_html("    a\n    b"), "<pre><code>a\nb\n</code></pre>\n");
        assert_eq!(to_html("```\na"), "<pre><code>a\n</code></pre>\n");
    }

    #[test]
    fn image_alt_keeps_single_tildes() {
        assert_eq!(to_html("![~a~](x)"), "<p><img src=\"x\" alt=\"~a~\"></p>\n");
        assert_eq!(to_html("![~~a~~](x)"), "<p><img src=\"x\" alt=\"a\"></p>\n");
    }

    #[test]
    fn image_alt_plain_text_and_entities() {
        assert_eq!(
            to_html("![a **b**](/x.png \"t\")"),
            "<p><img src=\"/x.png\" alt=\"a b\" title=\"t\"></p>\n"
        );
        assert_eq!(to_html("&copy;"), "<p>©</p>\n");
        assert_eq!(to_html(""), "");
    }
}
