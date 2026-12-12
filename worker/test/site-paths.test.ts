import { expect, it } from "vitest";
import { isKeptPath, KEPT_PATH_PATTERNS } from "../src/site/paths";

it("the kept paths are femtocms's own routes", () => {
  for (const p of ["/api", "/api/", "/api/news", "/api/news/a", "/mcp", "/media/m_1/a.png", "/feed/news", "/embed.js",
    "/preview/abc.def", "/oauth/authorize", "/oauth/token", "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    expect(isKeptPath(p), p).toBe(true);
  }
});

it("everything else belongs to the site", () => {
  for (const p of ["/", "/index.html", "/news", "/news.html", "/apis", "/api.html", "/mcp.html", "/media", "/embed.json",
    "/feeds/x", "/previews", "/.well-known/security.txt", "/assets/api/x.js"]) {
    expect(isKeptPath(p), p).toBe(false);
  }
});

it("the patterns are in the run_worker_first glob form", () => {
  expect(KEPT_PATH_PATTERNS).toContain("/api/*");
  expect(KEPT_PATH_PATTERNS.every((p) => p.startsWith("/"))).toBe(true);
});
