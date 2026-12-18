/// <reference types="vite/client" />
// The shared render fixtures (spec/render/*.json), loaded through Vite so they work in the workers pool as well as in node.

export type RenderFixture = {
  name: string;
  title?: string;
  /** Attributes of <html> (site-wide defaults such as data-date-format). */
  htmlAttributes?: Record<string, string>;
  html: string;
  env: { pageUrl: string; timeZone?: string; route?: { collection: string; key: string } };
  data: Record<string, unknown>;
  expected: string;
  expectedTitle?: string;
};

const modules = import.meta.glob("../../../spec/render/*.json", { eager: true, import: "default" }) as Record<string, RenderFixture>;

/** [file name, fixture] pairs in file name order. */
export const renderFixtures: [string, RenderFixture][] = Object.entries(modules)
  .map(([p, fx]) => [p.slice(p.lastIndexOf("/") + 1), fx] as [string, RenderFixture])
  .sort((a, b) => a[0].localeCompare(b[0]));

export function renderFixture(file: string): RenderFixture {
  const hit = renderFixtures.find(([f]) => f === file);
  if (!hit) throw new Error(`no render fixture ${file}`);
  return structuredClone(hit[1]);
}

/**
 * Throws when a fixture's list answer holds a field the request did not ask for (in an item's data or html): the server
 * sends only the fields named in fields=, so such a fixture would show what a real page cannot.
 */
export function assertAskedFields(key: string, req: { kind: string; fields?: string[] }, body: unknown): void {
  if (req.kind !== "list" || !req.fields) return;
  const items = (body as { items?: unknown } | null)?.items;
  for (const item of Array.isArray(items) ? items : []) {
    for (const part of ["data", "html"] as const) {
      const extra = Object.keys((item as Record<string, object>)?.[part] ?? {}).filter((k) => !req.fields!.includes(k));
      if (extra.length) throw new Error(`fixture answer for ${key} has ${part}.${extra.join(", ")}, which the request did not ask for`);
    }
  }
}

const ATTR_RE = /\s+([^\s=>\/]+)(?:="([^"]*)")?/g;

/**
 * Markup in a comparable form: whitespace between tags removed and the attributes of every tag sorted, because DOM
 * implementations differ in the order they serialize attributes (linkedom puts a newly set attribute first).
 */
export function normalizeMarkup(html: string): string {
  return html
    .replace(/>\s+</g, "><")
    .trim()
    .replace(/<([a-zA-Z][\w-]*)((?:\s+[^\s=>\/]+(?:="[^"]*")?)*)\s*(\/?)>/g, (_, tag: string, attrs: string, slash: string) => {
      const list: string[] = [];
      attrs.replace(ATTR_RE, (_m: string, name: string, value: string | undefined) => {
        // "&" must stay "&amp;" in a rendered attribute (a raw "&#106;" would decode in the visitor's browser): compared as written.
        list.push(value === undefined ? `${name}=""` : `${name}="${value}"`);
        return "";
      });
      list.sort();
      return `<${tag}${list.length ? " " + list.join(" ") : ""}${slash}>`;
    });
}
