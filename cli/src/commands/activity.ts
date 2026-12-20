import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { clean, print, table } from "../output";
import { clientFor, guarded, isJson } from "./shared";

export interface ActivityOpts {
  since?: string; until?: string; user?: string; action?: string; collection?: string; target?: string;
  limit?: string | number; offset?: string | number;
}

interface ActivityItem {
  at: string; action: string; targetType: string; targetId: string | null; collection: string | null; label: string | null;
  user: string | null; connection: string | null; message: string | null;
}
interface ActivityPage { items: ActivityItem[]; hasMore: boolean; nextOffset?: number }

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

/** One page of the activity log, newest first. Only the options given are sent. */
export async function activityList(client: FemtoClient, o: ActivityOpts, now: Date = new Date()): Promise<unknown> {
  const str = (v: string | number | undefined) => (v === undefined ? undefined : String(v));
  return client.request("GET", "/api/activity", {
    query: {
      since: o.since === undefined ? undefined : cliTime(o.since, now),
      until: o.until === undefined ? undefined : cliTime(o.until, now),
      user: o.user, action: o.action, collection: o.collection, target: o.target, limit: str(o.limit), offset: str(o.offset),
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
  if (page.items.length === 0) return "(none)";
  const rows = page.items.map((i) => [
    i.at, i.user === null ? "-" : clean(i.user), i.connection === null ? "-" : clean(i.connection), i.action, target(i), i.message === null ? "-" : clean(i.message),
  ]);
  return table([["at", "user", "via", "action", "target", "message"], ...rows]) +
    (page.hasMore && typeof page.nextOffset === "number" ? `\nMore: --offset ${page.nextOffset}` : "");
}

export function registerActivity(program: Command): void {
  program
    .command("activity")
    .description("Show what happened on the site and who did it, newest first (what your role may read)")
    .option("--since <time>", "ISO time, or a duration before now: 30m, 12h, 7d, 2w")
    .option("--until <time>", "Only what happened before this time (ISO time or a duration, as --since)")
    .option("--user <name>", "Only what this user did (a name or user id; removed users too)")
    .option("--action <action>", "e.g. entry.publish, or entry. for every entry action")
    .option("--collection <name>", "Only what happened in this collection")
    .option("--target <id>", "Only what happened to this item (an entry, media, collection, user or key id)")
    .option("--limit <n>", "Rows per page (default 50; a number above the site's list maximum is lowered)")
    .option("--offset <n>", "Start position")
    .action(
      guarded(async (o: ActivityOpts, cmd: Command) => {
        print(await activityList(clientFor(cmd), o), { json: isJson(cmd), human: humanActivity });
      }),
    );
}
