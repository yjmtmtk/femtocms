// The fixtures in ./fixtures/markdown were generated once from femtocms 0.17.1's
// renderMarkdown (marked 18.2.1) by a throwaway script. Never regenerate them:
// they are the record of what the old renderer produced, and every difference
// from it is either pinned in PARITY_CHANGES or a bug.
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/core/markdown";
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
