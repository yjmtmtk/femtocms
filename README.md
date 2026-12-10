# femtocms

femtocms is a CMS with no admin UI. It runs on Cloudflare Workers + D1 + R2 in **your own Cloudflare account**. Describe what you want ("create a news collection and publish the first announcement") and your AI assistant does it. It fits the free tier and there is no server to look after.

## Ways to use it

- **MCP**: your AI assistant works on the content, at `/mcp`. [MCP tools](docs/reference.md#mcp-tools)
- **CLI**: `npx femtocms <command>`, see [Commands](#commands).
- **HTTP API**: JSON at `/api/...`; the OpenAPI spec is at `/api/openapi.json`. [HTTP API](docs/reference.md#http-api)
- **Your website**: two lines of HTML (`embed.js`) or a plain `fetch`; published entries of public collections need no key. [Embed](docs/reference.md#embed)

MCP and the HTTP API take an API key in the `Authorization: Bearer <key>` header.

This README covers the common path; the **[reference](docs/reference.md)** has everything else (field types, templates, caching, export and import, uninstalling, security).

## AI agents: add news to a landing page

```sh
npx femtocms guide news     # prints every command and the HTML, about 40 lines
npx femtocms check index.html   # verifies the page without a browser
```

The guide is all you need for this task: start the local site, create the collection, add entries, paste the HTML, check it. Putting the site on the internet (`deploy`) is for a person to run.

## Quickstart: news on your landing page in 5 minutes

You start on your own machine. No Cloudflare account is needed until step 5.

1. **Run femtocms locally.**

   ```sh
   npx femtocms dev
   ```

   This runs the whole site at `http://127.0.0.1:8787` and prints what the next steps need. Your content lives in a `.femtocms/` folder in the current directory (git-ignored for you). Stop with Ctrl-C; the content stays. The first run downloads `wrangler`, and `cf` if it is not installed, into the npx cache, never into your project.

2. **Connect your AI.** `dev` prints the MCP URL and an admin key. For Claude Code it also prints a ready-to-run `claude mcp add ...` command. Other MCP clients (Cursor, Codex, ...) use the same URL and key.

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

   Run this yourself. It starts the Cloudflare login if needed (`cf auth login`), creates the D1 database and R2 bucket, deploys the Worker, creates an admin key, and prints the production URL and a new `claude mcp add ...` line. The first time, and only while production is empty, it copies your local content there; it never overwrites a production site that has content. It lists the files that still point at `127.0.0.1:<port>`: change those URLs to the production URL yourself.

   > **Before you start:** R2 must be enabled once in the Cloudflare dashboard, and Cloudflare asks for a payment method even for the free tier (you are not charged within the free allowance). If R2 is not enabled, `deploy` prints the dashboard link and waits.

   After `deploy`, commands run from this folder talk to production. Add `--local` to reach the local site (for example `npx femtocms --local entries list news`).

You can skip the local step and create production directly with `npx femtocms init`.

## Commands

`npx femtocms <command>`; `--help` on any command lists its options, and the [reference](docs/reference.md#cli) has the full table.

| Command | What it does |
|---|---|
| `dev` | Run the site locally, no Cloudflare account needed. |
| `guide [topic]` | Print short steps for a task (`guide news`). |
| `check <file...>` | Check the embeds in HTML files against the site, without a browser. |
| `deploy` / `init` / `upgrade` / `destroy` | Create production, update it, or delete it (a person runs these). |
| `collections …` / `entries …` / `media …` / `preview …` / `trash …` | Manage content (`collections create --preset news` makes a news collection). |
| `entries revisions` / `entries restore-revision` | List an entry's earlier versions, or bring one back. |
| `invite <name>` | Create a key for a teammate (contributor or editor) and print the message to send them. |
| `keys …` / `export` / `import` / `reset` / `login` / `logout` | Keys, backups and saved connections. |

## Requirements

- Node.js 22.23 or later on 22, 24.22 or later on 24, or 26.12 or later (`cf` requires it).
- A Cloudflare account only to put the site on the internet (`deploy`, `init`), within the free tier (see step 5 for R2).

## License

MIT
