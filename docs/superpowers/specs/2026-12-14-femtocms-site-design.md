# femtocms.yjm.app: the femtocms site, run on femtocms

## Intent

The owner wants an official site for femtocms at **femtocms.yjm.app**, with **news** and a **blog of how-to columns**,
and wants to keep running it. The site is run with femtocms itself, so it is also the place where femtocms is used for
real every day: practice and a feature check in one. Every femtocms release gets upgraded onto it.

## Audience and the one thing a visitor should do

- **Readers:** web makers and their clients in Japan. Japanese only. Copy starts from the problems people meet at work
  ("I want a news section on this LP", "the client's server is a PHP host"), not from technology.
- **The call to action is a sentence to give to your AI, not a command.** The owner's point: in this era nobody starts by
  typing `npx femtocms`; they tell their AI "connect femtocms to this LP's news". So the page offers a copyable prompt:

  > 「github.com/yjmtmtk/femtocms を見て、このLPのニュース欄を femtocms でつないで」 [コピー]

  It names the **GitHub repository**, not this site: most AIs do not know femtocms yet, and the README (plus
  docs/reference.md) is where an AI reads how to do it. npm's page is often refused to automated fetches and shows only
  the README.
- **Columns follow the same shape:** "I asked my AI this, and this is what happened", not command tutorials. The commands
  live in the README and reference, for the AI.

## Goals

- A small, fast site at femtocms.yjm.app in the minimal look below, rendered on the server by femtocms (`deploy --site`),
  with path-style article URLs.
- News and columns are femtocms collections, written as drafts by the AI (Claude) and published by the owner after
  checking the preview: femtocms's own "the owner decides what goes public" flow.
- Running the site exercises: server rendering, `/news/<slug>` and `/column/<slug>` routes, nested prev/next lists,
  "load more", RSS feeds, the sitemap, scheduled publishing, former-slug redirects, media (column images when used), and
  `upgrade` on every release.
- The README becomes good enough that an AI given only the prompt above succeeds. Running this site is how that gets
  tested (see "README check").

## Non-goals

- No English version (it can come later). No contact form, no search, no comments.
- No AI-facing entrance on this site (`/llms.txt`, an "for AI" page): the GitHub README is the AI's entrance.
- No build tool (Astro etc.): plain HTML and CSS.
- No new femtocms features for this site. If the site needs something femtocms cannot do, that is a finding to discuss,
  not something to build quietly.

## Anti-goals

- Telling visitors to type commands as the way to start.
- Decoration that hides the message: no hero illustrations, gradients, stock "teamwork" photos.
- Claims femtocms cannot back up. The site says plainly that femtocms is before 1.0 and changes between versions.

## Look (chosen by the owner from mockups: "A. minimal")

- White background, black text, large type and generous space; no photos or illustrations by default. One weight of
  accent at most (black borders, gray notes).
- Type: system Japanese sans (Hiragino Sans / Noto Sans JP); the wordmark "femtocms" in a monospace face.
- The prompt box: a black 1px border box with the sentence and a 「コピー」 button (a few lines of inline JS using the
  Clipboard API; the button says 「コピーしました」 briefly).
- Reading width about 680px; works on phones first.
- Images: none by default. If a column wants a cover or a figure, use the unsplash-fetch skill or have Codex generate
  it. The OGP image is one simple site-wide image (wordmark + tagline) made the same way or rendered from HTML.

## Pages (owner approved the layout mockup)

**Top (`/`)**, in this order:
1. Header: wordmark, links 「ニュース」「コラム」「GitHub」.
2. First view: headline (draft: 「管理画面のない CMS。」), one line (draft: 「AI に頼むだけで、LP にお知らせ欄。Cloudflare の無料枠で、あなたのアカウントに。」), the prompt box.
3. 「こう頼むと、こうなる」: three prompt examples with their result — 「お知らせ欄をつないで」→ list and article page;
   「PHPのサーバーに置いて」→ femtocms.php and .htaccess; 「来週の月曜に公開して」→ scheduled publishing.
4. 「小さいけれど、ちゃんと動く」: no admin UI / your own Cloudflare / free tier / search engines see it (server
   rendering) / PHP hosts too / before 1.0.
5. ニュース: femtocms list of `news`, newest 3, link to the news list.
6. コラム: femtocms list of `column`, newest 3, link to the column list.
7. Closing: the prompt box again; links to GitHub, npm, RSS.

**News list (`/news/`) and column list (`/column/`):** title and date, newest first, "load more".

**Column article (`/column/<slug>`):** the fixed label 「コラム」 and the date (no category field; my call), title, a gray box 「AI にこう頼んだ」 with the prompt the
column is about, the body (Markdown), the prompt box 「この頼み方を試す」, prev/next columns, three other columns.

**News article (`/news/<slug>`):** the same without the 「AI にこう頼んだ」 box and the try box.

Copy in the mockups is draft; final copy is written with the pages and the owner reviews it before launch.

## Content model (two collections)

