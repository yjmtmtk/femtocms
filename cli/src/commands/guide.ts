import type { Command } from "commander";
import { findLocalDir, localUrl, readLocalState } from "../deploy/local";
import { PRESETS } from "../presets";
import { guarded } from "./admin";

// `femtocms guide <topic>`: prints short, copy-pasteable instructions for AI agents. It only prints; it never writes files.

export const GUIDE_TOPICS: string[] = ["news"];

const DEFAULT_URL = "http://127.0.0.1:8787";

/** The two HTML snippets the news guide prints: the list for the landing page, and the article page `news.html`. */
export function guideHtml(siteUrl: string): { list: string; article: string } {
  const script = `<script src="${siteUrl}/embed.js" defer></script>`;
  return {
    list: `<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>\n${script}`,
    article: `<article data-femtocms-entry="news" data-document-title data-prevnext></article>\n${script}`,
  };
}

function newsGuide(siteUrl: string, isLocal: boolean): string {
  const { list, article } = guideHtml(siteUrl);
  const fields = PRESETS.news!.fields.map((f) => f.name).join(", ");
  const lines = [
    "# Add news to a landing page",
    "",
    "## 1. Start the local site",
    "Run `femtocms dev` in the background. It keeps running and prints the API URL and the admin key.",
    "Stop it by sending SIGTERM or SIGINT to the femtocms process; the local server stops with it.",
  ];
  if (!isLocal) {
    lines.push(`The URL below (${siteUrl}) is the default: replace it with the API URL \`femtocms dev\` prints.`);
  }
  lines.push(
    "",
    "## 2. Create the collection",
    "    femtocms collections create --preset news",
    `Fields: ${fields}. To add a field later: \`femtocms collections update news --file news.json\` (the full definition).`,
    "",
    "## 3. Add entries",
    '    femtocms entries create news --set title="Opening day" --set body="We open on Friday." --slug opening-day --publish',
    "Other flags: --data <json>, --file <path> with --body-field <name>, --published-at <iso>. Without --publish the entry is a draft.",
    "",
    "## 4. HTML",
    "The list, on the landing page:",
    ...list.split("\n").map((l) => `    ${l}`),
    "The article page, saved as news.html next to it:",
    ...article.split("\n").map((l) => `    ${l}`),
    "",
    "## 5. Style it (the site's CSS wins; the built-in styles are low-priority :where() rules)",
    "List: .fcms-list .fcms-item .fcms-link .fcms-date .fcms-title",
    "Article: .fcms-entry .fcms-body .fcms-prevnext .fcms-prev .fcms-next",
    "",
    "## 6. Verify without a browser",
    "    femtocms check index.html",
    "It follows the link to news.html and prints every problem it finds.",
    "",
    "## 7. Publish",
    `A person publishes the site with \`femtocms deploy\`; do not run it yourself. Then replace ${siteUrl} in the pages with the production URL.`,
  );
  return lines.join("\n") + "\n";
}

/** The text of guide `topic` for the site at `siteUrl`. Throws on an unknown topic. */
export function guideText(topic: string, siteUrl: string, isLocal: boolean): string {
  if (topic === "news") return newsGuide(siteUrl, isLocal);
  throw new Error(`Unknown guide topic "${topic}". Topics: ${GUIDE_TOPICS.join(", ")}`);
}

/** The local site of the current folder, if `femtocms dev` has set one up here. */
function siteForGuide(cwd: string): { url: string; isLocal: boolean } {
  try {
    const dir = findLocalDir(cwd);
    const state = dir ? readLocalState(dir) : undefined;
    if (state) return { url: localUrl(state), isLocal: true };
  } catch {
    // an unreadable local.json is reported by the next dev or deploy; the guide falls back to the default
  }
  return { url: DEFAULT_URL, isLocal: false };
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
        const { url, isLocal } = siteForGuide(process.cwd());
        process.stdout.write(guideText(topic, url, isLocal));
      }),
    );
}
