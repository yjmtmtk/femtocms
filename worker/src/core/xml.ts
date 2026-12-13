// XML text for the feeds and the sitemap.

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/**
 * Characters XML 1.0 does not allow are dropped (a stored string may hold them: control characters, U+FFFE/U+FFFF, and lone
 * surrogates, which toWellFormed replaces); everything else is escaped as text.
 */
export const xml = (s: string): string =>
  s.toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[&<>"']/g, (c) => XML_ESCAPES[c]!);
