import type { Command } from "commander";
import { resolveProfile } from "../config";
import { findLocalDir, localUrl, readLocalState, type LocalState } from "../deploy/local";
import { VERSION } from "../../../worker/src/version";
import { guarded } from "./shared";

// `femtocms guide <topic>`: prints short, copy-pasteable instructions for AI agents. It only prints; it never writes files.

export const GUIDE_TOPICS: string[] = ["news", "form"];

const DEFAULT_URL = "http://127.0.0.1:8787";

/** The news collection the guide creates: saved as news.json, then `collections create --file news.json`. */
export const NEWS_DEFINITION = {
  name: "news",
  label: "News",
  description: "Announcements on the landing page: a short title, an optional photo and a markdown body.",
  fields: [
    { name: "title", type: "text", required: true, maxLength: 80 },
    { name: "photo", type: "image" },
    { name: "body", type: "markdown" },
  ],
};

/** The collection the form guide creates: private, so a submission that someone publishes by mistake is still not shown. */
export const FORM_DEFINITION = {
  name: "inquiries",
  label: "Inquiries",
  description: "Messages from the contact form on the website: sent as drafts by a submitter key, read and answered by staff.",
  public: false,
  fields: [
    { name: "name", type: "text", maxLength: 100 },
    { name: "email", type: "text", required: true, maxLength: 200 },
    { name: "message", type: "textarea", required: true, maxLength: 2000 },
  ],
};

/** The collection of the attachment guide: private, and the CV is a private file the form uploads (maxSize is required for a form upload). */
export const APPLICATION_DEFINITION = {
  name: "applications",
  label: "Applications",
  description: "Job applications from the website's form: sent as drafts by a submitter key with the CV attached, read by staff.",
  public: false,
  fields: [
    { name: "name", type: "text", required: true, maxLength: 100 },
    { name: "email", type: "text", required: true, maxLength: 200 },
    { name: "cv", type: "file", required: true, accept: ["application/pdf"], maxSize: 10000000 },
    { name: "message", type: "textarea", maxLength: 2000 },
  ],
};

/** The events of the reservation guide: public, so the site can list them. */
export const EVENTS_DEFINITION = {
  name: "events",
  label: "Events",
  description: "Events people can book seats for.",
  fields: [
    { name: "title", type: "text", required: true },
    { name: "date", type: "datetime" },
  ],
};

/** The reservation ledger: one line per booking, the sum of `seats` per event never below 0. Private: lines carry names. */
export const RESERVATIONS_DEFINITION = {
  name: "reservations",
  label: "Reservations",
  description: "Seat bookings: staff open seats with a positive line per event, the site's server books them with negative lines.",
  public: false,
  fields: [
    { name: "event", type: "reference", collection: "events" },
    { name: "seats", type: "number", integer: true, balance: { by: "event", min: 0 }, description: "Positive opens seats, negative books them." },
    { name: "name", type: "text", maxLength: 100 },
    { name: "email", type: "text", maxLength: 200 },
  ],
};

/** The two HTML snippets the news guide prints: the list for the landing page, and the article page `news.html`. */
export function guideHtml(siteUrl: string): { list: string; article: string } {
  const script = `<script src="${siteUrl}/embed.js" defer></script>`;
  return {
    list: `<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>\n${script}`,
    article: [
      `<div data-femtocms-entry="news" data-document-title>`,
      `  <template>`,
      `    <article class="fcms-entry"><h1 class="fcms-title" data-field="title"></h1><time class="fcms-date" data-field="publishedAt"></time><img class="fcms-image" data-field="photo"><div class="fcms-body" data-field="body"></div></article>`,
      `    <div data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}"><template><a data-href="news.html?slug={slug}">← <span data-field="title"></span></a></template></div>`,
      `    <div data-femtocms="news" data-limit="1" data-sort="publishedAt" data-filter="publishedAt[gt]={publishedAt}"><template><a data-href="news.html?slug={slug}"><span data-field="title"></span> →</a></template></div>`,
      `  </template>`,
      `</div>`,
      script,
    ].join("\n"),
  };
}

/** Where the guide points: the site URL for the HTML, and where this folder's commands go when that is not it. */
export interface GuideSite {
  url: string;
  /** `url` is this folder's local site (set up by femtocms dev); otherwise it is the default and the agent replaces it. */
  isLocal: boolean;
  /** Set when there is a local site here but commands go elsewhere by default (name and URL when known); the guide's
   *  commands then carry --local. */
  otherDefault?: { name?: string; url?: string };
}

