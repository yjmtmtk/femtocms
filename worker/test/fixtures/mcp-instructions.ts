// The MCP instructions as literal text, one function per role: 0.5.0's three texts (plus the sentences later releases
// added: 0.8.0's unpublishAt, the hosting note, 0.11.0's nested-list and sitemap notes, 0.12.0's former-slug note, 0.12.2's
// review step for admins, the file-fields phrase) and, since the manager role, a manager text and the people lines.
// A characterization oracle: the single builder in src/mcp/server.ts must produce the same text for every role that uses
// MCP. Keep it a copy, never an import of the builder.
import type { Ctx } from "../../src/core/context";
import type { PlanLimits } from "../../src/core/plan";
import { getMe } from "../../src/core/users";

/** 0.19.0's bulk-change line, with the site's maximums. */
const bulk = (l: PlanLimits) =>
  `For a change to many entries: read them all with list_entries (fields, limit up to ${l.list}, follow nextOffset until hasMore is false), compute the new values, then save them with save_entries in batches of ${l.batch} (this site's maximum).`;

// 0.5.0 told the admin to pass confirm = <site name>; the trash is the undo now, so this line replaced it.
const TRASH_NOTE = "empty_trash deletes everything in the trash for good and asks for no confirmation: call it only when the person asked to empty the trash.";

const COMMON_NOTES = [
  "The landing-page embed (embed.js) shows `publishedAt,title` by default, so name the headline field of a news-like collection `title` (otherwise the page must list its fields in data-fields).",
  "",
  "Preview links (get_preview_url) open a plain page. If the website's article page loads embed.js, the same draft shows in the site's own design: add preview=<token> to that page's URL.",
  "",
  "These tools cannot deploy: production is created and updated with `femtocms deploy` in a terminal.",
  "",
  "The same embed markup works on any host. If the landing page is hosted on Cloudflare too, `femtocms deploy --site <dir>` serves it from this Worker with the embeds rendered on the server (SEO, OGP); on a PHP host (Apache), `femtocms php --out <dir>` adds a small femtocms.php that has this site render each page; elsewhere embed.js renders them in the browser. So ask the owner where the page will be hosted, not which rendering to use.",
  "",
  "Article pages: inside an entry embed's <template>, a list embed's data-filter may use the entry's values, e.g. data-filter=\"publishedAt[lt]={publishedAt}\" with data-sort=\"-publishedAt\" data-limit=\"1\" for the previous article, or category={category}&slug[ne]={slug} for related ones. A missing value leaves that list empty.",
  "",
  "GET /feed/sitemap.xml lists every public entry of a collection with an href; add `Sitemap: <this site>/feed/sitemap.xml` to the website's robots.txt.",
  "",
  "Changing a published entry's slug is safe: a read by the old slug still finds the entry, and pages this site renders redirect the old URL to the new one (301). Another entry may take the old slug; then it wins.",
  "",
  "Errors: a failed call has isError = true and a JSON body { error: { code, message, issues?, hint? } }. Read `issues` (path + message + expected) and `hint`, fix the input and retry. A `limit_exceeded` error is a Cloudflare limit: do not retry it as is, read its `hint`.",
];

// The instructions are one fixed text per role (spec §4.8). Each starts by naming the caller, then keeps 0.3.0's workflow:
// draft, then a preview link and human approval, then request_review (contributor) or publish_entry (editor, manager, admin).

const STEP_COLLECTIONS = "list_collections to see what exists. get_collection(name) shows the fields, their types and descriptions.";
const STEP_DRAFT =
  "create_entry as a draft (the default). Put the content in `data`, using exactly the field names from get_collection. Markdown fields take Markdown (write links as `[text](url)` or `<url>`; a single newline is a line break); image and file fields take a media id (use upload_media first; image fields take images only).";
const STEP_LIST =
  'list_entries returns published entries by default; pass status "all" or "draft" to see drafts, or status "pending" to see the drafts that someone has asked to have reviewed.';
const REVISIONS =
  "If an entry was overwritten by mistake, list_revisions and restore_revision bring back an earlier version. Restoring never changes the status, but it brings back that version's publishedAt (a future one hides the entry again until then).";
const CANNOT_ADMIN = "- create or change collections, or delete or prune media (an admin does these)";
const CANNOT_STAFF = [
  CANNOT_ADMIN,
  "- empty the trash, or add, change or remove people (a manager or admin does these)",
];
const PEOPLE_NOTE =
  "invite_user returns message, a short note with the person's new key: send it only to that person (for example by email with your own tools) and never put it anywhere public. " +
  "Re-inviting someone gives them a new key and never changes their role (update_user does); replace: true also revokes their other keys (on yourself, the key this session is connected with too, so this connection ends). " +
  "remove_user revokes all of their keys; invite_user with the same name brings them back.";

function header(ctx: Ctx): string[] {
  const me = getMe(ctx);
  return [
    `You are connected as "${me.name}" (${me.role}) on "${ctx.siteName}".`,
    "femtocms is a headless CMS for this site. You manage content through these tools; there is no UI.",
  ];
}

