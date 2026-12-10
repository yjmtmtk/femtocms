import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { PERMISSIONS, type Permission } from "../../../worker/src/core/permissions";
import { print } from "../output";
import { clientFor, guarded, isJson, keyBody, type KeysCreateOpts } from "./admin";

export interface InviteCollection { name: string; label: string | null; description: string | null }

export interface InviteInput {
  siteName: string;
  url: string;
  key: string;
  permissions: Permission[];
  collections: InviteCollection[];
}

/** More collections than this are summarised, so the message stays within about 40 lines. */
const MAX_COLLECTIONS = 6;

/** What each permission lets the key do, and what its absence means (spec §4.2 in plain English). */
const MEANING: Record<Permission, { can: string; cannot: string }> = {
  write_drafts: { can: "create drafts and edit your own drafts", cannot: "create drafts or edit drafts" },
  edit_others: { can: "edit other people's drafts", cannot: "edit other people's drafts" },
  publish: { can: "publish and unpublish entries, and create entries as published", cannot: "publish or unpublish entries" },
  edit_published: { can: "edit published entries", cannot: "edit published entries" },
  upload_media: { can: "upload images and change their alt text", cannot: "upload images" },
};

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function collectionLine(c: InviteCollection): string {
  const label = c.label ? ` (${oneLine(c.label)})` : "";
  const description = c.description ? `: ${oneLine(c.description)}` : "";
  return `- ${c.name}${label}${description}`;
}

/** The text to send to a teammate. Pure: the only key in it is the one passed in. */
export function inviteMessage(input: InviteInput): string {
  const has = (p: Permission) => input.permissions.includes(p);
  const canPublish = has("publish");
  const lines: string[] = [
    `You now have access to "${oneLine(input.siteName)}", a femtocms site, through an API key. With it your AI assistant (for example Claude Code) can read and manage this site's content for you.`,
    "",
    "Connect Claude Code:",
    `  claude mcp add --transport http femtocms ${input.url}/mcp --header "Authorization: Bearer ${input.key}"`,
    'Other MCP clients: use the same URL and key (HTTP transport, "Authorization: Bearer" header).',
    "",
    "This key can:",
    "- read all collections and all entries (drafts too) and create preview links",
    ...PERMISSIONS.filter(has).map((p) => `- ${MEANING[p].can}`),
    "This key cannot:",
    ...PERMISSIONS.filter((p) => !has(p)).map((p) => `- ${MEANING[p].cannot}`),
    "- delete media, delete anything for good, change collections or manage keys",
    "",
    "Collections on this site:",
  ];
  if (input.collections.length === 0) lines.push("- (none yet)");
  lines.push(...input.collections.slice(0, MAX_COLLECTIONS).map(collectionLine));
  const more = input.collections.length - MAX_COLLECTIONS;
  if (more > 0) lines.push(`- ...and ${more} more (call list_collections to see them all)`);

  lines.push("", "How to work:");
  if (canPublish) {
    lines.push(
      "1. Write or edit drafts first.",
      "2. Show the human the preview link (get_preview_url) and ask what to change.",
      "3. Once they approve, publish with publish_entry.",
      '4. To review others\' work, call list_entries with status "pending" to find drafts waiting for review.',
    );
  } else {
    lines.push(
      "1. Write or edit drafts. Never publish.",
      "2. Show the human the preview link (get_preview_url) and ask what to change.",
      "3. When they are happy, call request_review, then ask someone whose key can publish to publish it.",
    );
  }
  lines.push(
    "",
    "Keep the key private:",
    "- Only you use this key. Never put it in a web page, a repository or a shared channel.",
    "- If it leaks, ask the site owner to revoke it.",
  );
  return lines.join("\n");
}

export interface InviteOpts { name: string; role?: string; allow?: string; deny?: string }
export interface InviteResult { key: string; info: Record<string, unknown>; message: string }

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * Creates a member key on the connected site and builds the message to send.
 * The site and its collections are read first, so a failure there leaves no unused key behind.
 */
export async function invite(client: FemtoClient, opts: InviteOpts): Promise<InviteResult> {
  const role = opts.role ?? "contributor";
  if (role !== "contributor" && role !== "editor") throw new Error(`--role must be contributor or editor (got: "${role}")`);
  const body = keyBody({ ...opts, role } satisfies KeysCreateOpts);

  if (LOCAL_HOSTS.has(new URL(client.url).hostname)) {
    process.stderr.write("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.\n");
  }
  const root = await client.request<{ site?: unknown }>("GET", "/");
  const list = await client.request<{ items: InviteCollection[] }>("GET", "/api/collections");
  const { key, info } = await client.request<{ key: string; info: Record<string, unknown> }>("POST", "/api/keys", { json: body });

  const permissions = Array.isArray(info.permissions) ? (info.permissions as Permission[]) : body.permissions!;
  const message = inviteMessage({
    siteName: typeof root?.site === "string" && root.site !== "" ? root.site : new URL(client.url).host,
    url: client.url,
    key,
    permissions,
    collections: list.items.map((c) => ({ name: c.name, label: c.label ?? null, description: c.description ?? null })),
  });
  return { key, info, message };
}

export function registerInvite(program: Command): void {
  program
    .command("invite <name>")
    .description("Create a key for a teammate and print the message to send them (run it against your deployed site)")
    .option("--role <role>", "contributor | editor (default: contributor)")
    .option("--allow <a,b>", `Add permissions (${PERMISSIONS.join(", ")})`)
    .option("--deny <a,b>", "Remove permissions")
    .action(
      guarded(async (name: string, o: { role?: string; allow?: string; deny?: string }, cmd: Command) => {
        print(await invite(clientFor(cmd), { name, ...o }), { json: isJson(cmd), human: (r) => (r as InviteResult).message });
      }),
    );
}