/** The reference of this version, which the guides point to for the details. */
const REFERENCE = `https://unpkg.com/femtocms@${VERSION}/docs/reference.md`;

/** The command to type: with --local when another site is the default. */
const cmsOf = (site: Pick<GuideSite, "otherDefault">) => (site.otherDefault ? "femtocms --local" : "femtocms");

function otherDefaultLine({ name, url }: { name?: string; url?: string }): string {
  if (name === "env") return `FEMTOCMS_URL and FEMTOCMS_KEY are set, so commands go to ${url} even with --local; unset both to use the local site.`;
  if (name && url) return `Commands in this folder go to ${name} (${url}) by default; --local keeps them on the local site.`;
  return "Commands in this folder do not go to the local site by default; --local keeps them on the local site.";
}

/** Step 1 of a guide: start the local site, and say which URL and which connection the commands below use. */
function startLocalSite({ url: siteUrl, isLocal, otherDefault }: GuideSite): string[] {
  const lines = [
    "## 1. Start the local site",
    `Run \`femtocms dev\` in the background (\`npx femtocms dev\` when femtocms is not installed, and the same for every command below). It keeps running and prints the API URL and the owner key. Wait until it prints \`Ready on ${isLocal ? siteUrl : "http://127.0.0.1:<port>"}\` before step 2. Stop it by the PID it prints (\`kill <pid>\`) or with Ctrl-C in its terminal, not by name: \`pkill -f\` can stop another project's dev.`,
  ];
  if (!isLocal) {
    lines.push(`The URL below (${siteUrl}) is the default: replace it with the API URL \`femtocms dev\` prints.`);
  }
  if (otherDefault) lines.push(otherDefaultLine(otherDefault));
  return lines;
}

function newsGuide({ url: siteUrl, isLocal, otherDefault }: GuideSite): string {
  const { list, article } = guideHtml(siteUrl);
  const cms = cmsOf({ otherDefault });
  const lines = ["# Add news to a landing page", "", ...startLocalSite({ url: siteUrl, isLocal, otherDefault })];
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as news.json, then create it:",
    `    ${JSON.stringify(NEWS_DEFINITION)}`,
    `    ${cms} collections create --file news.json -m "create the news collection"`,
    `To change it later, edit news.json and run \`${cms} collections update news --file news.json -m "<why>"\` (its field list replaces the old one; renaming or removing a field: "Fields" in ${REFERENCE}). Read any \`Warning: ...\` it prints.`,
    "",
    "## 3. Add entries",
    `    ${cms} entries create news --set title="Opening day" --set body="We open on Friday." --slug opening-day --publish -m "first news item"`,
    "Every write takes -m \"<why>\", one line like a git commit message: `femtocms activity` shows who did what and why, and `entries revisions <collection> <id>` why each earlier version was replaced. Other flags: --data <json>, --file <path> with --body-field <name>, --published-at <iso>; without --publish the entry is a draft. In the Markdown body, write links as `[text](url)` or `<url>`; a single newline is a line break. To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.",
    "Publishing on the local site is fine (nobody else sees it); on the live site, publish only after the person approves the preview (`femtocms preview news <id>`). If the page already lists news in its HTML, add each item as an entry with its original date (--published-at 2026-04-01T09:00:00+09:00), then replace the static markup with the list below.",
    "",
    "## 4. HTML",
    `On both pages, add the site's own time zone to the existing <html> tag, e.g. <html lang="ja" data-time-zone="Asia/Tokyo">: pages rendered on a server show dates in UTC otherwise. Date and number formats: "Date formats" and "Number formats" in the reference.`,
    "The list, on the landing page:",
    ...list.split("\n").map((l) => `    ${l}`),
    "The article page, saved as news.html next to it. Its template decides the markup; the two lists inside it take the article's values ({publishedAt}) and link the previous and next articles:",
    ...article.split("\n").map((l) => `    ${l}`),
    'With thousands of entries, a list that filters on a field (related articles: data-filter="category={category}", on a field such as category if you add one) stays fast when news.json gives that field "index": true, or {"sort": "<the list\'s data-sort>"} when the list sorts ("Fields" in the reference).',
    "",
    "## 5. Style it",
    "The site's CSS wins (the built-in styles are low-priority :where() rules). List: .fcms-list .fcms-item .fcms-link .fcms-date .fcms-title. Article: article.fcms-entry > h1.fcms-title, time.fcms-date, div.fcms-body. Photo: .fcms-image. " +
      'A PDF or other download goes in a `file` field (`image` takes images only). The built-in markup shows it as a.fcms-file; in a template, <a data-field="brochure"></a> gets the link (and the file name when it is empty) and <span data-field="brochure.size"></span> the size.',
    "",
    "## 6. Check, then publish",
    "    femtocms check index.html   # follows the link to news.html and prints every problem it finds",
    `When the person wants the site live, run \`femtocms deploy\`; only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. Then replace ${siteUrl} in the pages with the production URL.\n` +
      "Ask where the landing page will be hosted: on Cloudflare, `femtocms deploy --site <dir>` serves the folder from the same Worker with the embeds rendered on the server (SEO and OGP; `femtocms dev --site <dir>` previews it); on a PHP host, `femtocms php --out <dir>` (see the reference). Keep the embed.js tag: on any other host it renders the same markup in the browser.",
    `For article URLs like /news/<slug>, add "href": "https://<site>/news/{slug}" to news.json and use data-href="/news/{slug}" in the list.`,
  );
  return lines.join("\n") + "\n";
}

