// CJK-friendly emphasis (0.18.1): `**`, `*` and `~~` work next to Japanese, Chinese and Korean punctuation, as the
// markdown-cjk-friendly specification has it. The cases are the owner's tables of 2026-12-16 (checked against marked +
// marked-cjk-friendly); worker/md2html/src/cjk_tests.rs has the specification's own test cases.
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/core/markdown";

const p = (inner: string) => `<p>${inner}</p>\n`;
const esc = (s: string) => s.replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const PAIRS = ["「」", "『』", "【】", "（）", "〈〉", "《》", "〔〕", "［］", "｛｝", "“”", "‘’", "()", "[]", '""', "''"];

describe("bracket pairs", () => {
  it.each(PAIRS.flatMap((pair) => {
    const [a, b] = [...pair];
    const strong = `<strong>${esc(`${a}重要${b}`)}</strong>`;
    return [
      [`**${a}重要${b}**です`, p(`${strong}です`)],
      [`これは**${a}重要${b}**`, p(`これは${strong}`)],
      [`これは**${a}重要${b}**です`, p(`これは${strong}です`)],
    ];
  }))("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

describe("punctuation", () => {
  it.each([
    ["**注意！**です", p("<strong>注意！</strong>です")],
    ["**本当？**です", p("<strong>本当？</strong>です")],
    ["**以上。**次へ", p("<strong>以上。</strong>次へ")],
    ["**続く…**です", p("<strong>続く…</strong>です")],
    ["**１００％**です", p("<strong>１００％</strong>です")],
    ["**おすすめ★**です", p("<strong>おすすめ★</strong>です")],
    ["**祝🎉**です", p("<strong>祝🎉</strong>です")],
    // These rendered before too.
    ["**A、B**です", p("<strong>A、B</strong>です")],
    ["**・項目**です", p("<strong>・項目</strong>です")],
    ["**＃タグ**です", p("<strong>＃タグ</strong>です")],
    ["**★おすすめ**です", p("<strong>★おすすめ</strong>です")],
    ["**🎉祝**です", p("<strong>🎉祝</strong>です")],
    ["**〜まで**です", p("<strong>〜まで</strong>です")],
    ["**10〜20**人", p("<strong>10〜20</strong>人")],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

describe("single star and strikethrough", () => {
  it.each([
    ["*「強調」*です", p("<em>「強調」</em>です")],
    ["~~「旧価格」~~です", p("<del>「旧価格」</del>です")],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

describe("reported sentences", () => {
  it.each([
    ["会場は**「まあぶオートキャンプ場」**です", p("会場は<strong>「まあぶオートキャンプ場」</strong>です")],
    ["**7日（土曜）、14日（土曜）**の2日間は休業", p("<strong>7日（土曜）、14日（土曜）</strong>の2日間は休業")],
    ["価格は**税込み（10%）**です", p("価格は<strong>税込み（10%）</strong>です")],
    ["**（注）**詳細は下記", p("<strong>（注）</strong>詳細は下記")],
    ["**100%**です", p("<strong>100%</strong>です")],
    ["**Note:**です", p("<strong>Note:</strong>です")],
    ["**「A」と「B」**の違い", p("<strong>「A」と「B」</strong>の違い")],
    ["「**A**」と**「B」**", p("「<strong>A</strong>」と<strong>「B」</strong>")],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});

describe("unchanged", () => {
  it.each([
    // `_` keeps CommonMark's rule, which protects names such as file_name.
    ["__「重要」__です", p("__「重要」__です")],
    ["2 * 3 * 4 です", p("2 * 3 * 4 です")],
    ['He said **"hello"**world', p("He said **&quot;hello&quot;**world")],
    ["これは**重要**です", p("これは<strong>重要</strong>です")],
    ["会場は「**まあぶオートキャンプ場**」です", p("会場は「<strong>まあぶオートキャンプ場</strong>」です")],
  ])("%j", (md, html) => {
    expect(renderMarkdown(md)).toBe(html);
  });
});
