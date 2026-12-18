import type { Command } from "commander";
import { resolveProfile } from "../config";
import { findLocalDir, localUrl, readLocalState, type LocalState } from "../deploy/local";
import { VERSION } from "../../../worker/src/version";
import { guarded } from "./admin";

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
    { name: "email", type: "text", maxLength: 200 },
    { name: "message", type: "textarea", maxLength: 2000 },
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
  const cms = otherDefault ? "femtocms --local" : "femtocms";
  const reference = `https://unpkg.com/femtocms@${VERSION}/docs/reference.md`;
  const lines = ["# Add news to a landing page", "", ...startLocalSite({ url: siteUrl, isLocal, otherDefault })];
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as news.json, then create it:",
    `    ${JSON.stringify(NEWS_DEFINITION)}`,
    `    ${cms} collections create --file news.json`,
    `To change it later, edit news.json and run \`${cms} collections update news --file news.json\` (its field list replaces the old one; renaming or removing a field: "Fields" in ${reference}). Read any \`Warning: ...\` it prints.`,
    "",
    "## 3. Add entries",
    `    ${cms} entries create news --set title="Opening day" --set body="We open on Friday." --slug opening-day --publish`,
    "Other flags: --data <json>, --file <path> with --body-field <name>, --published-at <iso>; without --publish the entry is a draft. In the Markdown body, write links as `[text](url)` or `<url>`; a single newline is a line break. To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.",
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

/** The form guide: a submitter key in a page's JavaScript creates drafts in a private collection, and nothing else. */
function formGuide(site: GuideSite): string {
  const cms = site.otherDefault ? "femtocms --local" : "femtocms";
  const reference = `https://unpkg.com/femtocms@${VERSION}/docs/reference.md`;
  const lines = ["# Receive submissions from a form on a page", "", ...startLocalSite(site)];
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as inquiries.json, then create it (`\"public\": false` keeps submissions off the public site):",
    `    ${JSON.stringify(FORM_DEFINITION)}`,
    `    ${cms} collections create --file inquiries.json`,
    "Do not mark a field `unique` when its values are personal (an email): anyone holding the form key could then test whether a value was already sent.",
    "",
    "## 3. Add a submitter and its key",
    `    ${cms} users add contact-form --role submitter --collections inquiries`,
    `    ${cms} keys create contact-form --label "contact form" --limit 5/minute --limit 100/day`,
    "The key is printed once. A submitter creates drafts in its collections and reads nothing a visitor cannot, so the key may sit in the page. The limits count writes per UTC minute and day: a spammer can use them up and stop the form until the window ends, but never use the site's quota. Keeping the form open against bots (Cloudflare Turnstile, WAF rate limiting rules) is up to the site, outside femtocms. The first `femtocms deploy` copies local users and keys to the live site; on a site that is already live, make the key there.",
    "",
    "## 4. The form",
    "    <form id=\"contact\"><input name=\"name\"><input name=\"email\" type=\"email\"><textarea name=\"message\"></textarea><button>Send</button></form>",
    "    <script>",
    "    document.getElementById(\"contact\").addEventListener(\"submit\", async (e) => {",
    "      e.preventDefault();",
    `      await fetch("${site.url}/api/inquiries", { method: "POST", headers: { "Authorization": "Bearer fcms_...", "Content-Type": "application/json" }, body: JSON.stringify({ data: Object.fromEntries(new FormData(e.target)) }) });`,
    "    });",
    "    </script>",
    "The answer is 201 { id } (the draft is saved), 422 validation_failed (error.issues names the field), or 429 rate_limited (error.hint says when to try again; a page cannot read the Retry-After header). Anything else a submitter tries is 403.",
    "",
    "## 5. Read the submissions",
    `    ${cms} entries list inquiries --status draft`,
    `Each message is a draft. Answer it, then trash what is done (\`entries delete inquiries <id>\`). If the key is abused, \`keys revoke <id>\` it and make a new one. More (scopes, expiry, limits): "Users and roles" in ${reference}`,
  );
  return lines.join("\n") + "\n";
}

/** The text of guide `topic` for `site`. Throws on an unknown topic. */
export function guideText(topic: string, site: GuideSite): string {
  if (topic === "news") return newsGuide(site);
  if (topic === "form") return formGuide(site);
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
    .action(
      guarded(async (topic: string | undefined) => {
        if (!topic) {
          process.stdout.write(`Guide topics:\n${GUIDE_TOPICS.map((t) => `  femtocms guide ${t}`).join("\n")}\n`);
          return;
        }
        process.stdout.write(guideText(topic, guideSite(process.cwd(), process.env)));
      }),
    );
}
