import type { Command } from "commander";
import { resolveProfile } from "../config";
import { findLocalDir, localUrl, readLocalState, type LocalState } from "../deploy/local";
import { guarded } from "./admin";

// `femtocms guide <topic>`: prints short, copy-pasteable instructions for AI agents. It only prints; it never writes files.

export const GUIDE_TOPICS: string[] = ["news"];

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

/** The two HTML snippets the news guide prints: the list for the landing page, and the article page `news.html`. */
export function guideHtml(siteUrl: string): { list: string; article: string } {
  const script = `<script src="${siteUrl}/embed.js" defer></script>`;
  return {
    list: `<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>\n${script}`,
    article: [
      `<div data-femtocms-entry="news" data-document-title>`,
      `  <template>`,
      `    <article class="fcms-entry">`,
      `      <h1 class="fcms-title" data-field="title"></h1>`,
      `      <time class="fcms-date" data-field="publishedAt"></time>`,
      `      <img class="fcms-image" data-field="photo">`,
      `      <div class="fcms-body" data-field="body"></div>`,
      `    </article>`,
      `    <nav class="news-nav">`,
      `      <div data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}">`,
      `        <template><a data-href="news.html?slug={slug}">← <span data-field="title"></span></a></template>`,
      `      </div>`,
      `      <div data-femtocms="news" data-limit="1" data-sort="publishedAt" data-filter="publishedAt[gt]={publishedAt}">`,
      `        <template><a data-href="news.html?slug={slug}"><span data-field="title"></span> →</a></template>`,
      `      </div>`,
      `    </nav>`,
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

function newsGuide({ url: siteUrl, isLocal, otherDefault }: GuideSite): string {
  const { list, article } = guideHtml(siteUrl);
  const cms = otherDefault ? "femtocms --local" : "femtocms";
  const lines = [
    "# Add news to a landing page",
    "",
    "## 1. Start the local site",
    "Run `femtocms dev` in the background (`npx femtocms dev` when femtocms is not installed, and the same for every command below). It keeps running and prints the API URL and the owner key.",
    `Wait until it prints \`Ready on ${isLocal ? siteUrl : "http://127.0.0.1:<port>"}\` before step 2.`,
    "Stop it by the PID it prints (`kill <pid>`) or with Ctrl-C in its terminal, not by name: `pkill -f` can stop another project's dev. The local server stops with it.",
  ];
  if (!isLocal) {
    lines.push(`The URL below (${siteUrl}) is the default: replace it with the API URL \`femtocms dev\` prints.`);
  }
  if (otherDefault) lines.push(otherDefaultLine(otherDefault));
  lines.push(
    "",
    "## 2. Create the collection",
    "Save this line as news.json, then create it:",
    `    ${JSON.stringify(NEWS_DEFINITION)}`,
    `    ${cms} collections create --file news.json`,
    `To change it later, edit news.json and run \`${cms} collections update news --file news.json\`: its field list replaces the old one, so keep every field. To rename a field, give the new field \`"renamedFrom": "<old name>"\`: its values move with it. The page title and og:title read a field named \`title\`: in a collection without one, rename the headline field to \`title\` with \`"renamedFrom": "<old name>"\`. After a rename, update the pages that name the old field and run \`femtocms check\`. Removing a field that holds values needs \`--allow-remove <field>\` (the values stay stored). Create, update and publish print problems that do not stop them (a collection with no \`title\` field, a reference the public cannot see) as \`Warning: ...\` on stderr: read them.`,
    "",
    "## 3. Add entries",
    `    ${cms} entries create news --set title="Opening day" --set body="We open on Friday." --slug opening-day --publish`,
    "Other flags: --data <json>, --file <path> with --body-field <name>, --published-at <iso>. Without --publish the entry is a draft. Uploading the same file again is safe: `media upload <file>` answers `Already uploaded` with the existing item (`--new` makes a second one). `media delete <id...>` refuses files that entries use (it lists them); `--force` only after the person agrees. In the Markdown body, write links as `[text](url)` or `<url>`; a single newline is a line break. To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.",
    "Publishing on the local site is fine (nobody else sees it); on the live site, publish only after the person approves the preview (`femtocms preview news <id>`).",
    "If the page already lists news in its HTML, add each item as an entry with its original date (--published-at 2026-04-01T09:00:00+09:00), then replace the static markup with the list below.",
    "",
    "## 4. HTML",
    `On both pages, add the site's own time zone to the existing <html> tag, e.g. <html lang="ja" data-time-zone="Asia/Tokyo">: without it, pages rendered on a server show dates in UTC, which can be a day off. To shape dates, add data-date-format there too, e.g. data-date-format="yyyy.MM.dd" (tokens yyyy MM M dd d HH H mm E, case-sensitive: yyyy and dd are lowercase). Numbers show as stored (9570). For a price, put the format on the price's own element: <span data-field="price" data-number-format="currency:JPY"> (￥9,570), or data-number-format="number" (9,570). A format on the list, the article or <html> applies to every number there (a year or a stock count too), and a field cannot switch it off (an empty value falls back), so do not put a currency there.`,
    "The list, on the landing page:",
    ...list.split("\n").map((l) => `    ${l}`),
    "The article page, saved as news.html next to it. Its template decides the markup; the two lists inside it take the article's values ({publishedAt}) and link the previous and next articles:",
    ...article.split("\n").map((l) => `    ${l}`),
    "",
    "## 5. Style it (the site's CSS wins; the built-in styles are low-priority :where() rules)",
    "List: .fcms-list .fcms-item .fcms-link .fcms-date .fcms-title",
    "Article: article.fcms-entry > h1.fcms-title, time.fcms-date, div.fcms-body",
    'Photo (both): .fcms-image. A PDF or other download goes in a `file` field (`image` takes images only; `"accept": ["application/pdf"]` limits the types). The built-in markup shows it as a.fcms-file with its name and size; in a template, <a data-field="brochure"></a> gets the link (and the file name when it is empty) and <span data-field="brochure.size"></span> the size.',
    "",
    "## 6. Verify without a browser",
    "    femtocms check index.html",
    "It follows the link to news.html and prints every problem it finds.",
    "",
    "## 7. Publish",
    `When the person wants the site live, run \`femtocms deploy\`; only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. Then replace ${siteUrl} in the pages with the production URL.`,
    "Ask where the landing page will be hosted. On Cloudflare too, `femtocms deploy --site <dir>` serves the folder from the same Worker with the embeds rendered on the server (SEO and OGP); `femtocms dev --site <dir>` previews it locally. On a PHP host (Apache, e.g. a rental server), `femtocms php --out <dir>` writes femtocms.php, its config and .htaccess into the folder (add `--base /lp/` when it goes in a subfolder beside an existing site): upload the folder, but never its .femtocms/ (the local site and its owner key), and the pages arrive rendered. Keep the embed.js tag: on any other host it renders the same markup in the browser.",
    `For article URLs like /news/<slug>, add "href": "https://<site>/news/{slug}" to news.json (step 2) and use data-href="/news/{slug}" in the list.`,
  );
  return lines.join("\n") + "\n";
}

/** The text of guide `topic` for `site`. Throws on an unknown topic. */
export function guideText(topic: string, site: GuideSite): string {
  if (topic === "news") return newsGuide(site);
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
