import type { Command } from "commander";
import { FemtoClient } from "../client";
import { resolveProfile, type Profile } from "../config";
import { boundCf, registerSchedule, withWorkDir } from "../deploy/cloudflare";
import type { Runner } from "../deploy/tools";
import { print } from "../output";
import { guarded, isJson } from "./admin";
import { assertBundled, cfTool, stderrLog, stdoutLog } from "./deploy";

export interface WebhookState { url: string | null; lastSentAt: string | null; lastStatus: number | null; lastError: string | null }

export const webhookShow = (client: FemtoClient): Promise<WebhookState> => client.request("GET", "/api/webhook");
export const webhookSet = (client: FemtoClient, url: string): Promise<WebhookState> =>
  client.request("PUT", "/api/webhook", { json: { url } });
export const webhookClear = (client: FemtoClient): Promise<WebhookState> => client.request("DELETE", "/api/webhook");

export function webhookText(r: unknown): string {
  const s = r as WebhookState;
  if (!s.url) return "No webhook is set.";
  const lines = [`Webhook: ${s.url}`];
  if (s.lastSentAt) lines.push(`Last sent: ${s.lastSentAt}${s.lastStatus !== null && !s.lastError ? ` (HTTP ${s.lastStatus})` : ""}`);
  if (s.lastError) lines.push(`Last error: ${s.lastError}`);
  return lines.join("\n");
}

const CRON_LIMIT_HINT =
  "Hint: Workers Free allows 5 Cron Triggers per account (Workers Paid 250). Delete one you no longer need in the Cloudflare " +
  "dashboard (the Worker's Settings, Triggers), or move to Workers Paid, then run this again.";

/**
 * `femtocms webhook [url] [--clear]`. The webhook needs a minute Cron Trigger on the production Worker, so setting it
 * stores the URL (the site validates it) and then registers the schedule with cf; if cf refuses (the account's Cron
 * Trigger limit, say), the URL is removed again so the site never claims a webhook that cannot run. The local site has
 * no cron, so it is refused. cf 1.0 cannot remove a schedule: --clear removes the URL and says where to delete it.
 */
export async function runWebhookCommand(o: {
  target: { name: string; profile: Profile };
  url?: string;
  clear?: boolean;
  cf: () => Promise<Runner>;
  log: (s: string) => void;
  client?: FemtoClient;
}): Promise<WebhookState> {
  const { name, profile } = o.target;
  if (name === "local") {
    throw new Error(
      "The webhook works only in production: femtocms dev runs no cron, so it would never be called. " +
        "Run this with --profile <name> of the deployed site (or from a folder linked to it by femtocms deploy)",
    );
  }
  const client = o.client ?? new FemtoClient(profile);
  const site = profile.site;
  if (o.clear) {
    const state = await webhookClear(client);
    if (site) {
      o.log(
        `Removed the webhook. The minute schedule stays on the Worker "${site.workerName}" (cf cannot remove it); each run now ` +
          "reads one setting and stops. To free its Cron Trigger slot, delete it in the Cloudflare dashboard: the Worker's Settings, Triggers.",
      );
    }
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
    await withWorkDir((dir) => registerSchedule(boundCf(cf, dir, site.accountId), dir, site));
  } catch (e) {
    await webhookClear(client);
    throw new Error(
      `Could not register the minute schedule on Cloudflare, so the webhook was removed again.\n${(e as Error).message}\n${CRON_LIMIT_HINT}`,
    );
  }
  o.log(`Registered the minute schedule on the Worker "${site.workerName}": within a minute of a change to what the public sees, it calls the webhook.`);
  return state;
}

export function registerWebhook(program: Command): void {
  program
    .command("webhook [url]")
    .description(
      "Show, set or clear the rebuild webhook of a production site (admin only): within a minute of a change to what the public " +
        "sees, the site POSTs to this https URL, e.g. a Cloudflare Pages, Netlify or Vercel deploy hook. Setting it also registers " +
        "the Worker's minute Cron Trigger with cf. Not for the local site (dev runs no cron)",
    )
    .option("--clear", "Remove the webhook")
    .action(
      guarded(async (url: string | undefined, o: { clear?: boolean }, cmd: Command) => {
        if (url !== undefined && o.clear) throw new Error("Pass a URL or --clear, not both");
        const g = cmd.optsWithGlobals();
        const target = resolveProfile({ profile: g.profile as string | undefined, local: g.local as boolean | undefined, cwd: process.cwd(), env: process.env });
        if (url !== undefined) assertBundled();
        const json = isJson(cmd);
        const result = await runWebhookCommand({
          target, url, clear: o.clear, cf: async () => (await cfTool()).cf, log: json ? stderrLog : stdoutLog,
        });
        print(result, { json, human: webhookText });
      }),
    );
}
