// The memory bound has its own file: test files do not share module state, so the renderer here is a fresh instance.
// In md2html.test.ts the earlier big renders have already grown its memory to tens of MB, and a leak would fit in that
// free heap without growing it.
import { expect, it } from "vitest";
import { md2htmlMemoryBytes, renderMarkdown } from "../src/core/markdown";

const KB_BODY = "本文 **強調** と [リンク](https://example.com/a?b=1) です。\n\n".repeat(14); // ~1 KB of UTF-8

it("memory stays bounded", () => {
  expect(new TextEncoder().encode(KB_BODY).length).toBeGreaterThan(900);
  for (let i = 0; i < 100; i++) renderMarkdown(KB_BODY);
  const warm = md2htmlMemoryBytes();
  // Small after the warm-up, so there is no free heap for a leak to hide in.
  expect(warm).toBeLessThan(4 * 1024 * 1024);
  for (let i = 0; i < 10_000; i++) renderMarkdown(KB_BODY);
  expect(md2htmlMemoryBytes()).toBeLessThanOrEqual(warm + 65_536);
});
