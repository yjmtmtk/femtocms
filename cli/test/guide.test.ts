import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/commands/check";
import { GUIDE_TOPICS, guideHtml, guideText } from "../src/commands/guide";
import { PRESETS } from "../src/presets";

const SITE = "http://127.0.0.1:8787";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-guide-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("femtocms guide", () => {
  it("the news guide fits in 60 lines and mentions every step", () => {
    const text = guideText("news", SITE, true);
    expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(60);
    for (const part of [
      "femtocms dev", "SIGTERM", "--preset news", "entries create news", "--publish", 'data-femtocms="news"',
      'data-femtocms-entry="news"', "femtocms check index.html", "femtocms deploy", ".fcms-item",
      ...PRESETS.news!.fields.map((f) => f.name),
    ]) {
      expect(text, part).toContain(part);
    }
  });

  it("the guide's HTML passes check", async () => {
    const { list, article } = guideHtml(SITE);
    writeFileSync(join(dir, "index.html"), `<html><body>${list}</body></html>`);
    writeFileSync(join(dir, "news.html"), article);
    const routes: Record<string, unknown> = {
      "/embed.js": "/* embed */",
      "/api/collections/news": { name: "news", fields: PRESETS.news!.fields },
      "/api/news?limit=1": { items: [{ id: "e_1", slug: "a" }] },
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const body = url.origin === SITE ? routes[url.pathname + url.search] : undefined;
      if (body === undefined) return new Response("{}", { status: 404 });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const r = await runCheck([join(dir, "index.html")], { fetchImpl });
    expect(r.checks.filter((c) => c.level === "error")).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("the guide uses the given site URL", () => {
    const local = guideText("news", "http://127.0.0.1:9999", true);
    expect(local).toContain("http://127.0.0.1:9999/embed.js");
    expect(local).not.toContain("replace it");
    expect(guideText("news", "http://127.0.0.1:9999", false)).toContain("replace it");
  });

  it("an unknown topic is an error naming the topics", () => {
    expect(GUIDE_TOPICS).toEqual(["news"]);
    expect(() => guideText("nope", SITE, true)).toThrow(/Unknown guide topic "nope".*news/);
  });
});
