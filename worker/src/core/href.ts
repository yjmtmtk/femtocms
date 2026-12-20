// Pure module: expands a collection's `href` template for one entry, and checks that its placeholders name something.

const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
/** The entry properties an href may name besides the collection's top-level fields. */
export const HREF_PROPERTIES = ["id", "slug", "status", "publishedAt", "unpublishAt", "createdAt", "updatedAt"] as const;
type Builtin = (typeof HREF_PROPERTIES)[number];

export const HREF_MAX_LENGTH = 500;

type HrefEntry = { id: string; slug: string | null; data: Record<string, unknown> } & Partial<Record<Exclude<Builtin, "id" | "slug">, unknown>>;
const isBuiltin = (name: string): name is Builtin => (HREF_PROPERTIES as readonly string[]).includes(name);

const textOf = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");

/**
 * `{slug}` (the id when the entry has none), `{id}`, the other entry properties and top-level field names; values are
 * URL-encoded, and a value that is not a string or a number (or is missing) becomes empty.
 */
export function expandHref(template: string, entry: HrefEntry): string {
  return template.replace(PLACEHOLDER_RE, (_, name: string) => {
    let v: unknown = isBuiltin(name) ? entry[name] : Object.hasOwn(entry.data, name) ? entry.data[name] : undefined;
    if (name === "slug" && textOf(v) === "") v = entry.id;
    return encodeURIComponent(textOf(v).toWellFormed());
  });
}

/** The field names (not entry properties) `template` uses, once each. */
export function hrefFields(template: string): string[] {
  const names = [...template.matchAll(PLACEHOLDER_RE)].map(m => m[1]!).filter(n => !isBuiltin(n));
  return [...new Set(names)];
}

/**
 * The placeholders of `href` that name neither an entry property nor one of `fieldNames` (as written, once each, in
 * order), or "unbalanced" when a `{` or `}` stands outside a `{…}` pair.
 */
export function hrefUnknown(href: string, fieldNames: string[]): string[] | "unbalanced" {
  const pairs = [...href.matchAll(/\{([^{}]*)\}/g)];
  if (/[{}]/.test(href.replace(/\{[^{}]*\}/g, ""))) return "unbalanced";
  const names = pairs.map((m) => m[1]!).filter((n) => !isBuiltin(n) && !fieldNames.includes(n));
  return [...new Set(names)];
}

/** Why `href` is not an acceptable template, or undefined when it is: an absolute http(s) URL of at most 500 characters. */
export function hrefProblem(href: string): string | undefined {
  if (href.length > HREF_MAX_LENGTH) return `href is longer than ${HREF_MAX_LENGTH} characters`;
  if (!/^https?:\/\//i.test(href)) return "href must be an absolute http:// or https:// URL";
  try {
    new URL(href.replace(PLACEHOLDER_RE, "x"));
  } catch {
    return "href is not a valid URL";
  }
  return undefined;
}
