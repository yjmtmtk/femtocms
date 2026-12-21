// Pure module: the CLI and the Worker import this. No Env / D1 / Ctx / cloudflare:* imports, no Node APIs.
import { describeRoles, topRole, type RoleTable, type UserRole } from "./roles";

/** A submitter gets a key, not an invitation: the line is that of the strongest role of the rest. */
type HandoverRole = Exclude<UserRole, "submitter">;

export interface HandoverInput {
  siteName: string;
  /** The CMS base URL. */
  url: string;
  /** The one-time invitation ticket (`fcmsi_…`): not a key, exchanged once for the person's own key. */
  invitation: string;
  /** When the ticket ends (ISO, UTC). */
  until: string;
  /** The name of the person the invitation is for, printed as stored. */
  userName: string;
  /** The person's role table; its strongest role is not submitter (the caller refuses that first). */
  roles: RoleTable;
  /** This package's version: it selects the docs the receiving AI reads. */
  version: string;
  /** The public website whose pages show the CMS content. The line is left out without it. */
  website?: string;
}

/** The one text of the guidance on where keys are kept (the invitation note, the MCP instructions and the reference quote it). */
export const KEY_STORAGE_LINE =
  "Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.";

const ROLE_LINE: Record<HandoverRole, string> = {
  reader: "Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.",
  contributor: "Contributors write drafts and request a review; an editor, manager or admin publishes.",
  editor: "Editors write, publish and unpublish entries.",
  manager: "Managers write, publish and unpublish entries, add and remove managers, editors and contributors, and empty the trash.",
  admin: "Admins also change collections and manage every user and key (the owner's keys: the owner only).",
};

/** An absolute http: or https: URL with a host. */
export function isWebsiteUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The note to send to the person who is invited. Client-neutral: the receiving AI picks MCP, the HTTP API or the CLI to
 * exchange the invitation and, from the docs, to use the key; it finds collections, fields and its own role details through the
 * API. Pure: the only secret in it is the ticket passed in, which is not a key.
 */
export function handoverMessage(input: HandoverInput): string {
  const lines = [
    `You are invited to the femtocms CMS "${oneLine(input.siteName)}", as ${input.userName} (${describeRoles(input.roles)}).`,
    `CMS:        ${input.url}`,
  ];
  if (input.website !== undefined) lines.push(`Website:    ${input.website}   (its pages show the CMS content)`);
  const role = topRole(input.roles) as HandoverRole;
  lines.push(
    `Invitation: ${input.invitation}`,
    `It is not a key: exchange it once for your own key, by ${input.until.slice(0, 16).replace("T", " ")} UTC, with what your environment supports:`,
  );
  // A read key cannot use MCP: a reader's note has no connector line.
  if (role !== "reader") lines.push(`  - an MCP connector (claude.ai, ChatGPT, Claude Code): add ${input.url}/mcp and paste the invitation on its sign-in page`);
  lines.push(
    `  - a terminal: npx femtocms login --url ${input.url} --key ${input.invitation}`,
    `  - an app or a script: POST ${input.url}/api/keys/redeem with {"invitation": "${input.invitation}"}`,
    KEY_STORAGE_LINE,
    "How to use femtocms (MCP, HTTP API or CLI):",
    `  https://unpkg.com/femtocms@${input.version}/docs/reference.md`,
    ROLE_LINE[role],
    "Keep this invitation private.",
  );
  return lines.join("\n");
}
