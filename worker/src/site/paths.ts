// The paths femtocms keeps for itself when it also serves a site; everything else belongs to the site.
// The patterns are in the Workers static assets `run_worker_first` glob form and are published in docs/reference.md.

export const KEPT_PATH_PATTERNS: string[] = [
  "/api",
  "/api/*",
  "/mcp",
  "/mcp/*",
  "/media/*",
  "/feed/*",
  "/embed.js",
  "/preview/*",
  "/oauth/*",
  // Only the OAuth documents: a site may keep its own /.well-known/ files (security.txt and the like).
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/*",
];

/** True when a URL path (or a site file's path, with a leading "/") is one of femtocms's own. */
export function isKeptPath(path: string): boolean {
  return KEPT_PATH_PATTERNS.some((p) => (p.endsWith("/*") ? path.startsWith(p.slice(0, -1)) : path === p));
}