/** The base URL a site's server reads from its environment, with the value to set: snippets never hard-code the local URL. */
function urlSetting(site: GuideSite): string {
  return `FEMTOCMS_URL=${site.url} (this site's URL: the local one now, the deployed one after \`femtocms deploy\`)`;
}

/** What `femtocms guide` with no topic prints: each topic with what it is for, and where the other tasks are. */
export function guideIndex(): string {
  return [
    "Guide topics:",
    "  femtocms guide news                  news or a blog on a page",
    "  femtocms guide form                  a contact or application form; the messages stay private",
    "  femtocms guide form --attachments    a form with a file (a CV); the files stay private",
    "  femtocms guide form --reservations   bookings with limited seats (a ledger)",
    'Every write takes -m "<why>"; femtocms activity shows who did what and why.',
    "To see what changed since your last look, run femtocms activity --after <the Next: value you kept> (none kept: femtocms activity --limit 1 --json gives the newest id, or start at --after 0).",
    `Stock, points or any count that must not go below 0: "Ledgers" in ${REFERENCE}`,
    `A shared board for AI agents, one key each with a write limit: "Users and roles" in ${REFERENCE}`,
    "",
  ].join("\n");
}

/** One line for every form guide: a default HTTP client signature may be refused by Cloudflare before femtocms answers. */
const USER_AGENT_NOTE =
  "The server's HTTP client must send a User-Agent header: Cloudflare may answer a default client signature (Python's urllib included) with a plain-text `403 error code: 1010` before femtocms sees the request.";

/** The form guide: the page posts to the site's own server, which holds a submitter key and creates drafts in a private
 *  collection. A key in a page is the exception, for a page with no server. */
