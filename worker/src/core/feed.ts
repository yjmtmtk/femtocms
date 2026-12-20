import { getCollection } from "./collections";
import type { Ctx } from "./context";
import { listEntryRecords } from "./entries";
import { collectionNotFound } from "./errors";
import { expandHref } from "./href";
import { renderMarkdown } from "./markdown";
import { withCurrentMediaUrls } from "./present";
import { entryTitle } from "./revisions";
import type { EntryRecord } from "./types";
import { xml } from "./xml";

/** Entries in one feed: the newest the public can see. */
export const FEED_SIZE = 20;

/** The entry's `description` when it is a string with something in it (trimmed), else undefined. */
function itemSummary(e: EntryRecord): string | undefined {
  const d = e.data.description;
  return typeof d === "string" && d.trim() !== "" ? d.trim() : undefined;
}

/**
 * RSS 2.0 for a public list collection: the FEED_SIZE newest entries the public can see, newest first. A private, single,
 * trashed or unknown collection is `not_found` (ctx is a public caller). No lastBuildDate, so the same content gives the same ETag.
 */
export async function renderFeed(ctx: Ctx, name: string, feedUrl: string): Promise<string> {
  const c = await getCollection(ctx, name);
  if (c.kind !== "list") throw collectionNotFound(name);
  const { items } = await listEntryRecords(ctx, name, { limit: FEED_SIZE }, c);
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
    items.map((e) =>
      !itemSummary(e) && markdown && typeof e.data[markdown.name] === "string" ? renderMarkdown(e.data[markdown.name] as string).trim() : "",
    ),
  );
  for (const [i, e] of items.entries()) {
    const description = itemSummary(e) ?? bodies[i];
    lines.push(
      "<item>",
      `<title>${xml(entryTitle(e.data, e.slug, e.id))}</title>`,
      ...(c.href ? [`<link>${xml(expandHref(c.href, e))}</link>`] : []),
      ...(description ? [`<description>${xml(description)}</description>`] : []),
      ...(e.publishedAt ? [`<pubDate>${new Date(e.publishedAt).toUTCString()}</pubDate>`] : []),
      `<guid isPermaLink="false">${xml(e.id)}</guid>`,
      "</item>",
    );
  }
  lines.push("</channel>", "</rss>", "");
  return lines.join("\n");
}
