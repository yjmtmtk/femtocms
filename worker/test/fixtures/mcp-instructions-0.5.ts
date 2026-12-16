// The MCP instructions exactly as 0.5.0 built them (three functions, one per role), plus the unpublishAt sentence 0.8.0
// added after the scheduling one the hosting sentence (deploy --site, then femtocms php) added after the deploy note, 0.11.0's nested-list and sitemap notes after it, 0.12.0's former-slug note after those, and 0.12.2's review step for admins (it was the editor's only), and the file-fields phrase in the draft step. A characterization oracle: the single builder in src/mcp/server.ts must produce the same
// text for admin, editor and contributor.
import type { Ctx } from "../../src/core/context";
import { getMe } from "../../src/core/users";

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
// draft, then a preview link and human approval, then request_review (contributor) or publish_entry (editor, admin).

const STEP_COLLECTIONS = "list_collections to see what exists. get_collection(name) shows the fields, their types and descriptions.";
const STEP_DRAFT =
  "create_entry as a draft (the default). Put the content in `data`, using exactly the field names from get_collection. Markdown fields take Markdown; image and file fields take a media id (use upload_media first; image fields take images only).";
const STEP_LIST =
  'list_entries returns published entries by default; pass status "all" or "draft" to see drafts, or status "pending" to see the drafts that someone has asked to have reviewed.';
const REVISIONS =
  "If an entry was overwritten by mistake, list_revisions and restore_revision bring back an earlier version. Restoring never changes the status, but it brings back that version's publishedAt (a future one hides the entry again until then).";
const ADMIN_ONLY = [
  "- create or change collections, delete or prune media, or empty the trash (an admin does these)",
  "- manage users and keys (an admin does that with the femtocms CLI)",
];

function header(ctx: Ctx): string[] {
  const me = getMe(ctx);
  return [
    `You are connected as "${me.name}" (${me.role}) on "${ctx.siteName}".`,
    "femtocms is a headless CMS for this site. You manage content through these tools; there is no UI.",
  ];
}

function adminInstructions(ctx: Ctx): string {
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
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "Deletes (delete_entry, delete_collection, delete_media) move items to the trash and can be undone with restore_from_trash.",
    TRASH_NOTE,
    "prune_media finds media no entry uses: show the list to the human, then apply only after they agree.",
    "There are no tools for users and keys: they are managed outside MCP, with the CLI or the HTTP API.",
  ].join("\n");
}

function editorInstructions(ctx: Ctx): string {
  return [
    ...header(ctx),
    "",
    "As an editor you can:",
    "- read every collection and entry, including drafts and entries waiting for review",
    "- create entries, edit any entry (published ones too), and publish or unpublish entries",
    "- move entries to the trash and restore them",
    "- upload media and change its alt text, and create preview links (get_preview_url)",
    "You cannot:",
    ...ADMIN_ONLY,
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, ask an admin to create it.`,
    `2. ${STEP_DRAFT}`,
    "3. get_preview_url to give the human a link to review the draft, then publish_entry when it is approved. unpublish_entry returns it to draft.",
    "To schedule, pass a future publishedAt to publish_entry: the entry stays hidden from the public until then. list_entries with filter {\"publishedAt\":{\"gt\":\"<current time, ISO 8601>\"}} lists what is scheduled. " +
      "To take an entry down at a set time (a campaign, a closing notice), pass unpublishAt to publish_entry or update_entry: from then on the public no longer sees it, while it stays published for you.",
    '4. Check list_entries with status "pending" for drafts that are waiting for review. Look at each one (get_entry, get_preview_url), then publish_entry when it is good, or withdraw_review to take the request off a draft.',
    `5. ${STEP_LIST}`,
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "delete_entry moves drafts and published entries to the trash; restore_from_trash brings them back.",
  ].join("\n");
}

function contributorInstructions(ctx: Ctx): string {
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
    ...ADMIN_ONLY,
    "",
    "Workflow:",
    `1. ${STEP_COLLECTIONS} If the collection you need does not exist, ask an admin to create it.`,
    `2. ${STEP_DRAFT}`,
    "3. Show the human the preview link (get_preview_url) and ask what to change.",
    "4. When they are happy, call request_review so it shows up as pending, then ask an editor or admin to publish it. withdraw_review takes the request back.",
    `5. ${STEP_LIST}`,
    "You cannot publish: never call publish_entry or try to work around it. An editor or admin publishes the entry after the review.",
    "",
    ...COMMON_NOTES,
    "",
    REVISIONS,
    "delete_entry moves the drafts you created to the trash; restore_from_trash brings them back.",
  ].join("\n");
}

export function instructions05(ctx: Ctx): string {
  return ctx.role === "admin" ? adminInstructions(ctx) : ctx.role === "editor" ? editorInstructions(ctx) : contributorInstructions(ctx);
}
