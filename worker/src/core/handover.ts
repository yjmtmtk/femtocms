// Pure module: the CLI and the Worker import this. No Env / D1 / Ctx / cloudflare:* imports, no Node APIs.
import type { UserRole } from "./roles";

/** Readers and submitters cannot use MCP, so they get no handover message. */
export type HandoverRole = Exclude<UserRole, "reader" | "submitter">;

export interface HandoverInput {
  siteName: string;
  /** The CMS base URL. */
  url: string;
  key: string;
  /** The name of the person the key is for, printed as stored. */
  userName: string;
  role: HandoverRole;
  /** This package's version: it selects the docs the receiving AI reads. */
  version: string;
  /** The public website whose pages show the CMS content. The line is left out without it. */
  website?: string;
}

const ROLE_LINE: Record<HandoverRole, string> = {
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
 * The note to send to the person who will use the key. Client-neutral: the receiving AI picks MCP, the HTTP API or the CLI
 * from the docs, and finds collections, fields and its own role details through the API. Pure: the only key in it is the one passed in.
 */
export function handoverMessage(input: HandoverInput): string {
  const lines = [
    `You have a key for the femtocms CMS "${oneLine(input.siteName)}", as ${input.userName} (${input.role}).`,
    `CMS:     ${input.url}`,
  ];
  if (input.website !== undefined) lines.push(`Website: ${input.website}   (its pages show the CMS content)`);
  lines.push(
    `Key:     ${input.key}`,
    "How to use it (MCP, HTTP API or CLI; use what your environment supports):",
    `  https://unpkg.com/femtocms@${input.version}/docs/reference.md`,
    ROLE_LINE[input.role],
    "Keep this key private.",
  );
  return lines.join("\n");
}
