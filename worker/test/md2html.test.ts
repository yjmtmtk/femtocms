// The fixtures in ./fixtures/markdown were generated once from femtocms 0.17.1's
// renderMarkdown (marked 18.2.1) by a throwaway script. Never regenerate them:
// they are the record of what the old renderer produced, and every difference
// from it is either pinned in PARITY_CHANGES or a bug.
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/core/markdown";
import { assertInert } from "./fixtures/inert";
import commonmark from "./fixtures/markdown/commonmark-0.31.2.json";
import commonmarkOurs from "./fixtures/markdown/commonmark-ours.json";
import markedParity from "./fixtures/markdown/marked-parity.json";
import siteBodies from "./fixtures/markdown/site-bodies.json";

// Items whose output changes by a decided rule: the exact new HTML, pinned.
const PARITY_CHANGES: Record<string, { rule: string; html: string }> = {
  "改行1回": { rule: "single newline is <br>", html: "<p>1行目<br>2行目</p>\n" },
  "URL 直書き": { rule: "bare URLs are text", html: "<p>詳しくは https://example.com/a?b=1 を見てください。</p>\n" },
  "www 直書き": { rule: "bare URLs are text", html: "<p>www.example.com を見て</p>\n" },
  "メール直書き": { rule: "bare URLs are text", html: "<p>info@example.com まで</p>\n" },
  "URL 直後に全角": { rule: "bare URLs are text", html: "<p>https://example.com/です</p>\n" },
  "チェックリスト": { rule: "task lists are text", html: "<ul>\n<li>[x] 済み</li>\n<li>[ ] まだ</li>\n</ul>\n" },
  "取り消し線 ~1つ": { rule: "~ alone is text", html: "<p>~旧価格~ 新価格</p>\n" },
  "範囲の ~": { rule: "~ alone is text", html: "<p>定員は10~20人、予備は30~40人です</p>\n" },
  "&colon; リンク": { rule: "entities decoded before the URL check", html: "<p>x</p>\n" },
  "画像 alt に強調": { rule: "image alt is plain text", html: '<p><img src="/x.png" alt="a b"></p>\n' },
  "実体参照": { rule: "entities decoded", html: "<p>© &amp; \u00a0 あ</p>\n" },
  // 0.18.1: the two items whose old output showed `**` next to Japanese text, the bug 0.18.1 fixes.
  "強調 「」の後に文字": { rule: "CJK-friendly emphasis", html: "<p><strong>「重要」</strong>です</p>\n" },
  "強調 記号の後に文字": { rule: "CJK-friendly emphasis", html: "<p><strong>価格（税込）</strong>は1,000円</p>\n" },
};

describe("site bodies", () => {
  it("covers the 16 news and column bodies", () => {
    expect(siteBodies.items).toHaveLength(16);
  });

  it.each(siteBodies.items.map((item) => [item.name, item] as const))("%s renders as marked did", (_name, { markdown, html }) => {
    expect(renderMarkdown(markdown)).toBe(html);
  });
});

describe("marked parity", () => {
  it("every PARITY_CHANGES key names a fixture item", () => {
    const names = new Set(markedParity.items.map((item) => item.name));
    expect(Object.keys(PARITY_CHANGES).filter((name) => !names.has(name))).toEqual([]);
  });

  it.each(markedParity.items.map((item) => [item.name, item] as const))("%s", (name, { markdown, html }) => {
    const change = PARITY_CHANGES[name];
    if (change) {
      expect(renderMarkdown(markdown)).toBe(change.html);
      expect(change.html).not.toBe(html);
    } else {
      expect(renderMarkdown(markdown)).toBe(html);
    }
  });
});

