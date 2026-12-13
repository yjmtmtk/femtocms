import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanSite } from "../src/site/scan";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-scan-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function files(map: Record<string, string>) {
  for (const [rel, text] of Object.entries(map)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

const NEWS = { name: "news", kind: "list" as const, href: "https://cafe.test/news/{slug}" };
const ABOUT = { name: "about", kind: "single" as const, href: null };
const entry = (c: string, extra = "") => `<html><body><div data-femtocms-entry="${c}"${extra}></div></body></html>`;

describe("scanSite", () => {
  it("maps a collection's href path to the page holding its entry embed", () => {
    files({ "index.html": "<p>home</p>", "news.html": entry("news") });
    const r = scanSite(dir, [NEWS]);
    expect(r.problems).toEqual([]);
    expect(r.routes).toEqual([{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html", origin: "https://cafe.test" }]);
  });

  it("an {id} href, a page in a folder, and quotes or spacing around the attribute", () => {
    files({ "blog/post.html": `<article data-femtocms-entry = 'posts' class="x"></article>` });
    const r = scanSite(dir, [{ name: "posts", kind: "list", href: "https://cafe.test/blog/p/{id}" }]);
    expect(r.routes).toEqual([{ pattern: "/blog/p/{id}", collection: "posts", param: "id", page: "blog/post.html", origin: "https://cafe.test" }]);
  });

  it("a non-ASCII href path stays percent-encoded, as request paths arrive", () => {
    files({ "news.html": entry("news") });
    const r = scanSite(dir, [{ ...NEWS, href: "https://cafe.test/お知らせ/{slug}" }]);
    expect(r.routes).toEqual([{ pattern: "/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B/{slug}", collection: "news", param: "slug", page: "news.html", origin: "https://cafe.test" }]);
    expect(r.workerFirst).toEqual(["/news", "/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B/*"]);
  });

  it("ignores entry embeds with a fixed data-slug, single collections, and collections whose href has no path placeholder", () => {
    files({
      "news.html": entry("news", ` data-slug="fixed"`),
      "about.html": entry("about"),
      "q.html": entry("q"),
      "d.html": entry("d"),
      "none.html": entry("none"),
    });
    const r = scanSite(dir, [
      NEWS, ABOUT,
      { name: "q", kind: "list", href: "https://cafe.test/q.html?slug={slug}" },
      { name: "d", kind: "list", href: "https://cafe.test/d/{publishedAt}/{slug}" },
      { name: "none", kind: "list", href: null },
    ]);
    expect(r.routes).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it("two pages with an entry embed for a routed collection is a problem naming both files", () => {
    files({ "news.html": entry("news"), "old/news.html": entry("news") });
    const r = scanSite(dir, [NEWS]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("news.html");
    expect(r.problems[0]).toContain("old/news.html");
    expect(r.problems[0]).toContain('"news"');
    // Without an href nothing is routed, so two article pages are fine.
    expect(scanSite(dir, [{ ...NEWS, href: null }]).problems).toEqual([]);
  });

  it("overlapping patterns are a problem naming both collections and pages", () => {
    files({ "news.html": entry("news"), "posts.html": entry("posts") });
    const r = scanSite(dir, [NEWS, { name: "posts", kind: "list", href: "https://cafe.test/news/{id}" }]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/\/news\/\{slug\}.*\/news\/\{id\}|\/news\/\{id\}.*\/news\/\{slug\}/);
    expect(r.problems[0]).toContain("posts.html");
  });

  it("a file served under a path femtocms keeps is a problem naming the file", () => {
    files({ "embed.js": "x", "api/data.json": "{}", "api.html": "<p>", "mcp/index.html": "<p>", "media/a.png": "x", "ok.html": "<p>" });
    const r = scanSite(dir, []);
    expect(r.problems).toHaveLength(5);
    for (const f of ["embed.js", "api/data.json", "api.html", "mcp/index.html", "media/a.png"]) {
      expect(r.problems.some((p) => p.includes(f)), f).toBe(true);
    }
  });

  it("workerFirst lists the served path of every HTML file with an embed, then each route as a glob", () => {
    files({
      "index.html": `<div data-femtocms="news"></div>`,
      "news.html": entry("news"),
      "about/index.html": `<div data-femtocms-entry="about"></div>`,
      "plain.html": "<p>no embeds</p>",
      "style.css": "[data-femtocms]{}",
    });
    const r = scanSite(dir, [NEWS, ABOUT]);
    expect(r.workerFirst).toEqual(["/", "/about/", "/news", "/news/*"]);
  });

  it("workerFirst drops a page a route glob already covers (Cloudflare rejects it as redundant), and the page stays routed", () => {
    files({
      "news/index.html": `<div data-femtocms="news"></div>`, // the list, served at /news/
      "news/item.html": entry("news"), // the article page, served at /news/item
      "about.html": `<div data-femtocms-entry="about"></div>`,
    });
    const r = scanSite(dir, [NEWS, ABOUT]);
    expect(r.problems).toEqual([]);
    expect(r.workerFirst).toEqual(["/about", "/news/*"]);
    // Cloudflare's checks (workers-shared, as miniflare ships them): a rule ending in "*" makes every other rule that
    // starts with its prefix redundant; a rule matches a path as a whole, with "*" as any run of characters.
    for (const rule of r.workerFirst.filter((x) => x.endsWith("*"))) {
      expect(r.workerFirst.filter((x) => x !== rule && x.startsWith(rule.slice(0, -1))), rule).toEqual([]);
    }
    const matches = (path: string) =>
      r.workerFirst.some((rule) => new RegExp(`^${rule.split("*").map((s) => s.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")).join(".*")}$`).test(path));
    for (const path of ["/news/", "/news/item", "/news/hello", "/about"]) expect(matches(path), path).toBe(true);
    // /news is not the Worker's: the static assets answer it with a redirect to /news/ (auto-trailing-slash).
    expect(matches("/news")).toBe(false);
  });

  it("dotfiles and dot-folders are not scanned (they are not published)", () => {
    files({ ".git/x.html": entry("news"), ".hidden.html": `<div data-femtocms="x"></div>`, "news.html": entry("news") });
    const r = scanSite(dir, [NEWS]);
    expect(r.problems).toEqual([]);
    expect(r.workerFirst).toEqual(["/news", "/news/*"]);
  });
});
