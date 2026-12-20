import type { Command } from "commander";
import { FemtoClient } from "../client";
import { resolveProfile, type Profile } from "../config";
import { WEBHOOK_CRON, WEBHOOK_IDLE_CRON } from "../deploy/build-output";
import { applySchedule, boundCf, withWorkDir } from "../deploy/cloudflare";
import type { Runner } from "../deploy/tools";
import { print } from "../output";
import { guarded, isJson, messageOf, messageOption } from "./admin";
import { assertBundled, cfTool, stderrLog, stdoutLog } from "./deploy";

export interface WebhookState {
  url: string | null; lastSentAt: string | null; lastAttemptAt: string | null; lastStatus: number | null; lastError: string | null;
}

export const webhookShow = (client: FemtoClient): Promise<WebhookState> => client.request("GET", "/api/webhook");
export const webhookSet = (client: FemtoClient, url: string): Promise<WebhookState> =>
  client.request("PUT", "/api/webhook", { json: { url } });
/** `message: false` leaves the client's message off: the rollback of a failed set is not the user's reason to clear. */
export const webhookClear = (client: FemtoClient, opts: { message?: false } = {}): Promise<WebhookState> =>
  client.request("DELETE", "/api/webhook", opts);

export function webhookText(r: unknown): string {
  const s = r as WebhookState;
  if (!s.url) return "No webhook is set.";
  const status = s.lastStatus !== null ? ` (HTTP ${s.lastStatus})` : "";
  const attempt = s.lastAttemptAt ?? s.lastSentAt;
  const lines = [`Webhook: ${s.url}`];
  // The status belongs to the last attempt: on the sent line when that attempt was the success, else on its own line.
  lines.push(`Last sent: ${s.lastSentAt ?? "never"}${s.lastSentAt && attempt === s.lastSentAt && !s.lastError ? status : ""}`);
  if (attempt && attempt !== s.lastSentAt) lines.push(`Last attempt: ${attempt}${status}`);
  if (s.lastError) lines.push(`Last error: ${s.lastError}`);
  return lines.join("\n");
}

const CRON_LIMIT_HINT =
  "Hint: Workers Free allows 5 Cron Triggers per account (Workers Paid 1,000). Delete one you no longer need in the Cloudflare " +
  "dashboard (Workers & Pages, the Worker, Triggers, delete), or move to Workers Paid, then run this again.";

/**
 * `femtocms webhook [url] [--clear]`. The webhook needs a minute Cron Trigger on the production Worker, so setting it
 * stores the URL (the site validates it) and then registers the schedule with cf; if cf refuses (the account's Cron
 * Trigger limit, say), the URL is removed again so the site never claims a webhook that cannot run. The local site has
 * no cron, so it is refused. cf 1.0 cannot remove a schedule, so --clear removes the URL and swaps the minute schedule for
 * a yearly one that finds no URL and returns; the slot stays in use until the trigger is deleted in the dashboard.
 */
export async function runWebhookCommand(o: {
  /** `local` marks the site femtocms dev runs (a saved production profile may be named "local" too). */
  target: { name: string; profile: Profile; local?: true };
  url?: string;
  clear?: boolean;
  cf: () => Promise<Runner>;
  log: (s: string) => void;
  client?: FemtoClient;
  /** `-m`: the why of the change. */
  message?: string;
}): Promise<WebhookState> {
  const { profile } = o.target;
  if (o.message !== undefined && o.url === undefined && !o.clear) {
    throw new Error("--message is for a change: pass a URL to set the webhook, or --clear");
  }
  if (o.target.local) {
    throw new Error(
      "The webhook works only in production: femtocms dev runs no cron, so it would never be called. " +
        "Run this with --profile <name> of the deployed site (or from a folder linked to it by femtocms deploy)",
    );
  }
  const client = o.client ?? new FemtoClient(profile, undefined, { message: o.message });
  const site = profile.site;
  if (o.clear) {
    const state = await webhookClear(client);
    if (!site) {
      o.log(
        "Removed the webhook. The Worker's cron schedule could not be changed: this connection has no Cloudflare details " +
          "(it was not saved by femtocms deploy). The minute run now finds no URL and returns, so it calls nothing.",
      );
      return state;
    }
    const cf = await o.cf();
    try {
      await withWorkDir((dir) => applySchedule(boundCf(cf, dir, site.accountId), dir, { ...site, plan: site.plan ?? "free" }, WEBHOOK_IDLE_CRON));
    } catch (e) {
      o.log(
        `Removed the webhook, but changing the cron schedule failed:\n${(e as Error).message}\n` +
          `The minute schedule may still be registered on the Worker "${site.workerName}". That is harmless: each run finds no URL and returns.`,
      );
      return state;
    }
    o.log(
      `Removed the webhook. cf cannot remove a cron schedule, so the Worker "${site.workerName}" now runs once a year instead, ` +
        "finds no URL and returns. It still uses a Cron Trigger slot until you delete the trigger in the Cloudflare dashboard " +
        "(Workers & Pages, the Worker, Triggers, delete).",
    );
    return state;
  }
  if (o.url === undefined) return webhookShow(client);
  if (!site) {
    throw new Error(
      "Setting the webhook also registers a minute schedule on the Worker, which needs the Cloudflare details that femtocms deploy " +
        "saves. Run this from the project folder linked to production, or with --profile <name> of the deployed site",
    );
  }
  const state = await webhookSet(client, o.url);
  const cf = await o.cf();
  try {
    await withWorkDir((dir) => applySchedule(boundCf(cf, dir, site.accountId), dir, { ...site, plan: site.plan ?? "free" }, WEBHOOK_CRON));
  } catch (e) {
    await webhookClear(client, { message: false });
    throw new Error(
      `Could not register the minute schedule on Cloudflare, so the webhook was removed again.\n${(e as Error).message}\n${CRON_LIMIT_HINT}`,
    );
  }
  o.log(`Registered the minute schedule on the Worker "${site.workerName}": within a minute of a change to what the public sees, it calls the webhook.`);
  return state;
}

export function registerWebhook(program: Command): void {
  messageOption(
    program
      .command("webhook [url]")
      .description(
        "Show, set or clear the rebuild webhook of a production site (admin only): within a minute of a change to what the public " +
          "sees, the site POSTs to this https URL, e.g. a Cloudflare Pages, Netlify or Vercel deploy hook. Setting it also registers " +
          "the Worker's minute Cron Trigger with cf. Not for the local site (dev runs no cron)",
      )
      .option("--clear", "Remove the webhook"),
  ).action(
      guarded(async (url: string | undefined, o: { clear?: boolean }, cmd: Command) => {
        if (url !== undefined && o.clear) throw new Error("Pass a URL or --clear, not both");
        const g = cmd.optsWithGlobals();
        const target = resolveProfile({ profile: g.profile as string | undefined, local: g.local as boolean | undefined, cwd: process.cwd(), env: process.env });
        if (url !== undefined) assertBundled();
        const json = isJson(cmd);
        const result = await runWebhookCommand({
          target, url, clear: o.clear, message: messageOf(cmd), cf: async () => (await cfTool()).cf, log: json ? stderrLog : stdoutLog,
        });
        print(result, { json, human: webhookText });
      }),
    );
}