function formGuide(site: GuideSite): string {
  const cms = cmsOf(site);
  const lines = ["# Receive submissions from a form on a page", "", ...startLocalSite(site)];
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as inquiries.json, then create it (`\"public\": false` keeps submissions off the public site):",
    `    ${JSON.stringify(FORM_DEFINITION)}`,
    `    ${cms} collections create --file inquiries.json -m "create the inquiries collection"`,
    "`required` stops empty messages: a submitter's draft must carry the required fields (staff drafts need not, so test it with the form's key).",
    "Do not mark a field `unique` when its values are personal (an email): anyone holding the form key could then test whether a value was already sent.",
    "",
    "## 3. Add a submitter and its key",
    `    ${cms} users add contact-form --roles inquiries=submitter -m "key for the contact form"`,
    `    ${cms} keys create contact-form --label "contact form" --limit 5/minute --limit 100/day -m "key for the contact form"`,
    `The key is printed once. Keep it on the site's server as FEMTOCMS_FORM_KEY (a Worker secret, or an environment variable for PHP or Node), next to ${urlSetting(site)}. A submitter creates drafts in its collections and reads nothing a visitor cannot. The limits count writes per UTC minute and day: a spammer can use them up and stop the form until the window ends, but never use the site's quota. Keeping the form open against bots (Cloudflare Turnstile, WAF rate limiting rules) is up to the site, outside femtocms. The first \`femtocms deploy\` copies local users and keys to the live site; on a site that is already live, make the key there.`,
    "",
    "## 4. The form and the server",
    "The page posts to the site's own server (its Worker, PHP, a Node route). The server posts to femtocms with the key and answers the visitor.",
    "    <form method=\"post\" action=\"/contact\"><input name=\"name\"><input name=\"email\" type=\"email\"><textarea name=\"message\"></textarea><button>Send</button></form>",
    "Then on the site's server, for POST /contact (a Worker here; env is process.env in Node, and PHP does the same with curl):",
    "    async function contact(request, env) {",
    "      const form = await request.formData();",
    "      const data = { name: form.get(\"name\"), email: form.get(\"email\"), message: form.get(\"message\") }; // only the form's fields",
    "      const res = await fetch(`${env.FEMTOCMS_URL}/api/inquiries`, { method: \"POST\", headers: { \"Authorization\": `Bearer ${env.FEMTOCMS_FORM_KEY}`, \"Content-Type\": \"application/json\" }, body: JSON.stringify({ data }) });",
    "      if (res.status === 201) return new Response(\"Thank you. We will reply soon.\");",
    "      if (res.status === 429) { const wait = res.headers.get(\"Retry-After\"); return new Response(wait ? `Too many messages. Try again in ${wait} seconds.` : \"Too many messages. Please try again later.\", { status: 429 }); }",
    "      return new Response(\"Please check the form and send it again.\", { status: 400 });",
    "    }",
    "The answer is 201 { id } (the draft is saved), 422 validation_failed (error.issues names the field), or 429 rate_limited (the Retry-After header says when to try again). Anything else a submitter tries is 403. The server copies only the form's own fields: a submitter may set any field of the collection, so a field meant for staff (a \`handled\` flag) must not come from the visitor's post. To mark an inquiry handled, publish it (\`entries publish inquiries <id> -m \"<why>\"\`): in a private collection that shows it nowhere, and a submitter cannot publish. A page with no server may hold the submitter key itself and post to the same URL: the key can only add drafts (the page reads error.hint, not Retry-After). Never put any other key in a page. " + USER_AGENT_NOTE,
    "For a form with a file (a CV), run `femtocms guide form --attachments`; for bookings with limited seats, `femtocms guide form --reservations`.",
    "",
    "## 5. Read the submissions",
    `    ${cms} entries list inquiries --status draft`,
    `Each inquiry is a draft (a plain \`entries list\` shows only published entries). Publish the ones you have answered, or trash what is done (\`entries delete inquiries <id> -m "<why>"\`). If the key is abused, \`keys revoke <id> -m "<why>"\` it and make a new one. More (roles, expiry, limits): "Users and roles" in ${REFERENCE}`,
  );
  return lines.join("\n") + "\n";
}

/** The reservation variant of the form guide: a ledger of seats per event. The site's server books with negative lines
 *  and answers 409 as "full"; staff open seats, confirm (publish) and cancel (trash). */
