// The fixtures in ./fixtures/markdown were generated once from femtocms 0.17.1's
// renderMarkdown (marked 18.2.1) by a throwaway script. Never regenerate them:
// they are the record of what the old renderer produced, and every difference
// from it is either pinned in PARITY_CHANGES or a bug.
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/core/markdown";
import markedParity from "./fixtures/markdown/marked-parity.json";
import siteBodies from "./fixtures/markdown/site-bodies.json";

// Items whose output changes by a decided rule: the exact new HTML, pinned.
const PARITY_CHANGES: Record<string, { rule: string; html: string }> = {};

describe("site bodies", () => {
  it("covers the 16 news and column bodies", () => {
    expect(siteBodies.items).toHaveLength(16);
  });

  it.each(siteBodies.items.map((item) => [item.name, item] as const))("%s renders as marked did", (_name, { markdown, html }) => {
    expect(renderMarkdown(markdown)).toBe(html);
  });
});

describe("marked parity", () => {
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
