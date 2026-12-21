# femtocms

**Femto — An Agent-native CMS.**

femtocms is a place for your data that your AI runs, with no admin UI. It runs on Cloudflare Workers + D1 + R2 in **your own Cloudflare account**. Describe what you want ("create a news collection and publish the first announcement", "take course bookings and never overbook") and your AI assistant does it. It fits the free tier and there is no server to look after.

## What do you want to build?

| Task | Start with |
|---|---|
| News, a blog, a catalog on your pages | `npx femtocms guide news` |
| A contact or application form, with private attachments such as a CV | `npx femtocms guide form` (`--attachments` for files) |
| Bookings with limited seats | `npx femtocms guide form --reservations` |
| Stock, points, anything that must never go below 0 | [Ledgers](docs/reference.md#ledgers): keep the moves as lines, never a number you overwrite |
| Totals and averages (sales, hours) | [Stats](docs/reference.md#stats) |
| A shared board for AI agents, one key each with a write limit | [Users and roles](docs/reference.md#users-and-roles): a user per agent with `--roles board=contributor` |
| A department runs its own part (its collections, its own people) and keeps its own collections closed, with an inbox that only HR reads | [Delegated invites](docs/reference.md#delegated-invites): `--roles reader,sales=editor --can-invite` for the department head; `restricted: true` closes a collection to `*`, and [a closed collection and an inbox](docs/reference.md#a-departments-closed-collection-and-an-inbox) shows HR's inbox |
| A screen of your own (Muse, ChatGPT Sites, any app with a server) | [HTTP API](docs/reference.md#http-api), with the key kept on that server |

`npx femtocms guide` lists the guides. Everything runs on your machine first (`femtocms dev`); Cloudflare comes in only when you `deploy`.

## Ways to use it

- **MCP**: your AI assistant works on the content, at `/mcp`. [MCP tools](docs/reference.md#mcp-tools)
- **CLI**: `npx femtocms <command>`, see [Commands](#commands).
- **HTTP API**: JSON at `/api/...`. [HTTP API](docs/reference.md#http-api)
- **Your website**: two lines of HTML (`embed.js`) or a plain `fetch`; published entries of public collections need no key. [Embed](docs/reference.md#embed)
- **Your site on the same Worker**: `deploy --site <dir>` serves your HTML folder with the embeds rendered on the server (SEO, OGP) and path-style article URLs; the same markup still works with `embed.js` on any other host. [Serving your site](docs/reference.md#serving-your-site)
- **Your site on a PHP host**: `femtocms php --out <dir>` adds a small `femtocms.php` and `.htaccess` rules, so pages on Apache arrive rendered too (PHP 7.4+), at the root or in a subfolder (`--base /lp/`) beside an existing site. [PHP hosting](docs/reference.md#php-hosting)
- **Feeds and static sites**: an RSS feed for each public collection at `/feed/<name>`, and a webhook that rebuilds a static site (Cloudflare Pages, Netlify, Vercel) when the public content changes. [Feeds](docs/reference.md#feeds), [Rebuild webhook](docs/reference.md#rebuild-webhook)

MCP and the HTTP API take an API key in the `Authorization: Bearer <key>` header.

This README covers the common path; the **[reference](docs/reference.md)** has everything else (the [field types](docs/reference.md#fields), including `file` for PDFs and other downloads, templates, caching, export and import, uninstalling, security).

## AI agents: start here

```sh
npx femtocms guide news     # or another topic from the table above: every command and the HTML, about 40 lines
npx femtocms check index.html   # verifies the page without a browser
```

A guide is all a task needs: start the local site, create the collections, add entries, paste the HTML or the server code, check it. For a task without a guide, the table above names the reference section. Entries are drafts until published, and a plain `entries list` shows published ones only: form messages and agent notes are listed with `--status draft`.

**Who does what.** Only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. deploy, upgrade and destroy may be run by an AI. What goes public is the owner's decision, so publishing an entry still waits for the person's approval of the preview. Publishing on the local site (`femtocms dev`) is fine while building, since nobody else sees it; the approval rule applies to the live site.

## Quickstart: news on your landing page in 5 minutes

You start on your own machine. No Cloudflare account is needed until step 5.

1. **Run femtocms locally.**

   ```sh
   npx femtocms dev
   ```

   This runs the whole site at `http://127.0.0.1:8787` and prints what the next steps need. Your content lives in a `.femtocms/` folder in the current directory (git-ignored for you). Stop with Ctrl-C, or `kill` the PID it prints; the content stays. The first run downloads miniflare (the local Workers runtime, about 217 MB installed, mostly workerd) into the npx cache, never into your project; `cf` is downloaded only for deploy.

2. **Connect your AI.** An AI with a terminal (Claude Code, Codex, Cursor, ...) needs nothing more: it runs `femtocms` commands in this folder, which use the local site and its key. `dev` also prints the MCP URL and the owner key. claude.ai and ChatGPT connect to a deployed site with OAuth: add `<site>/mcp` as a custom connector and paste your key when asked ([details](docs/reference.md#connect-claudeai-or-chatgpt-oauth)).

3. **Ask Claude.**

   > Create a news collection and publish the first announcement.

   Claude creates `news`, writes the entry and publishes it. You can ask for a preview link before publishing. Claude works on the local site only.

4. **Build your site.** Paste two lines into your landing page, pointing at the local site while you work:

   ```html
   <div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>
   <script src="http://127.0.0.1:8787/embed.js" defer></script>
   ```

   The published entries appear as a list of dates and titles; style them with the `fcms-*` classes. `npx femtocms guide news` also shows the article page (`news.html`). All attributes: [Embed](docs/reference.md#embed).

5. **Put it on the internet.**

   ```sh
   npx femtocms deploy
   ```

   It starts the Cloudflare login if needed (`cf auth login`, a person approves it in the browser), creates the D1 database and R2 bucket, deploys the Worker, creates the owner key, and prints the production URL and the MCP URL; from then on `femtocms` commands in this folder use production. The first time, and only while production is empty, it copies your local content there; it never overwrites a production site that has content. Then replace `http://127.0.0.1:<port>` in your pages with the production URL and run `femtocms check` on them.

   > **Before you start:** R2 must be enabled once in the Cloudflare dashboard, and Cloudflare asks for a payment method even for the free tier (you are not charged within the free allowance). If R2 is not enabled, `deploy` prints the dashboard link and stops; run `deploy` again once R2 is enabled.

   After `deploy`, commands run from this folder talk to production. Add `--local` to reach the local site (for example `npx femtocms --local entries list news`).

## Teammates

Everyone, a person or an AI agent, is a **user** with one role table: a role per collection (`admin`, `manager`, `editor`, `contributor`, `reader` or `submitter`), with `*` for every other collection. To give a teammate (and their AI) access:

```sh
npx femtocms users add hanako --roles contributor                # contributor everywhere; --roles reader,news=editor edits news and reads the rest
npx femtocms keys create hanako --invite     # prints a short note with a one-time invitation to send to her (she exchanges it once for her own key; add --website <url> to name the public site)
```

While you build, these work on the local site as they are. For a teammate, run them on the deployed site (from the deploy folder, or with `--profile <name>` after `femtocms login`): a key made on the local site cannot be reached from anywhere else. A contributor drafts and asks for a review; an editor also publishes; a manager also adds and removes people (from their AI too, with `invite_user`) and empties the trash, so a client can run a site that someone else built. A user can work in some collections only (`--roles news=editor,events=editor`), a collection with `restricted: true` is closed to `*` (only users whose roles name it, managers and admins reach it), and a department head with `--can-invite` invites their own team, never wider than themselves; a key can end on a date (`--expires 30d`), be capped (`--limit 5/minute`) or work only from some addresses (`--ip 203.0.113.0/24`, `--host admin.example.com`), a `submitter` key lets a public form only create drafts: the site's own server holds it and posts the form (a Worker of your own, a PHP file on the same host, a Node route; `deploy --site` and `femtocms php` serve pages only) (`femtocms guide form`; `guide form --reservations` adds bookings with limited seats, a [ledger](docs/reference.md#ledgers)). Roles and rights: [Users and roles](docs/reference.md#users-and-roles). Anyone but a submitter can give their own key a new secret with `npx femtocms keys rotate` (use `--revoke-children` if it may have leaked) and make child keys for apps with `keys create --child --label <app>` (add `--roles reader` for a key that may only read): [Your own keys](docs/reference.md#your-own-keys).

## Commands

`npx femtocms <command>`; `--help` on any command lists its options, and the [reference](docs/reference.md#cli) has the full table.

| Command | What it does |
|---|---|
| `dev` | Run the site locally, no Cloudflare account needed. |
| `guide [topic]` | Print short steps for a task (`guide news`, `guide form` for a form posted through the site's server, `guide form --attachments` for a form with a file, `guide form --reservations` for bookings with limited seats); `guide` alone lists them. |
| `check <file...>` | Check the embeds in HTML files against the site, without a browser. |
| `deploy` / `upgrade` / `destroy` | Create production, update it, or delete it (an AI may run these). `upgrade` ends by printing what else to change for the releases it crossed, such as your own `femtocms/render` project or scripts. |
| `collections …` / `entries …` / `media …` / `preview …` / `trash …` | Manage content (`collections create --file news.json` makes a collection; `femtocms guide news` prints a news definition). |
| `entries batch <collection> --file <items.json>` | Create or update many entries from a JSON file, in batches of the site's size; each batch is all or nothing. |
| `entries revisions` / `entries restore-revision` | List an entry's earlier versions, or bring one back. |
| `users …` / `keys …` | Add users with a role table, then invite them (`users add <name> --roles contributor`, then `keys create <name> --invite`); `users update` changes roles, the invite permission or the name; `keys rotate` gives your own key a new secret. |
| `activity` | See what happened on the site, who did it and why (`--since 1d`, `--user <name>`; what your role may read), or what changed since your last look (`--after <id>`, the `Next:` value it printed last time). Every write command takes `-m "<why>"`. |
| `webhook [url]` | Rebuild a static site when the public content changes (production only; `webhook --clear` removes it). |
| `export` / `import` / `login` / `logout` | Backups and saved connections. |

A site's list and batch maximums follow the Workers plan of its Cloudflare account (lists of 100 and batches of 25 on Workers Free, 1,000 each on Workers Paid); `deploy` and `upgrade` detect it, and `--plan` sets it. [Workers plan](docs/reference.md#workers-plan)

## Requirements

- Node.js 22.23 or later on 22, 24.22 or later on 24, or 26.12 or later (`cf` requires it).
- A Cloudflare account only to put the site on the internet (`deploy`), within the free tier (see step 5 for R2).

## License

MIT
