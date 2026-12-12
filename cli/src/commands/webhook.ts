import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { print } from "../output";
import { clientFor, guarded, isJson } from "./admin";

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

export function registerWebhook(program: Command): void {
  program
    .command("webhook [url]")
    .description(
      "Show, set or clear the rebuild webhook (admin only): within a minute of a change to what the public sees, the production " +
        "site POSTs to this https URL, e.g. a Cloudflare Pages, Netlify or Vercel deploy hook. Local dev does not call it",
    )
    .option("--clear", "Remove the webhook")
    .action(
      guarded(async (url: string | undefined, o: { clear?: boolean }, cmd: Command) => {
        if (url !== undefined && o.clear) throw new Error("Pass a URL or --clear, not both");
        const client = clientFor(cmd);
        const result = o.clear ? await webhookClear(client) : url !== undefined ? await webhookSet(client, url) : await webhookShow(client);
        print(result, { json: isJson(cmd), human: webhookText });
      }),
    );
}
