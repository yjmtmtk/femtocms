// Head tags for an article page (the entry a keyed entry embed showed), added only where the page has none of its own.
// The <title> is not handled here: data-document-title already sets it while rendering.

/** The entry as the public API presents it (only what the head tags read). */
interface ApiItem {
  id?: string;
  slug?: string | null;
  data?: Record<string, unknown>;
  html?: Record<string, unknown>;
}

const EXCERPT_LENGTH = 120;

// An image value: has a URL, and a mimeType of image/* (or none, in values from before they carried one).
function isImageMedia(v: unknown): v is { url: string } {
  const m = v as { url?: unknown; mimeType?: unknown } | null;
  return !!m && typeof m === "object" && typeof m.url === "string" && /^https?:\/\//i.test(m.url) && (typeof m.mimeType !== "string" || m.mimeType.startsWith("image/"));
}

/**
 * A description field when the entry has one, else about 120 characters of the first Markdown field as plain text.
 * A <br> (a single newline in the Markdown) has no text and no newline after it, so each one becomes a space
 * before the text is read: "line one<br>line two" must not read "line oneline two".
 */
export function describeEntry(document: any, item: ApiItem): string {
  const own = item.data?.description;
  if (typeof own === "string" && own.trim()) return own.trim();
  const first = Object.values(item.html ?? {}).find((v) => typeof v === "string" && v);
  if (typeof first !== "string") return "";
  const box = document.createElement("div");
  box.innerHTML = first;
  for (const br of Array.from(box.querySelectorAll("br")) as any[]) br.replaceWith(document.createTextNode(" "));
  const text = String(box.textContent ?? "").replace(/\s+/g, " ").trim();
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…` : text;
}

/** The first image's URL, if any (a file that is not an image never becomes og:image). */
export function imageOf(item: ApiItem): string {
  const hit = Object.values(item.data ?? {}).find(isImageMedia);
  return hit ? hit.url : "";
}

/** Adds canonical, og:* and meta description for an article. Tags the page already has stay as they are. */
export function addHeadTags(document: any, item: ApiItem, canonical: string): void {
  const head = document.head;
  if (!head) return;
  const has = (selector: string) => !!head.querySelector(selector);
  const meta = (attr: "name" | "property", key: string, content: string) => {
    if (!content || has(`meta[${attr}="${key}"]`)) return;
    const el = document.createElement("meta");
    // linkedom writes the last attribute set first: this order serializes as <meta property="…" content="…">.
    el.setAttribute("content", content);
    el.setAttribute(attr, key);
    head.appendChild(el);
  };
  if (canonical && !has('link[rel="canonical"]')) {
    const link = document.createElement("link");
    link.setAttribute("href", canonical);
    link.setAttribute("rel", "canonical");
    head.appendChild(link);
  }
  const title = item.data?.title;
  const description = describeEntry(document, item);
  meta("property", "og:title", typeof title === "string" ? title : "");
  meta("property", "og:type", "article");
  meta("property", "og:url", canonical);
  meta("property", "og:image", imageOf(item));
  meta("property", "og:description", description);
  meta("name", "description", description);
}