- `news` (list, public, `href` = `https://femtocms.yjm.app/news/{slug}`): `title` (text, required), `body` (markdown,
  required).
- `column` (list, public, `href` = `https://femtocms.yjm.app/column/{slug}`): `title` (text, required), `description`
  (text, required: the list text and the meta/OG description), `prompt` (text, required: the 「AI にこう頼んだ」
  sentence), `body` (markdown, required), `cover` (image, optional).
- Slugs are short English words (`news-section`, `php-lp`).
- `prompt` holds the sentence exactly as one would say it to an AI, including `github.com/yjmtmtk/femtocms を見て、`
  when the AI has to learn femtocms first (a setup prompt). The 「この頼み方を試す」 box copies `prompt` as it is, and
  is shown only for setup prompts (a column whose prompt needs an AI already connected to femtocms, like renaming a
  slug, shows the 「AI にこう頼んだ」 box only). (My call.)

## Initial content (drafts; the owner publishes)

- News: 「サイトを開設しました」, and the 0.12.0 release (old slugs keep working).
- Columns, three to start:
  1. LP にお知らせ欄を、AI に頼んで足す (the main prompt, end to end).
  2. 既存の WordPress の隣、/lp/ に置く (PHP hosting with `--base /lp/`).
  3. slug を変えても、古い URL は生きている (former slugs).

## How it is built and run

- **Approaches considered** (the owner chose the recommended pair):
  - Site: **plain HTML/CSS served by `deploy --site` (chosen)**, the most common way femtocms is used, so the most
    useful one to dogfood; vs. Astro building static files (easier shared parts, but a build step and the same HTML in
    the end); vs. Astro SSR with `femtocms/render` (too much for this site).
  - Where the files live: **a separate folder, `~/Desktop/yjm/git/femtocms-site`, its own git repository, using the
    published `npx femtocms` (chosen)**, so the site is run exactly as a user runs it; vs. inside the femtocms
    repository (tempts using unreleased code, and is not the user's position).
- **The CMS:** a new, permanent femtocms deployment on the owner's Cloudflare account 447f5d77353894de066b4896e71657a6,
  with `deploy --site`. The custom domain femtocms.yjm.app is attached to its Worker (Cloudflare Workers custom domain;
  it survives deploy/upgrade, verified in earlier tests). Creating it, attaching the domain and each publish are
  outward-facing: the AI asks the owner before each.
- **Analytics:** Cloudflare Web Analytics, as the owner decided, enabled for femtocms.yjm.app in the dashboard (yjm.app
  is a zone on that account, so no tag or token goes into the pages). The owner does this one click at launch.
- **`robots.txt`** allows everything and names two sitemaps: `/feed/sitemap.xml` (entries, from femtocms) and a
  hand-written `/sitemap.xml` for the static pages (`/`, `/news/`, `/column/`), since femtocms's sitemap lists entries
  only. (My call.)
- **The workers.dev address:** once the custom domain works, the CLI profile points at `https://femtocms.yjm.app`.
  Check whether the Worker's `*.workers.dev` address still serves the site as a duplicate (its canonical would name
  workers.dev); if it does, that is a femtocms finding to discuss (e.g. turning the workers.dev route off), not a
  site-side hack.
- **Running it:**
  - Every femtocms release: the AI drafts a news entry and runs `npx femtocms@latest upgrade` on this site after the
    release is on npm, then checks the pages.
  - Columns: the AI proposes a topic and writes the draft; the owner checks the preview and publishes.
  - Anything that does not work as documented while running the site goes back to femtocms as a fix.

## Launch order (my call)

1. Build the site folder and check it locally with `femtocms dev --site`.
2. Owner OK → create the production deployment, attach femtocms.yjm.app.
3. Owner reviews copy and previews → publish the two news entries and columns 2 and 3. The site is public from here.
4. README check (below), README fixes released as a normal femtocms release, then column 1 is written from what
   happened and published after the owner's review.

## README check (part of this project)

Give a fresh AI agent (no memory of femtocms) a blank sample LP folder and only the prompt sentence. "Gets through"
means: it starts local `dev`, creates the collection, adds the embed HTML and `femtocms check` passes, without
guessing. No deploy (that needs the owner's Cloudflare sign-in). Note where it stumbles. Fix the README/reference
(a normal femtocms change; its release is asked for like any other), then run it once more. The first column (1) is
written from what actually happened.

## Constraints

- Plain HTML, CSS and a few lines of JS; no frameworks, no web fonts (system fonts only).
- Must pass `femtocms check` (with `--url https://femtocms.yjm.app`).
- Pages must make sense without JavaScript (server rendering), and still work with `embed.js` alone.
- Keys stay out of the site folder's git history.

## Left to the builder

- Exact file layout of the site folder (e.g. `site/index.html`, `site/news.html`, `site/news/index.html`, …) as long as
  the routes above come out right.
- Final copy (owner reviews), CSS details within the look above, the OGP image.
- The femtocms deployment's name and the CLI steps.
