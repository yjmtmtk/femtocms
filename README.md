# femtocms

femtocms is a CMS with no admin UI. It runs on Cloudflare Workers + D1 + R2 in **your own Cloudflare account**, and you operate it with AI through MCP, with a CLI, or with the HTTP API. Describe what you want ("create a news collection and publish the first announcement") and your AI assistant does it; your website reads the published content with two lines of HTML or a plain `fetch`. It fits the free tier and there is no server to look after.

## Ways to use it

- **MCP**: your AI assistant works on the content (endpoint `/mcp`, admin key). [MCP tools](docs/reference.md#mcp-tools)
- **CLI**: `npx femtocms <command>`, see [Commands](#commands). [Full CLI reference](docs/reference.md#cli)
- **HTTP API**: JSON at `/api/...` with `Authorization: Bearer <key>`; published entries of public collections need no key. The OpenAPI spec is served at `/api/openapi.json`. [HTTP API](docs/reference.md#http-api)
- **Your website**: two lines of HTML (`embed.js`) or a plain `fetch`. [Embed](docs/reference.md#embed)

This README covers the common path. Everything else (field types, the HTTP API, MCP tools, every embed attribute and custom templates, caching, export and import, uninstalling, security) is in the **[reference](docs/reference.md)**.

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

   This runs the whole site at `http://127.0.0.1:8787` and prints the URL, the MCP URL, an admin key and the two lines for your page. Your content lives in a `.femtocms/` folder in the current directory (git-ignored for you). Stop with Ctrl-C, or send SIGTERM or SIGINT to the `femtocms` process when it runs in the background; the content stays. The first run downloads `wrangler`, and `cf` if it is not installed, into the npx cache, never into your project.

2. **Connect your AI.** `dev` prints the MCP URL and an admin key. For Claude Code it also prints a ready-to-run `claude mcp add ...` command. Other MCP clients (Cursor, Codex, ...) take the same URL with the header `Authorization: Bearer <admin key>`.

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
| `keys …` / `export` / `import` / `reset` / `login` / `logout` | Keys, backups and saved connections. |

## Requirements

- Node.js 22.23 or later on 22, 24.22 or later on 24, or 26.12 or later (`cf` requires it).
- To run locally with `dev`: nothing else. No Cloudflare account.
- To put the site on the internet (`deploy`, `init`): a Cloudflare account. Everything runs within the free tier; R2 needs to be enabled once, with a payment method on file.

## License

MIT
