// Pure module: the CLI and the Worker import this. No Env / D1 / Ctx / cloudflare:* imports, no Node APIs.

/** A preview link's lifetime in seconds: the default and the most a caller may ask for (`ttlSeconds`, `preview --ttl`). */
export const DEFAULT_PREVIEW_TTL_SECONDS = 86_400;
export const MAX_PREVIEW_TTL_SECONDS = 2_592_000;

/** Told to whoever creates a preview link: the website's own pages can show the draft too (embed.js and femtocms's
 *  server renders read ?preview=). pageUrl: the entry's page from the collection's href, when it has one. */
export function previewSiteHint(token: string, pageUrl?: string | null): string {
  if (pageUrl) return `To show the draft in the website's own design, open ${pageUrl} (its page must load embed.js or be rendered by femtocms).`;
  return `If the website's article page loads embed.js, add preview=${token} to its URL (e.g. news.html?slug=<slug>&preview=${token}) to show the draft in the site's own design.`;
}