function reservationsGuide(site: GuideSite): string {
  const cms = cmsOf(site);
  const lines = ["# Take reservations for events with limited seats", "", ...startLocalSite(site)];
  lines.push(
    "",
    "## 2. Create the collections",
    "Save the first line as events.json and the second as reservations.json, then create them in this order:",
    `    ${JSON.stringify(EVENTS_DEFINITION)}`,
    `    ${JSON.stringify(RESERVATIONS_DEFINITION)}`,
    `    ${cms} collections create --file events.json -m "create events" && ${cms} collections create --file reservations.json -m "create reservations"`,
    `\`seats\` is a ledger: each reservation is a line, a positive line opens seats and a negative line books them. The sum of an event's lines may never go below 0: a write that would take it below 0 is refused with 409 conflict, even when many arrive at once. Drafts count too: a draft is a provisional booking, publishing confirms it, trashing cancels it and gives the seats back ("Ledgers" in ${REFERENCE}).`,
    "",
    "## 3. Two users, both keys on the server",
    `    ${cms} users add booking-form --roles reservations=submitter -m "key for the booking form"`,
    `    ${cms} keys create booking-form --label "booking form" --limit 60/minute --limit 2000/day -m "key for the booking form"`,
    `    ${cms} users add booking-seats --roles reservations=reader -m "reads the seats left"`,
    `    ${cms} keys create booking-seats --label "seats left" -m "reads the seats left"`,
    `Keep both keys on the site's server as FEMTOCMS_BOOKING_KEY and FEMTOCMS_SEATS_KEY, next to ${urlSetting(site)}, never in a page: a key in a page can send any amount (+100 seats, or -50 to take them all), and the reader sees confirmed bookings with names.`,
    "",
    "## 4. The server",
    "The page posts its form (event, people, name, email) to the site's own server (its Worker, PHP, a Node route). The server checks the party size, books it as a negative line and answers the visitor. It never changes the party size to fit: on 409 the answer is \"full\". seatsLeft reads what is left, for the page to show. Keeping the form open against bots (Cloudflare Turnstile, WAF rate limiting rules) is the site's job; staff trash bogus drafts. " + USER_AGENT_NOTE,
    "    async function book(request, env) {",
    "      const form = await request.formData(), n = Number(form.get(\"people\"));",
    "      if (!(Number.isInteger(n) && n >= 1 && n <= 4)) return new Response(\"Choose 1 to 4 people.\", { status: 400 });",
    "      const data = { event: form.get(\"event\"), seats: -n, name: form.get(\"name\"), email: form.get(\"email\") };",
    "      const res = await fetch(`${env.FEMTOCMS_URL}/api/reservations`, { method: \"POST\", headers: { \"Authorization\": `Bearer ${env.FEMTOCMS_BOOKING_KEY}`, \"Content-Type\": \"application/json\" }, body: JSON.stringify({ data }) });",
    "      if (res.status === 409) return new Response(\"Sorry, this event is full.\", { status: 409 });",
    "      if (res.status === 422) return new Response(\"Please check the form.\", { status: 400 });",
    "      return res.status === 201 ? new Response(\"Booked. We will confirm by email.\") : new Response(\"Please try again later.\", { status: 503 });",
    "    }",
    "    const seatsLeft = async (eventId, env) => (await (await fetch(`${env.FEMTOCMS_URL}/api/reservations?balance=1&filter[event]=${encodeURIComponent(eventId)}`, { headers: { \"Authorization\": `Bearer ${env.FEMTOCMS_SEATS_KEY}` } })).json()).items?.[0]?.seats;",
    "",
    "## 5. Staff: open seats, confirm, cancel",
    `    ${cms} entries create events --set title="Spring concert" --set date=2027-04-01T18:00:00+09:00 --publish -m "first event"`,
    `    ${cms} entries create reservations --data '{"event":"<event id>","seats":30}' --publish -m "open 30 seats"   # add more with another line`,
    `    ${cms} entries list reservations --status draft   # the provisional bookings`,
    `    ${cms} entries publish reservations <id> -m "confirmed"   # confirm one`,
    `    ${cms} entries delete reservations <id> -m "cancelled"    # cancel one: its seats come back`,
    `    ${cms} entries balance reservations <event id>`,
  );
  return lines.join("\n") + "\n";
}

/** The attachment variant of the form guide: the server uploads the file with the submitter key (`for=applications.cv`, so
 *  private to applications), then creates the draft with its id. Files no entry uses are swept after an hour; staff open them with a link. */
