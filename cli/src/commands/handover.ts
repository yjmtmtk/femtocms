import { cliArg } from "../../../worker/src/core/key-format";

export interface HandoverCollection { name: string; label: string | null; description: string | null }

/** Readers cannot use /mcp, so they get no handover message. */
export type HandoverRole = "contributor" | "editor" | "admin";

export interface HandoverInput {
  siteName: string;
  url: string;
  key: string;
  /** The name of the person the key is for: the admin variant suggests a command that names them. */
  userName: string;
  role: HandoverRole;
  collections: HandoverCollection[];
}

/** More collections than this are summarised, so the message stays within about 40 lines. */
const MAX_COLLECTIONS = 6;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function collectionLine(c: HandoverCollection): string {
  const label = c.label ? ` (${oneLine(c.label)})` : "";
  const description = c.description ? `: ${oneLine(c.description)}` : "";
  return `- ${c.name}${label}${description}`;
}

// The can / cannot lines and the steps follow the MCP instructions of each role (worker/src/mcp/server.ts) and the role table of the spec.
const CAN: Record<HandoverRole, string[]> = {
  contributor: [
    "read all collections and all entries (drafts too) and create preview links",
    "create draft entries, and edit or delete the drafts you created",
    "upload images, with their alt text",
  ],
  editor: [
    "read all collections and all entries (drafts too) and create preview links",
    "create entries, edit any entry (published ones too), and delete entries (they go to the trash)",
    "publish and unpublish entries",
    "upload images and change their alt text",
  ],
  admin: [
    "read all collections and all entries (drafts too) and create preview links",
    "create, edit, publish, unpublish and delete entries",
    "create and change collections, and upload or delete images",
    "empty the trash (it cannot be undone)",
  ],
};

const CANNOT: Record<HandoverRole, string[]> = {
  contributor: [
    "publish or unpublish entries",
    "edit published entries, or drafts that someone else created",
    "change the alt text of uploaded images (it is public), delete images, change collections or manage users and keys",
  ],
  editor: ["delete images, empty the trash, change collections or manage users and keys"],
  admin: ["manage users and keys through your assistant (use the femtocms command line)"],
};

const PREVIEW = "Show the human the preview link (get_preview_url) and ask what to change.";
const STEPS: Record<HandoverRole, string[]> = {
  contributor: [
    "Create drafts, or edit your own. Never publish.",
    PREVIEW,
    "When they are happy, call request_review, then ask an editor or admin to publish it.",
  ],
  editor: [
    "Create or edit drafts.",
    PREVIEW,
    "Once they approve, publish with publish_entry.",
    'To review others\' work, call list_entries with status "pending" to find drafts waiting for review.',
  ],
  admin: [
    "If the collection you need does not exist, create it with create_collection. Then create or edit drafts.",
    PREVIEW,
    "Once they approve, publish with publish_entry.",
    'To review others\' work, call list_entries with status "pending" to find drafts waiting for review.',
  ],
};

const LEAK = (role: HandoverRole, userName: string): string =>
  role === "admin"
    ? `If it leaks, rotate it with femtocms keys create ${cliArg(userName)} --replace (it revokes your old keys and gives a new one).`
    : "If it leaks, ask the site owner to revoke it.";

const REVISIONS: Record<HandoverRole, string> = {
  contributor: "An editor or admin can bring back an earlier version of any entry you change.",
  editor: "An earlier version of any entry you change can be brought back (list_revisions, restore_revision).",
  admin: "An earlier version of any entry you change can be brought back (list_revisions, restore_revision).",
};

/** The text to send to the person who will use the key. Pure: the only key in it is the one passed in. */
export function handoverMessage(input: HandoverInput): string {
  const { role } = input;
  const lines: string[] = [
    `You now have access to "${oneLine(input.siteName)}", a femtocms site, as ${role === "contributor" ? "a" : "an"} ${role}, through an API key. With it your AI assistant (for example Claude Code) can read and manage this site's content for you.`,
    "",
    "Connect Claude Code:",
    `  claude mcp add --transport http femtocms ${input.url}/mcp --header "Authorization: Bearer ${input.key}"`,
    'Other MCP clients: use the same URL and key (HTTP transport, "Authorization: Bearer" header).',
    "",
    "This key can:",
    ...CAN[role].map((l) => `- ${l}`),
    "This key cannot:",
    ...CANNOT[role].map((l) => `- ${l}`),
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
    ...STEPS[role].map((l, i) => `${i + 1}. ${l}`),
    "",
    "Keep the key private:",
    "- Only you use this key. Never put it in a web page, a repository or a shared channel.",
    `- ${LEAK(role, input.userName)}`,
    `- ${REVISIONS[role]}`,
  );
  return lines.join("\n");
}
