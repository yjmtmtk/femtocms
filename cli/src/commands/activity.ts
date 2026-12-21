import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { clean, moreLine, print, table } from "../output";
import { clientFor, guarded, isJson, pageQuery } from "./shared";

export interface ActivityOpts {
  since?: string; until?: string; user?: string; action?: string; collection?: string; target?: string;
  limit?: string | number; offset?: string | number; after?: string | number;
}

interface ActivityItem {
  at: string; action: string; targetType: string; targetId: string | null; collection: string | null; label: string | null;
  user: string | null; connection: string | null; message: string | null;
}
interface ActivityPage { items: ActivityItem[]; hasMore: boolean; nextOffset?: number; nextAfter?: number }

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/**
 * `<n>m|h|d|w` (minutes, hours, days, weeks) as the ISO time that long before `now`; anything else, or a duration beyond the
 * range of a date, as typed (the server checks it and says why).
 */
export function cliTime(value: string, now: Date): string {
  const m = /^(\d+)([mhdw])$/.exec(value);
  const at = m ? new Date(now.getTime() - Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS]) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : value;
}

/** One page of the activity log, newest first (oldest first with `after`). Only the options given are sent. */
export async function activityList(client: FemtoClient, o: ActivityOpts, now: Date = new Date()): Promise<unknown> {
  return client.request("GET", "/api/activity", {
    query: {
      since: o.since === undefined ? undefined : cliTime(o.since, now),
      until: o.until === undefined ? undefined : cliTime(o.until, now),
      user: o.user, action: o.action, collection: o.collection, target: o.target, after: o.after === undefined ? undefined : String(o.after), ...pageQuery(o),
    },
  });
}

/** An entry as `<collection>/<title>`, anything else by its label, else its id. */
function target(i: ActivityItem): string {
  const name = i.label ?? i.targetId;
  if (name === null) return "-";
  return clean(i.targetType === "entry" && i.collection ? `${i.collection}/${name}` : name);
}

function humanActivity(r: unknown): string {
  const page = r as ActivityPage;
  // After a given row id the answer says where to look next, even when nothing is new; the offset line does not apply.
  const next = typeof page.nextAfter === "number" ? `\nNext: --after ${page.nextAfter}${page.hasMore ? " (more waiting: run it again now)" : ""}` : "";
  if (page.items.length === 0) return "(none)" + next;
  const rows = page.items.map((i) => [
    i.at, i.user === null ? "-" : clean(i.user), i.connection === null ? "-" : clean(i.connection), i.action, target(i), i.message === null ? "-" : clean(i.message),
  ]);
  return table([["at", "user", "via", "action", "target", "message"], ...rows]) + (next || moreLine(page));
}

export function registerActivity(program: Command): void {
  program
    .command("activity")
    .description("Show what happened on the site and who did it, newest first, or since a row with --after (what your role may read)")
    .option("--since <time>", "ISO time, or a duration before now: 30m, 12h, 7d, 2w")
    .option("--until <time>", "Only what happened before this time (ISO time or a duration, as --since)")
    .option("--user <name>", "Only what this user did (a name or user id; removed users too)")
    .option("--action <action>", "e.g. entry.publish, or entry. for every entry action")
    .option("--collection <name>", "Only what happened in this collection")
    .option("--target <id>", "Only what happened to this item (an entry, media, collection, user or key id)")
    .option("--limit <n>", "Rows per page (default 50; a number above the site's list maximum is lowered)")
    .option("--offset <n>", "Start position")
    .option("--after <id>", "Show what happened after this row id, oldest first (the Next: --after value of your last look; 0 = from the oldest row kept)")
    .action(
      guarded(async (o: ActivityOpts, cmd: Command) => {
        print(await activityList(clientFor(cmd), o), { json: isJson(cmd), human: humanActivity });
      }),
    );
}