function attachmentsGuide(site: GuideSite): string {
  const cms = cmsOf(site);
  const lines = ["# Receive applications with a file (a CV) from a form on a page", "", ...startLocalSite(site)];
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as applications.json, then create it (`\"public\": false` keeps submissions off the public site):",
    `    ${JSON.stringify(APPLICATION_DEFINITION)}`,
    `    ${cms} collections create --file applications.json -m "create the applications collection"`,
    "`maxSize` (bytes) is required: without it a form cannot upload into the field, so a visitor cannot fill the storage. `accept` keeps other types out (a mismatch is 400). Both are checked again when the entry is created.",
    "",
    "## 3. Add a submitter and its key",
    `    ${cms} users add apply-form --roles applications=submitter -m "key for the application form"`,
    `    ${cms} keys create apply-form --label "application form" --limit 5/minute --limit 100/day -m "key for the application form"`,
    `Keep the key on the site's server as FEMTOCMS_APPLY_KEY, next to ${urlSetting(site)}, never in a page. Each upload and each entry counts as one write against the limits. The file is private from the start: no visitor and no submitter can open it, not even the one who sent it.`,
    "",
    "## 4. The server",
    "The form (enctype=\"multipart/form-data\") posts to the site's own server. It uploads the file as the raw body, then creates the draft with the file's id (a submitter may put its own upload, or any file of its collection, into its draft):",
    "    async function apply(request, env) {",
    "      const form = await request.formData(), cv = form.get(\"cv\");",
    "      if (!(cv instanceof File) || !cv.size) return new Response(\"Please attach your CV.\", { status: 400 });",
    "      const auth = { \"Authorization\": `Bearer ${env.FEMTOCMS_APPLY_KEY}` };",
    "      const up = await fetch(`${env.FEMTOCMS_URL}/api/media?for=applications.cv&filename=${encodeURIComponent(cv.name)}`, { method: \"POST\", headers: auth, body: cv });",
    "      if (up.status === 413 || up.status === 400) return new Response(\"Please check the file.\", { status: 400 });",
    "      if (up.status !== 201) return new Response(\"Please try again later.\", { status: 503 });",
    "      const { id } = await up.json();",
    "      const data = { name: form.get(\"name\"), email: form.get(\"email\"), message: form.get(\"message\"), cv: id };",
    "      const res = await fetch(`${env.FEMTOCMS_URL}/api/applications`, { method: \"POST\", headers: { ...auth, \"Content-Type\": \"application/json\" }, body: JSON.stringify({ data }) });",
    "      return res.status === 201 ? new Response(\"Thank you. We will reply soon.\") : new Response(\"Please check the form and send it again.\", { status: 400 });",
    "    }",
    "The upload answers 201 { id } and nothing else (the body must carry Content-Length: a File or Blob does). A file over maxSize is 413, a wrong type or name 400, a key over its limit 429. Create the entry right after the upload: a form upload that no entry uses is deleted for good after an hour. Copy only the form's own fields. " + USER_AGENT_NOTE,
    "",
    "## 5. Staff open the file",
    `    ${cms} entries list applications --status draft`,
    `    ${cms} media url <cv id>   # a link that ends in 1 hour (--expires 7d at most)`,
    `The link opens the file for anyone who holds it until it ends. The site's server can instead fetch the file's media URL with \`Authorization: Bearer <key>\` (a key that may open the file: an editor of applications or whoever uploaded it, or a reader once a published entry holds it); every other request gets 404. Make a file public only with \`media update <id> --public\`. More: "Media and files" and "Users and roles" in ${REFERENCE}`,
  );
  return lines.join("\n") + "\n";
}

/** The text of guide `topic` for `site`; `reservations` and `attachments` pick a variant of the form guide. Throws on an
 *  unknown topic, on a variant with any topic but form, and on both variants at once. */
export function guideText(topic: string, site: GuideSite, opts: { reservations?: boolean; attachments?: boolean } = {}): string {
  if (opts.reservations && opts.attachments) throw new Error("Choose one of --reservations and --attachments");
  if (opts.reservations && topic !== "form") throw new Error("--reservations works with guide form only");
  if (opts.attachments && topic !== "form") throw new Error("--attachments works with guide form only");
  if (topic === "news") return newsGuide(site);
  if (topic === "form") return opts.reservations ? reservationsGuide(site) : opts.attachments ? attachmentsGuide(site) : formGuide(site);
  throw new Error(`Unknown guide topic "${topic}". Topics: ${GUIDE_TOPICS.join(", ")}`);
}

/** The local site of folder `cwd`, if femtocms dev has set one up there, and whether the folder's commands reach it
 *  by default (decided by resolveProfile, the resolution every command uses). */
export function guideSite(cwd: string, env: NodeJS.ProcessEnv): GuideSite {
  let state: LocalState | undefined;
  try {
    const dir = findLocalDir(cwd);
    state = dir ? readLocalState(dir) : undefined;
  } catch {
    // an unreadable local.json is reported by the next dev or deploy; the guide falls back to the default
  }
  if (!state) return { url: DEFAULT_URL, isLocal: false };
  const url = localUrl(state);
  try {
    const { name, profile } = resolveProfile({ cwd, env });
    if (profile.url.replace(/\/+$/, "") === url) return { url, isLocal: true };
    return { url, isLocal: true, otherDefault: { name, url: profile.url } };
  } catch {
    return { url, isLocal: true, otherDefault: {} }; // the default fails here; --local still reaches the local site
  }
}

export function registerGuide(program: Command): void {
  program
    .command("guide [topic]")
    .description(`Print step-by-step instructions for a task (topics: ${GUIDE_TOPICS.join(", ")})`)
    .option("--reservations", "With form: bookings with limited seats (a ledger of seats per event)")
    .option("--attachments", "With form: a form with a file (a CV); the files stay private")
    .action(
      guarded(async (topic: string | undefined, o: { reservations?: boolean; attachments?: boolean }) => {
        if (!topic) {
          process.stdout.write(guideIndex());
          return;
        }
        process.stdout.write(guideText(topic, guideSite(process.cwd(), process.env), { reservations: o.reservations, attachments: o.attachments }));
      }),
    );
}