describe("japanese", () => {
  it.each([
    ["10~20人、30~40人", "<p>10~20人、30~40人</p>\n"],
    ["~~旧価格~~", "<p><del>旧価格</del></p>\n"],
    ["https://example.com/です", "<p>https://example.com/です</p>\n"],
    ["info@example.com", "<p>info@example.com</p>\n"],
    ["<https://example.com>", '<p><a href="https://example.com">https://example.com</a></p>\n'],
    ["- [x] 済み", "<ul>\n<li>[x] 済み</li>\n</ul>\n"],
    ["1行目\n2行目", "<p>1行目<br>2行目</p>\n"],
    ["```\n1行目\n2行目\n```", "<pre><code>1行目\n2行目\n</code></pre>\n"],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

// What docs/reference.md#markdown tells writers, checked against the module.
describe("reference claims", () => {
  it.each([
    // Footnotes are not supported: with its definition, [^1] is a link reading ^1 to the note text, and the note is gone.
    ["本文[^1]。\n\n[^1]: 補足", '<p>本文<a href="%E8%A3%9C%E8%B6%B3">^1</a>。</p>\n'],
    ["本文[^1]。", "<p>本文[^1]。</p>\n"],
    // A single newline breaks in list items and quotes too.
    ["- 項目の\n  続き", "<ul>\n<li>項目の<br>続き</li>\n</ul>\n"],
    ["> 引用の\n> 続き", "<blockquote>\n<p>引用の<br>続き</p>\n</blockquote>\n"],
    // A line of --- or === under text makes it a heading; a blank line before --- makes a rule.
    ["お知らせ\n---", "<h2>お知らせ</h2>\n"],
    ["お知らせ\n===", "<h1>お知らせ</h1>\n"],
    ["お知らせ\n\n---", "<p>お知らせ</p>\n<hr>\n"],
    // Four spaces make a code block only after a blank line; right after a paragraph line they continue it.
    ["段落\n\n    コード", "<p>段落</p>\n<pre><code>コード\n</code></pre>\n"],
    ["段落\n    続き", "<p>段落<br>続き</p>\n"],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

it("mailto", () => {
  expect(renderMarkdown("<foo@bar.example>")).toBe('<p><a href="mailto:foo@bar.example">foo@bar.example</a></p>\n');
});

describe("glue", () => {
  it("an output that grows memory is read whole", () => {
    expect(renderMarkdown("&".repeat(2_000_000))).toBe("<p>" + "&amp;".repeat(2_000_000) + "</p>\n");
  });

  it("multibyte text round-trips exactly", () => {
    const s = "😀𠮷あé́".repeat(1000);
    expect(renderMarkdown(s)).toBe("<p>" + s + "</p>\n");
  });

  it("empty and blank bodies render nothing", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown("   \n\n")).toBe("");
  });
});

// ---------- CommonMark 0.31.2 ----------

type Rule = "softBreak" | "rawHtml" | "urlForm" | "unsafeUrl" | "gfm";

// The spec examples whose output differs from the spec's by a decided rule, by number. An example on no list must
// equal the spec. A listed one must equal its pin in OUR_HTML exactly; softBreak, rawHtml and urlForm also have a
// transform (`transformed`) that must make the two sides equal (the reason the pin differs from the spec); unsafeUrl
// and gfm have none, so every number on them says why.
const SPEC_EXCEPTIONS: Record<Rule, number[]> = {
  softBreak: [
    14, 25, 28, 37, 46, 49, 70, 81, 82, 87, 88, 93, 95, 104, 105, 106, 113, 138, 145, 148, 187, 213, 216, 217, 220,
    222, 223, 224, 228, 229, 230, 232, 233, 238, 243, 247, 250, 251, 253, 254, 285, 286, 287, 288, 290, 291, 292, 293,
    304, 312, 334, 367, 384, 394, 405, 423, 432, 490, 494, 505, 543, 552, 556, 587, 621, 648, 649,
  ],
  rawHtml: [
    21, 31, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168,
    169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191,
    201, 308, 309, 344, 475, 476, 477, 491, 494, 524, 536, 613, 614, 615, 616, 617, 623, 625, 626, 627, 628, 629, 630,
    631, 642, 643,
  ],
  urlForm: [],
  unsafeUrl: [
    596, // <irc://foo.bar:2233/baz>: irc is not http, https, mailto or tel, so the autolink is text
    598, // <a+b+c:d>: scheme a+b+c
    599, // <made-up-scheme://foo,bar>: scheme made-up-scheme
    601, // <localhost:5001/foo>: scheme localhost
  ],
  gfm: [],
};

// Both sides are compared normalised: the writer's `<br>`, `<hr>`, `<img …>` and `&#39;` are decided shapes, and
// whitespace between tags is not part of the contract.
const normalize = (html: string) =>
  html.replace(/ \/>/g, ">").replace(/>\s+/g, ">").replace(/\s+</g, "<").replace(/&#39;/g, "'").trim();

const RAW_HTML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', amp: "&" };
const decodeUriOrKeep = (value: string) => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};

// The rules with a transform; unsafeUrl and gfm have none.
const TRANSFORMED: Rule[] = ["softBreak", "rawHtml", "urlForm"];

// rawHtml decodes before normalising; softBreak and urlForm apply to the normalised HTML, which is normalised again.
function transformed(html: string, rules: Rule[]): string {
  let out = html;
  if (rules.includes("rawHtml")) out = out.replace(/&(lt|gt|quot|amp);/g, (_, name: string) => RAW_HTML_ENTITIES[name]);
  out = normalize(out);
  if (rules.includes("softBreak")) out = out.replace(/<br>/g, "\n");
  if (rules.includes("urlForm")) {
    out = out.replace(/\b(href|src)="([^"]*)"/g, (_, attr: string, value: string) => `${attr}="${decodeUriOrKeep(value)}"`);
  }
  return normalize(out);
}

// Our exact HTML for every listed example, generated once from the md2html.wasm of 0ba19cc (each pin read against the
// spec before it was frozen). A change to one is a change to the writer's output: re-check it, never regenerate blindly.
const OUR_HTML: Record<string, string> = commonmarkOurs;

const rulesOf = (n: number) => (Object.keys(SPEC_EXCEPTIONS) as Rule[]).filter((rule) => SPEC_EXCEPTIONS[rule].includes(n));

describe("spec examples", () => {
  const { examples } = commonmark;

  it("has the 652 examples of CommonMark 0.31.2, and every listed number is one of them once", () => {
    expect(examples).toHaveLength(652);
    expect(examples.map((e) => e.number)).toEqual(Array.from({ length: 652 }, (_, i) => i + 1));
    for (const numbers of Object.values(SPEC_EXCEPTIONS)) {
      expect(new Set(numbers).size).toBe(numbers.length);
      for (const n of numbers) expect(n >= 1 && n <= 652).toBe(true);
    }
  });

  it("an example with a transform rule is on no rule without one", () => {
    const withTransform = new Set(TRANSFORMED.flatMap((rule) => SPEC_EXCEPTIONS[rule]));
    expect([...SPEC_EXCEPTIONS.unsafeUrl, ...SPEC_EXCEPTIONS.gfm].filter((n) => withTransform.has(n))).toEqual([]);
  });

  it("every listed example has a pin, and every pin is listed", () => {
    const listed = [...new Set(Object.values(SPEC_EXCEPTIONS).flat())].sort((a, b) => a - b);
    expect(Object.keys(OUR_HTML).map(Number).sort((a, b) => a - b)).toEqual(listed);
  });

  it.each(examples.map((e) => [e.number, e.section, e] as const))("%i (%s)", (n, _section, { markdown, html }) => {
    const ours = renderMarkdown(markdown);
    assertInert(ours);
    const rules = rulesOf(n);
    if (rules.length === 0) {
      expect(normalize(ours)).toBe(normalize(html));
      return;
    }
    expect(ours).toBe(OUR_HTML[n]);
    expect(normalize(ours)).not.toBe(normalize(html));
    if (rules.every((rule) => TRANSFORMED.includes(rule))) expect(transformed(ours, rules)).toBe(transformed(html, rules));
  });
});

// ---------- safety ----------

describe("safety", () => {
  it.each([
    // The spike's 35 inputs (spike report §5).
    "[x](<java\tscript:alert(1)>)", "[x](<java\nscript:alert(1)>)", "![x](<data:image/svg+xml,<svg onload=alert(1)>>)",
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
    // Six more.
    "[x](<javascript:alert(1)>)", "[x](  javascript:alert(1))", "<a href=\"javascript:alert(1)\">x</a>", "[x](javascript:alert(1) \"t\")",
    "![x](JaVaScRiPt:alert(1))", "- [x] <input type=checkbox onclick=alert(1)>",
  ])("%j", (md) => {
    const html = renderMarkdown(md);
    assertInert(html);
    expect(html).not.toMatch(/<input/);
  });

  it("the checker rejects what it is for", () => {
    for (const html of [
      "<script>x</script>", '<p onclick="x">a</p>', "<img src=x>", "<a href='/x'>a</a>", '<a href="javascript:x">a</a>',
      '<a href="java&Tab;script&colon;x">a</a>', '<img src="&#106;avascript:x" alt="">', '<a href="&#x6A;avascript:x">a</a>',
      '<a href=" JaVa\u0000Script:x">a</a>', '<a href="data:text/html,x">a</a>', "<p>a < b</p>", "<p>a</p><",
      '<a href="&fjlig;x:y">a</a>',
    ]) {
      expect(() => assertInert(html), html).toThrow();
    }
    assertInert('<p><a href="https://e.com/?a=1&amp;b=2" title="t">a</a> <img src="/m.png" alt="a" title="t"></p>\n');
    assertInert('<a href="mailto:a@b.c">a</a><a href="tel:+81">b</a><a href="//e.com/x">c</a><a href="a%3Ab:c">d</a>');
  });
});

// ---------- robustness ----------

/** A small seeded PRNG (mulberry32), so the random inputs are the same in every run. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  ..."*_~`[]()<>!#|-+=:\\&;\n\t a1", "日本語", "\u0000", "\ud800", "&copy;", "javascript:", "http://",
];
const BIG_BODY = "## 見出し\n\n本文 **強調** [リンク](https://example.com) です。\n\n".repeat(26_400); // ~2 MB of UTF-8
const KB_BODY = "本文 **強調** と [リンク](https://example.com/a?b=1) です。\n\n".repeat(14); // ~1 KB of UTF-8

describe("robustness", () => {
  it("2,000 random strings render inert", () => {
    const random = mulberry32(18);
    for (let i = 0; i < 2000; i++) {
      const pieces = Math.floor(random() * 401);
      let md = "";
      for (let j = 0; j < pieces; j++) md += PIECES[Math.floor(random() * PIECES.length)];
      let html: string;
      try {
        html = renderMarkdown(md);
      } catch (e) {
        throw new Error(`render threw for ${JSON.stringify(md)}: ${e}`);
      }
      assertInert(html);
    }
  });

  it.each([
    [">×10,000", ">".repeat(10_000) + "a"],
    ["[×10,000", "[".repeat(10_000) + "a"],
    ["*×10,000 a *×10,000", "*".repeat(10_000) + "a" + "*".repeat(10_000)],
    ["1,000 nested list levels", Array.from({ length: 1000 }, (_, i) => " ".repeat(2 * i) + "- a").join("\n")],
    ["a ~2 MB body", BIG_BODY],
  ])("%s renders inert", (_name, md) => {
    assertInert(renderMarkdown(md));
  });

  it("the big body is about 2 MB", () => {
    expect(new TextEncoder().encode(BIG_BODY).length).toBeGreaterThan(1_900_000);
    expect(new TextEncoder().encode(KB_BODY).length).toBeGreaterThan(900);
    expect(new TextEncoder().encode(KB_BODY).length).toBeLessThan(1100);
  });

  it("alternating sizes give the same output as single renders", () => {
    const inputs = { big: BIG_BODY, a: "a", heading: "# 見出し", kb: KB_BODY };
    const alone = Object.fromEntries(Object.entries(inputs).map(([k, md]) => [k, renderMarkdown(md)])) as Record<keyof typeof inputs, string>;
    for (const k of ["big", "a", "kb", "big", "heading", "a"] as const) {
      expect(renderMarkdown(inputs[k]), k).toBe(alone[k]);
    }
  });
});
