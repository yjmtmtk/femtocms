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

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function collectionLine(c: InviteCollection): string {
  const label = c.label ? ` (${oneLine(c.label)})` : "";
  const description = c.description ? `: ${oneLine(c.description)}` : "";
  return `- ${c.name}${label}${description}`;
}

/**
 * The text to send to a teammate. Pure: the only key in it is the one passed in.
 * The can / cannot lines and the workflow follow the MCP server's member instructions (worker/src/mcp/server.ts):
 * creating a draft needs write_drafts or publish; editing or requesting review of a draft needs write_drafts or edit_others.
 */
export function inviteMessage(input: InviteInput): string {
  const has = (p: Permission) => input.permissions.includes(p);
  const canCreate = has("write_drafts") || has("publish");
  const canEditDrafts = has("write_drafts") || has("edit_others");
  const canPublish = has("publish");

  const can = [
    "read all collections and all entries (drafts too) and create preview links",
    ...(canCreate ? ["create draft entries"] : []),
    ...(has("write_drafts") ? ["edit your own drafts"] : []),
    ...(has("edit_others") ? ["edit other people's drafts"] : []),
    ...(has("edit_published") ? ["edit published entries"] : []),
    ...(canPublish ? ["publish and unpublish entries, and create entries as published"] : []),
    ...(has("upload_media") ? ["upload images and change their alt text"] : []),
  ];
  const cannot = [
    ...(canCreate ? [] : ["create entries"]),
    ...(canEditDrafts ? [] : ["edit drafts"]),
    ...(has("write_drafts") && !has("edit_others") ? ["edit other people's drafts"] : []),
    ...(has("edit_others") && !has("write_drafts") ? ["edit your own drafts"] : []),
    ...(has("edit_published") ? [] : ["edit published entries"]),
    ...(canPublish ? [] : ["publish or unpublish entries"]),
    ...(has("upload_media") ? [] : ["upload images"]),
    "delete media, delete anything for good, change collections or manage keys",
  ];

  const draftWork =
    canCreate && canEditDrafts ? "Create or edit drafts." : canCreate ? "Create drafts." : canEditDrafts ? "Edit existing drafts." : "";
  const steps: string[] = [];
  if (draftWork) steps.push(`${draftWork}${canPublish ? "" : " Never publish."}`);
  if (draftWork || has("edit_published")) steps.push("Show the human the preview link (get_preview_url) and ask what to change.");
  if (canPublish) {
    steps.push(
      "Once they approve, publish with publish_entry.",
      'To review others\' work, call list_entries with status "pending" to find drafts waiting for review.',
    );
  } else if (canEditDrafts) {
    steps.push("When they are happy, call request_review, then ask someone whose key can publish to publish it.");
  }
  if (has("edit_published") && !canPublish) {
    steps.push("Edits to published entries go live immediately, so check them carefully before saving.");
  }
  if (steps.length === 0) {
    steps.push("This key can only upload images: use upload_media and hand the media id to someone who can edit entries.");
  }

  const lines: string[] = [
    `You now have access to "${oneLine(input.siteName)}", a femtocms site, through an API key. With it your AI assistant (for example Claude Code) can read and manage this site's content for you.`,
    "",
    "Connect Claude Code:",
    `  claude mcp add --transport http femtocms ${input.url}/mcp --header "Authorization: Bearer ${input.key}"`,
    'Other MCP clients: use the same URL and key (HTTP transport, "Authorization: Bearer" header).',
    "",
    "This key can:",
    ...can.map((l) => `- ${l}`),
    "This key cannot:",
    ...cannot.map((l) => `- ${l}`),
    "",
    "Collections on this site:",
  ];
  if (input.collections.length === 0) lines.push("- (none yet)");
  lines.push(...input.collections.slice(0, MAX_COLLECTIONS).map(collectionLine));
  const more = input.collections.length - MAX_COLLECTIONS;
  if (more > 0) lines.push(`- ...and ${more} more (call list_collections to see them all)`);

  lines.push(
    "",
    "How to work:",
    ...steps.map((l, i) => `${i + 1}. ${l}`),
    "",
    "Keep the key private:",
    "- Only you use this key. Never put it in a web page, a repository or a shared channel.",
    "- If it leaks, ask the site owner to revoke it.",
    "- An admin can bring back an earlier version of any entry you change.",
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
