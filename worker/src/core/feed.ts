import { getCollection } from "./collections";
import type { Ctx } from "./context";
import { listEntryRecords } from "./entries";
import { collectionNotFound } from "./errors";
import { expandHref } from "./href";
import { renderMarkdown } from "./markdown";
import { withCurrentMediaUrls } from "./present";
import type { Collection, EntryRecord } from "./types";
import { xml } from "./xml";

/** Entries in one feed: the newest the public can see. */
export const FEED_SIZE = 20;

/** The `title` field when it holds text, else the first text field with a value, else the slug, else the id. */
function itemTitle(c: Collection, e: EntryRecord): string {
  const text = (name: string) => (typeof e.data[name] === "string" && e.data[name] !== "" ? (e.data[name] as string) : undefined);
  if (c.fields.some((f) => f.name === "title" && f.type === "text") && text("title")) return text("title")!;
  for (const f of c.fields) if (f.type === "text" && text(f.name)) return text(f.name)!;
  return e.slug ?? e.id;
}

/**
 * RSS 2.0 for a public list collection: the FEED_SIZE newest entries the public can see, newest first. A private, single,
 * trashed or unknown collection is `not_found` (ctx is a public caller). No lastBuildDate, so the same content gives the same ETag.
 */
export async function renderFeed(ctx: Ctx, name: string, feedUrl: string): Promise<string> {
  const c = await getCollection(ctx, name);
  if (c.kind !== "list") throw collectionNotFound(name);
  // The server's own rendering: no page budget (one invocation renders the whole feed either way).
  const { items } = await listEntryRecords(ctx, name, { limit: FEED_SIZE }, c, { budget: false });
  const markdown = c.fields.find((f) => f.type === "markdown");
  const channelLink = c.href ? new URL(c.href.replace(/\{[^}]*\}/g, "x")).origin : ctx.origin;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "<channel>",
    `<title>${xml(c.label ?? c.name)}</title>`,
    `<link>${xml(channelLink)}</link>`,
    `<description>${xml(c.description ?? c.label ?? c.name)}</description>`,
    `<atom:link href="${xml(feedUrl)}" rel="self" type="application/rss+xml"/>`,
  ];
  // One media lookup for the whole feed: links to this site's files carry the current versioned URL.
  const bodies = await withCurrentMediaUrls(
    ctx,
    items.map((e) => (markdown && typeof e.data[markdown.name] === "string" ? renderMarkdown(e.data[markdown.name] as string).trim() : "")),
  );
  for (const [i, e] of items.entries()) {
    const body = bodies[i];
    lines.push(
      "<item>",
      `<title>${xml(itemTitle(c, e))}</title>`,
      ...(c.href ? [`<link>${xml(expandHref(c.href, e))}</link>`] : []),
      ...(body ? [`<description>${xml(body)}</description>`] : []),
      ...(e.publishedAt ? [`<pubDate>${new Date(e.publishedAt).toUTCString()}</pubDate>`] : []),
      `<guid isPermaLink="false">${xml(e.id)}</guid>`,
      "</item>",
    );
  }
  lines.push("</channel>", "</rss>", "");
  return lines.join("\n");
}