function adminInstructions(ctx: Ctx, l: PlanLimits): string {
  return [
    ...header(ctx),
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, create_collection.`,
    `2. ${STEP_DRAFT}`,
    "3. get_preview_url to give the human a link to review the draft, then publish_entry when it is approved. unpublish_entry returns it to draft.",
    "To schedule, pass a future publishedAt to publish_entry: the entry stays hidden from the public until then. list_entries with filter {\"publishedAt\":{\"gt\":\"<current time, ISO 8601>\"}} lists what is scheduled. " +
      "To take an entry down at a set time (a campaign, a closing notice), pass unpublishAt to publish_entry or update_entry: from then on the public no longer sees it, while it stays published for you.",
    '4. Check list_entries with status "pending" for drafts that are waiting for review. Look at each one (get_entry, get_preview_url), then publish_entry when it is good, or withdraw_review to take the request off a draft.',
    `5. ${STEP_LIST}`,
    bulk(l),
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "Deletes (delete_entry, delete_collection, delete_media) move items to the trash and can be undone with restore_from_trash.",
    TRASH_NOTE,
    "prune_media finds media no entry uses: show the list to the human, then apply only after they agree.",
    PEOPLE_NOTE,
    "Over MCP, invite_user, update_user and remove_user reach only managers, editors and contributors and give only those roles, for an admin too: admins (the owner included) and readers are managed with the CLI (femtocms users, femtocms keys) or the HTTP API.",
    "Listing and revoking single keys, and the rebuild webhook, are in the CLI and the HTTP API.",
  ].join("\n");
}

function editorInstructions(ctx: Ctx, l: PlanLimits): string {
  return [
    ...header(ctx),
    "",
    "As an editor you can:",
    "- read every collection and entry, including drafts and entries waiting for review",
    "- create entries, edit any entry (published ones too), and publish or unpublish entries",
    "- move entries to the trash and restore them",
    "- upload media and change its alt text, and create preview links (get_preview_url)",
    "You cannot:",
    ...CANNOT_STAFF,
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, ask an admin to create it.`,
    `2. ${STEP_DRAFT}`,
    "3. get_preview_url to give the human a link to review the draft, then publish_entry when it is approved. unpublish_entry returns it to draft.",
    "To schedule, pass a future publishedAt to publish_entry: the entry stays hidden from the public until then. list_entries with filter {\"publishedAt\":{\"gt\":\"<current time, ISO 8601>\"}} lists what is scheduled. " +
      "To take an entry down at a set time (a campaign, a closing notice), pass unpublishAt to publish_entry or update_entry: from then on the public no longer sees it, while it stays published for you.",
    '4. Check list_entries with status "pending" for drafts that are waiting for review. Look at each one (get_entry, get_preview_url), then publish_entry when it is good, or withdraw_review to take the request off a draft.',
    `5. ${STEP_LIST}`,
    bulk(l),
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "delete_entry moves drafts and published entries to the trash; restore_from_trash brings them back.",
  ].join("\n");
}

function managerInstructions(ctx: Ctx, l: PlanLimits): string {
  return [
    ...header(ctx),
    "",
    "As a manager you can:",
    "- read every collection and entry, including drafts and entries waiting for review",
    "- create entries, edit any entry (published ones too), and publish or unpublish entries",
    "- move entries to the trash and restore them",
    "- upload media and change its alt text, and create preview links (get_preview_url)",
    "- add, change and remove people who are managers, editors or contributors (invite_user, update_user, remove_user); list_users shows everyone who has access",
    "- empty the trash (empty_trash)",
    "You cannot:",
    CANNOT_ADMIN,
    "- change, remove or invite an admin or a reader, or make anyone an admin or a reader (only an admin can)",
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, ask an admin to create it.`,
    `2. ${STEP_DRAFT}`,
    "3. get_preview_url to give the human a link to review the draft, then publish_entry when it is approved. unpublish_entry returns it to draft.",
    "To schedule, pass a future publishedAt to publish_entry: the entry stays hidden from the public until then. list_entries with filter {\"publishedAt\":{\"gt\":\"<current time, ISO 8601>\"}} lists what is scheduled. " +
      "To take an entry down at a set time (a campaign, a closing notice), pass unpublishAt to publish_entry or update_entry: from then on the public no longer sees it, while it stays published for you.",
    '4. Check list_entries with status "pending" for drafts that are waiting for review. Look at each one (get_entry, get_preview_url), then publish_entry when it is good, or withdraw_review to take the request off a draft.',
    `5. ${STEP_LIST}`,
    bulk(l),
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "delete_entry moves drafts and published entries to the trash; restore_from_trash brings them back.",
    TRASH_NOTE,
    PEOPLE_NOTE,
  ].join("\n");
}

function contributorInstructions(ctx: Ctx, l: PlanLimits): string {
  return [
    ...header(ctx),
    "",
    "As a contributor you can:",
    "- read every collection and entry, including drafts and entries waiting for review",
    "- create draft entries, and edit, delete and restore the drafts you created",
    "- upload media (set its alt text when you upload), and create preview links (get_preview_url)",
    "You cannot:",
    "- publish or unpublish entries, or change the alt text of uploaded media (it is public)",
    "- edit, delete or restore published entries, or drafts that someone else created",
    ...CANNOT_STAFF,
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, ask an admin to create it.`,
    `2. ${STEP_DRAFT}`,
    "3. Show the human the preview link (get_preview_url) and ask what to change.",
    "4. When they are happy, call request_review so it shows up as pending, then ask an editor, manager or admin to publish it. withdraw_review takes the request back.",
    `5. ${STEP_LIST}`,
    bulk(l),
    "You cannot publish: never call publish_entry or try to work around it. An editor, manager or admin publishes the entry after the review.",
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "delete_entry moves the drafts you created to the trash; restore_from_trash brings them back.",
  ].join("\n");
}

export function expectedInstructions(ctx: Ctx, l: PlanLimits = { list: 100, batch: 100 }): string {
  switch (ctx.role) {
    case "admin": return adminInstructions(ctx, l);
    case "manager": return managerInstructions(ctx, l);
    case "editor": return editorInstructions(ctx, l);
    default: return contributorInstructions(ctx, l);
  }
}
