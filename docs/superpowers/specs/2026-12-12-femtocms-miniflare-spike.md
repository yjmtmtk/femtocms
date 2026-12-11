# Spike: `femtocms dev` on miniflare directly, without wrangler (and the Vite plugin route)

Date: 2026-12-12. Base: main at 0.5.0 (8f87fe6). Spike branch: `spike/miniflare-dev` in worktree
`.claude/worktrees/agent-aa438d833a4d667d2` (commits 1265a00, 108360e; not merged, not pushed). Spike code:
`spike/miniflare/serve.mjs` (miniflare runner), `spike/vite/serve-vite.mjs` (Vite plugin runner). Nothing touched
Cloudflare's API; all sites were throwaway folders in the session scratchpad.

Machine: macOS (darwin arm64), Node 26.15.0, cf 1.0.0 on PATH (a vite-plus shim; `npx -y cf@1` resolves to 1.1.0 today),
no wrangler on PATH (so today's `femtocms dev` runs `npx -y wrangler@4`, cached as 4.173.1).
miniflare versions involved: 5.20261118.0-beta (repo node_modules, from wrangler 4.165.0), 5.20261207.1 (inside the
installed cf 1.0.0), 5.20261208.1 (wrangler 4.173.1, cf 1.1.0, miniflare `latest`, @cloudflare/vite-plugin 2.0.3).

## Verdict

Yes. `femtocms dev` can run the local site on miniflare directly, with no wrangler and also no cf. A 150-line Node
runner (the `new Miniflare(...)` call is about 20 lines of it) serves the prebuilt `dist/worker/index.js` and everything
in question 3 passes: the API, media, /mcp, embed.js, preview, OAuth metadata, data surviving a restart, and a clean stop
on SIGINT/SIGTERM. Run through femtocms's own CLI, the behaviour matches `wrangler dev`. The state is compatible both
ways. miniflare pointed at `<.femtocms>/state/v3` with the same D1 id reads exactly what `cf d1 migrations apply --local`
and `wrangler dev` wrote, and today's cf + wrangler flow reads what the runner wrote. That holds across three miniflare
versions, with no setting needed beyond `resourcePersistencePath`. The runner can also apply `worker/migrations/*.sql`
itself into the same `d1_migrations` table. After that, cf agrees there is nothing left to apply, so local dev needs no
cf at all. Warm startup falls from about 5.4 s to about 1 s. Deliver miniflare on demand through
`npx -y -p miniflare@<pinned> node <runner>`, the way wrangler is fetched today: it worked and stopped cleanly, and a
cold fetch took 11 s. There is no blocker. Two pitfalls must be handled in the real code: set the worker's `rootPath`,
and use the v4-options adapter (details below). The Vite plugin route also works, but it is heavier and slower, and
serving a prebuilt file is not what it is built for. Recommendation: miniflare direct.

## Evidence

### 1. State compatibility (cf / wrangler state -> miniflare)

Reproduced today's flow exactly: in a fresh folder `site-a`, `node dist/cli/index.js dev --port 8791` (cf 1.0.0 for
`d1 migrations apply <uuid> --local --persist-to .femtocms/state --dir worker/migrations` plus the bootstrap
`d1 raw`, then `npx -y wrangler@4 dev --config .femtocms/wrangler.json --persist-to .femtocms/state`). Through the CLI
I created collection `news`, a published entry `hello-wrangler` and a 208-byte PNG `m_q05hd17rcz4q`, then stopped dev.

Layout written (both cf and wrangler use `<persist-to>/v3/<plugin>`; wrangler source: `getDefaultPersistRoot = join(localPersistencePath, "v3")`):

```
.femtocms/state/v3/d1/miniflare-D1DatabaseObject/8718263889...4654.sqlite   (D1, file name derived from the D1 id)
.femtocms/state/v3/r2/miniflare-R2BucketObject/679dbdac...153df.sqlite      (R2 metadata)
.femtocms/state/v3/r2/femtocms-local/blobs/f95ca4c9...                      (R2 blob, bucket name "femtocms-local")
.femtocms/state/v3/{cache,kv,flagship,images,observability,ratelimit,secrets-store,stream}/...
.femtocms/wrangler.json, .femtocms/.wrangler/cache/cf.json, local.json, .gitignore
```

wrangler maps bindings as `d1Databases: { DB: { id: database_id } }` and `r2Buckets: { MEDIA: { id: bucket_name } }`
(wrangler `d1DatabaseEntry` / `r2BucketEntry`). The runner passes the same values:
`resourcePersistencePath: <state>/v3`, `d1Databases: { DB: { id: d1Id } }`, `r2Buckets: { MEDIA: { id: "femtocms-local" } }`.

Result (miniflare 5.20261118.0-beta, port 8792, against state from cf 1.0.0 / miniflare 5.20261207.1 and wrangler 4.173.1 / miniflare 5.20261208.1):

```
ready after 0.61 s
GET /api/news           -> 200 {"items":[{"slug":"hello-wrangler",...}],"total":1}
GET /media/m_q05hd17rcz4q/tiny.png -> 200 image/png 208B, bytes identical (cmp)
```

The same sqlite file was used (no second D1 file appeared). No directory or id-hashing difference; no setting needed.
Reverse direction (question 2 below): today's `femtocms dev` (cf + wrangler) on a site created only by the runner
served its entry (`GET /api/news` listed "No cf at all").

### 2. Local migrations without cf

`serve.mjs` with `migrationsDir`: after `mf.ready`, `getD1Database("DB")`, then
`CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`
(the cf/wrangler definition), read applied names, and for each new `*.sql` file in order run one `db.batch()` with
the file's statements plus `INSERT INTO d1_migrations (name) VALUES (?)` (one atomic step per file). The bootstrap SQL
from `bootstrapSql()` runs the same way. Fresh site `site-b` with a new UUID, no cf involved:

```
[spike] ready at http://127.0.0.1:8793/ after 490 ms
[spike] applied migration 0001_init.sql
[spike] applied migration 0002_oauth.sql
[spike] migrations done after 614 ms
[spike] bootstrap SQL done after 619 ms
[{"id":1,"name":"0001_init.sql","applied_at":"2026-12-11 19:54:16"},{"id":2,"name":"0002_oauth.sql",...}]
```

The CLI then worked against it (`collections create --preset news`, `entries create ... --publish`). Afterwards cf on
the same state: `cf d1 migrations apply <id> --local --persist-to ...` printed `[]` (nothing to apply), and `d1 raw`
showed the same two rows. The cf-made table in site-a has the same columns (cf's DDL differs only in whitespace and
quoting). So the bookkeeping is interchangeable and a site can move between the two tools in either direction.

The real version also needs the read-only queries runDev does with cf today: the schema check (`sqlite_master`,
`settings.schema_version`) and the "is the saved key an active owner key" query. Each is one `db.prepare(...).all()`,
which replaces the `cf d1 raw` output parsing in `rowsOf`. The spike's SQL splitter is naive: no `BEGIN...END`
trigger bodies, and the current migrations have none. Either keep migration files free of triggers, which is
easy to test, or use the statement splitter wrangler uses.

### 3. The prebuilt Worker under miniflare: behaviour

Options equal to writeDevConfig: name `femtocms-local`, `scriptPath` = `bundledPaths().main`, `modules: true`,
compatibility date `2026-11-18`, flags `["nodejs_compat"]`, DB/MEDIA as above, `bindings: { SITE_NAME: "local" }`,
`host: "127.0.0.1"`, `port`. Checks on site-a at the saved port 8791, through the existing CLI with `--local` (the
local profile and key from `.femtocms/local.json`) and curl:

| Check | Result |
|---|---|
| `femtocms --local collections create --name posts ... --field title:text:required --field body:markdown` (admin key) | 201, collection created |
| `entries create posts ...` (draft), public `GET /api/posts` | draft hidden: `{"items":[],"total":0}` |
| `entries publish`, public `GET /api/posts` (no key) | 200, entry listed, markdown rendered `<p><strong>bold</strong> text</p>` |
| `media upload px.gif --alt pixel` | 201, width/height 1x1 detected |
| `GET /media/<id>/px.gif` | 200 `image/gif` 43 B, bytes identical, `cache-control: public, max-age=31536000, immutable` |
| `GET /api/media` (admin) | 200, listed |
| `GET /embed.js` | 200 `text/javascript` 13531 B |
| `femtocms --local preview posts <id>`, then GET the URL | 200 `text/html`, contains the draft title |
| `/.well-known/oauth-authorization-server`, `/oauth-protected-resource`, `/oauth-protected-resource/mcp` | 200 JSON, issuer `http://127.0.0.1:8791` |
| `/oauth/authorize` with an https client_id | 400 page "metadata document could not be loaded (HTTP 404)": the Worker's outbound fetch to example.com worked; this is the expected answer |
| `POST /mcp` without key | 401, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `POST /mcp` initialize | 200, `serverInfo {"name":"femtocms","version":"0.5.0"}` |
| `POST /mcp` tools/list | 27 tools |
| stop, start again | entries and media still there (`GET /api/posts` lists it, media 200) |

The same checks scripted (`q3.sh`) passed identically on the Vite route (below).

Startup, measured as time from launch to the first answer on `GET /`, on the same machine:

| Path | Time |
|---|---|
| today `femtocms dev`, first run (cf x2 + `npx wrangler@4` warm) | 5.48 s |
| today `femtocms dev`, existing site (5 cf calls + wrangler) | 5.44 s |
| one `cf d1 raw --local` call | 0.63-0.76 s (5 of them in a normal run, about 3.2 s) |
| `npx -y wrangler@4 dev` alone / `node wrangler.js dev` alone | 1.99 s / 0.85 s |
| miniflare runner, serve only (warm, node_modules) | 0.38-0.61 s |
| miniflare runner incl. migrations + bootstrap SQL | about 0.62 s (`migrations done after 614 ms`) |
| miniflare runner via `npx -y -p miniflare@5.20261208.1` (warm cache), incl. migrations | 0.72-0.98 s |

Shutdown: SIGTERM and SIGINT to the runner return in 0.04 s; its workerd child is gone and the port is free. Through
npx (`npx -> node runner -> workerd`), both SIGTERM and SIGINT sent to the npx process stopped everything: "npx exited,
no workerd left". As with wrangler, a SIGKILL of the runner leaves workerd orphaned and still serving (PPID 1, still
alive after 9 s). The existing stopOnSignal forwarding covers the normal case, so nothing changes there.

Log output: miniflare prints `[mf:info] Ready on http://127.0.0.1:8791` and one line per request
(`[mf:info] GET /api/news 200 OK (30ms)`). wrangler's banner, the "use cf" warning, the telemetry notice, the bindings
table and the Local Explorer route list all go away.

### 4. Delivery

Sizes (installed, darwin-arm64): workerd binary 150-160 MB, miniflare 12 MB, sharp + @img 19 MB. That is a 217 MB
npx install and 103 MB of tarballs in `_cacache`. For comparison, the npx install of wrangler@4 today is 281 MB.

- **(a) normal dependency.** Every `npx femtocms ...`, including deploy-only or `login` use, would download about 100 MB
  and install about 217 MB on first run. It also contradicts the package test "none of wrangler or the bundled-only
  libraries is a runtime dependency" and the three-dependency footprint. Rejected.
- **(b) optionalDependency.** npm installs optional dependencies by default, so this is just as heavy as (a). It only
  turns a failed install (an unsupported platform for workerd) into a soft failure. It brings no real benefit and
  makes "is it there?" handling necessary anyway. Rejected.
- **(c) on demand through npx (prototyped, works).** femtocms ships a small runner (`dist/cli/miniflare-runner.mjs`) and
  runs `npx -y -p miniflare@<pinned> node <runner> '<json>'`. npx puts `<cache>/_npx/<hash>/node_modules/.bin` first on
  PATH, so the runner finds `../miniflare/package.json` there and imports it through `createRequire`. ESM ignores
  NODE_PATH, so a plain `import "miniflare"` cannot work from the package folder. Measured with an empty, isolated npm
  cache: **cold 10.99 s** (registry only), warm 0.97 s for a full start that also applied the migrations. Signal
  forwarding through npx worked (see 3). The same `npxSpec()`, `min-release-age` hint and env override as today apply.
- **(d) variant seen while testing: cf@1 as the carrier.** cf 1.x depends on miniflare (`miniflare: ^5.20261207.0`).
  `npx -y -p cf@1 node <runner>` worked cold in 10.03 s (miniflare 5.20261208.1, hoisted next to cf). After that,
  `npx -y cf@1 --version` reused the same install in 1.25 s. One 237 MB download would then cover deploy (cf) and dev
  (miniflare), against cf + miniflare = about 450 MB with (c), or cf + wrangler = about 520 MB today. The catch: it
  relies on a transitive dependency that cf does not promise. A cf on PATH (here a vite-plus shim) gives no usable
  package folder either. Keep it as a fallback idea, not the plan.

Recommendation: (c), with miniflare pinned to an exact version (or at least `~`), because the constructor shape changed
inside 5.x (see Risks).

### 5. What changes for users

- **Files in the site folder:** `.femtocms/wrangler.json` goes away. So does `.femtocms/.wrangler/cache/cf.json`, as
  long as the runner sets `cf: false`. Without that option miniflare downloads `https://workers.cloudflare.com/cf.json`
  and writes `.wrangler/cache/cf.json` into its cwd (seen in the spike before the fix). The Worker never reads
  `request.cf`. `.femtocms/state/v3/...` stays as it is, so existing local sites keep working with no migration. An
  old `wrangler.json` left in `.femtocms` is harmless for miniflare. Dev can delete it, and the Vite plugin refuses to
  start when it is present (see below).
- **Log output:** shorter (see 3). The Local Explorer API (`/cdn-cgi/local/explorer/...`) that wrangler advertises to AI
  agents is no longer there unless the runner sets `unsafeLocalExplorer: true`. femtocms does not document it, so
  dropping it is fine.
- **Ports:** unchanged (127.0.0.1, saved port, default 8787). miniflare also opens internal loopback ports for workerd,
  as wrangler does. No inspector port unless asked.
- **Env overrides:** `FEMTOCMS_WRANGLER` disappears. A replacement such as `FEMTOCMS_MINIFLARE` (a path to an
  installed miniflare package, which the spike runner supports) would serve offline or `min-release-age` users. cf and
  `FEMTOCMS_CF` are no longer used by `dev` at all, only by deploy/upgrade/destroy.
- **Node:** miniflare 5.20261208.1 needs Node >= 22.19.0; femtocms already requires ^22.23 || ^24.22 || >= 26.12. No change.
- **Docs:** README "The first run downloads `wrangler`, and `cf` if it is not installed" becomes "downloads miniflare
  (the local Workers runtime)". In reference.md the "Which tools" bullet (`wrangler` 4.x, `FEMTOCMS_WRANGLER`) and the
  security line "The CLI sends `cf` and `wrangler` their arguments without a shell" change.
- **Behaviour:** the Worker, bindings and compatibility settings are the same, so nothing in the API changes.
  Stop-on-signal behaves as today.

### 6. Size of the real refactor

Changes (estimate: about 150-250 lines of production code changed, mostly deleted or moved, plus test rewrites):

- `cli/src/deploy/local.ts`: `writeDevConfig` is deleted, along with the `wrangler.json` comment wording on `stateDir`
  and `d1Id`. `stateDir` stays. Add a cleanup that removes an old `wrangler.json`.
- `cli/src/commands/deploy.ts`: `wranglerDevArgs` is deleted. `runDev` keeps its shape, but its cf calls (schema
  read, migrations apply, bootstrap `d1 raw`, key query) and the `wrangler` runner become one runner process: start
  miniflare, run the checks, migrate, bootstrap, then serve. `DevOpts.cf` and `DevOpts.wrangler` are replaced by one
  `local` starter dependency. The `dev` command no longer resolves cf or wrangler. The error text "wrangler dev
  exited..." is reworded.
- `cli/src/commands/deploy-local.ts`: `wranglerStarter` becomes `miniflareStarter`, with the same polling and stop
  logic, but it spawns the runner. `transfer()` calls `runDev({serve:false})` with a dummy wrangler today; that call
  goes away because the starter prepares and serves in one step. runDeploy's local `readSchemaState(opts.cf, ..., { local })`
  can use the runner's query mode, so deploy uses cf only for remote work.
- `cli/src/deploy/schema-check.ts`: `readSchemaState` and `queryRows` take a "query" function instead of a cf Runner
  plus scope. The remote path stays on cf.
- `cli/src/deploy/tools.ts`: the `"wrangler"` ToolName, the `TOOLS.wrangler` entry, the `FEMTOCMS_WRANGLER` handling and
  the wrangler cases in `commandLabel` / `npxFailureHint` go. A small `miniflareSpec()` reuses `npxSpec()` (and
  `FEMTOCMS_MINIFLARE`).
- New: `cli/src/local-runner.mjs` (or `.ts` built by tsup into `dist/cli/`), about 120 lines: load miniflare, construct
  it, migrations, bootstrap, queries, signals. It must ship in `files` (it already does if it lands under `dist`).
- Tests: `cli/test/deploy.test.ts` (64 wrangler mentions in the dev/transfer tests), `local.test.ts` (2) and
  `tools.test.ts` (13) need rewrites. Add an integration test that starts the runner against a temp state dir. It can
  use the repo's node_modules miniflare.

Dev-only tooling that still uses wrangler:

- `scripts/build-worker.mjs` bundles through `wrangler deploy --dry-run` only to get esbuild with the `Text` rule for
  `*.client.js`, then inlines those files itself. The bundle has no imports left, and `worker/src` has no `node:` imports.
  esbuild is already a devDependency, so a direct esbuild build (a tiny plugin that loads `/\.client\.js$/` as minified
  text, `format: esm`, `platform: neutral`/browser conditions) could replace wrangler here. Small change, but the
  output must be diffed against today's bundle and checked against workers conditions (`exports` resolution for hono,
  the MCP SDK and zod).
- `worker/vitest.config.ts` reads `worker/wrangler.jsonc` through `@cloudflare/vitest-plugin`. The plugin accepts
  miniflare options directly, so the config file could go. But `@cloudflare/vitest-plugin` 1.8.5 itself depends on
  `wrangler` 4.165.0, so wrangler stays in node_modules whatever we do. Dropping the explicit `wrangler` devDependency
  is cosmetic. `site-config.ts`'s comment and the test "compatibility date and flags match worker/wrangler.jsonc" would
  then compare against wherever the dev config lives.

## Vite plugin vs miniflare direct

Tried with vite 8.4.2 and @cloudflare/vite-plugin 2.0.3 (fetched from npm into a scratch tool folder). The plugin
reads `cloudflare.config.ts` from the Vite root, but its `config` option can supply the whole Worker config inline,
with `entrypoint` as a plain file path. `spike/vite/serve-vite.mjs` therefore runs Vite's `createServer({ configFile:
false, root: .femtocms, plugins: [cloudflare({ persistState: { path: "state" }, remoteBindings: false, inspectorPort:
false, types: { generate: false }, config: () => ({ worker: { entrypoint: dist/worker/index.js, env: { DB: {type:"d1",
id}, MEDIA: {type:"r2", name}, SITE_NAME: {type:"text", value} } } }) })] })`. With that, the user's folder needs no
`cloudflare.config.ts`, `vite.config` or `package.json`. Persistence resolves to `<root>/<path>/v3`, the same layout,
and the plugin maps D1 `id` and R2 `name` to the same miniflare ids. It read site-a's state (written by cf, wrangler and
the miniflare runner) with no change, and the `q3.sh` checks all passed (collection, draft hidden then published, media
upload/serve identical, embed.js, preview, three OAuth metadata 200s, /mcp 401 / initialize / 27 tools, restart kept
data).

Through `cf dev` itself it also works, but only with project files. `cf dev` refused `--local` and `--persist-to`
("not supported by cf dev"). With only a `cloudflare.config.ts` it stopped with "No Cloudflare dev server is installed
... Checked package.json. Install @cloudflare/vite-plugin@^2.0.0 vite". With `package.json` (devDependencies vite +
plugin), `node_modules` (vite, the plugin, and `cf` for the `cf/config` import) and a `vite.config.ts` setting
`persistState`, `cf dev` printed "Delegating to vite", "VITE v8.4.2 ready in 2047 ms", and the Worker answered after
2.78 s. That route would put four files and a 256 MB `node_modules` into the user's site folder.

| | miniflare direct (runner) | Vite + @cloudflare/vite-plugin (runner, inline config) | `cf dev` -> Vite |
|---|---|---|---|
| Wrangler needed | no | no | no |
| Reads state from `cf d1 migrations apply --local` / wrangler dev | yes (same `state/v3`, same ids) | yes (`persistState: {path}` -> same `state/v3`) | yes if `persistState` points at it; default is `.cloudflare/state` |
| Question-3 checks | all pass | all pass | Worker answered (spot check) |
| Serves the prebuilt bundle as is | yes, loaded as one ES module | runs it through Vite's dev module runner and transforms the 1.8 MB file on every start ("Sourcemap ... points to missing source files"); works, but it is Vite dev, not a prebuilt serve | same as Vite |
| Startup to first answer (warm) | 0.38-0.61 s (0.7-1.0 s via npx) | 1.63-2.04 s | 2.78 s |
| Stop on SIGTERM/SIGINT | 0.04 s, no workerd left | 0.04 s, no workerd left | cf exited, no workerd left |
| Files written into the site folder | none besides `.femtocms/state` (with `cf: false`) | `.femtocms/vite-cache/` (deps metadata), unless cacheDir is moved; refuses to start if `.femtocms/wrangler.json` exists ("The Cloudflare Vite plugin no longer reads Wrangler configuration files") | `cloudflare.config.ts`, `vite.config.ts`, `package.json`, `node_modules/` |
| Download | miniflare: 103 MB tarballs, 217 MB installed; cold npx 11.0 s | vite + plugin (+ miniflare, rolldown, lightningcss): 185 MB cache, 256 MB installed; cold `npm i` 14.6 s | same as Vite, plus local cf for `cf/config` |
| Delivery on demand | `npx -y -p miniflare@<pin> node runner` (tested) | `npx -y -p vite@8 -p @cloudflare/vite-plugin@2 node runner` (same PATH trick; not timed via npx) | a dependency install in the user's project |
| Moving parts / API surface | miniflare constructor (via `convertV4MiniflareOptions`), `getD1Database` | Vite server + plugin config schema + miniflare underneath; plugin assumes a source project (types generation, HMR, dep optimizer, watch) | cf's project detection + Vite + plugin |
| Migrations without cf | yes (`getD1Database`, prototyped) | not exposed by the plugin; would need miniflare anyway, or cf | cf |

Recommendation: **miniflare direct.** The Vite plugin is Cloudflare's recommended route for *source projects*. femtocms
ships a finished bundle and needs one Worker with two bindings on a fixed port. For that, the plugin adds Vite,
rolldown and a per-start transform of the bundle, plus about 40 MB and about 1.2 s, and it has no hook for applying
migrations. Underneath, it runs the same miniflare/workerd anyway. The `cf dev` route also writes project files into
the user's folder, which goes against "never into your project". It is worth revisiting only if femtocms ever wants
users to edit Worker source.

## Recommended design for the real change

1. **One local runner, fetched on demand.** Add `local-runner.mjs` to the package (built into `dist/cli/`). femtocms
   spawns `npx -y -p miniflare@<exact> node dist/cli/local-runner.mjs` (via the existing `npxSpec()`, no shell), or
   `node local-runner.mjs` with `FEMTOCMS_MINIFLARE=<path>` for offline use. The runner takes one JSON argument:
   `{ main, state, d1Id, port, migrationsDir, bootstrapSql, checks }`.
2. **The runner does all local database work** that cf does today: schema check, `d1_migrations` bookkeeping
   identical to cf/wrangler, bootstrap SQL, the owner-key query. It reports the results as one JSON line on stdout
   (or fails with a clear message), then serves. Modes: `serve` (dev), `prepare` (no serve: deploy's local schema
   check), and `serve` without migrations for deploy's transfer, or simply the same as dev.
3. **Miniflare options:** use `convertV4MiniflareOptions({...})` when exported (it is in both 5.x lines seen), with
   `host: "127.0.0.1"`, `port`, `resourcePersistencePath: <.femtocms>/state/v3`, `cf: false`, `logRequests: true`, and
   one worker: `name: "femtocms-local"`, **`rootPath: dirname(main)`**, `modules: true`, `scriptPath: main`,
   `compatibilityDate`/`compatibilityFlags` from site-config.ts, `d1Databases: { DB: { id: d1Id } }`,
   `r2Buckets: { MEDIA: { id: "femtocms-local" } }`, `bindings: { SITE_NAME: "local" }`. Handle SIGINT/SIGTERM/SIGHUP
   with `mf.dispose()`. Run the runner with `cwd: .femtocms`, as today.
4. **CLI changes** as listed in question 6: delete writeDevConfig, wranglerDevArgs, the wrangler ToolName and
   FEMTOCMS_WRANGLER. Replace wranglerStarter with a miniflare starter. `dev` stops resolving cf. Remove a stale
   `.femtocms/wrangler.json`.
5. **Pin and test:** an exact miniflare version, bumped deliberately. A test that the pinned version's workerd supports
   `COMPATIBILITY_DATE` (it must be on or before the workerd date). An integration test against the repo's miniflare.
6. Optional, separately: replace `wrangler deploy --dry-run` in build-worker.mjs with esbuild, and move the vitest
   bindings into miniflare options. Neither removes wrangler from node_modules (vitest-plugin depends on it).

## Risks and open questions

- **Startup pitfall (found and fixed):** without `rootPath`, a cwd that is not an ancestor of the script (every
  real user: the Worker sits in the npx cache, the cwd is `.femtocms`) fails at startup with
  `service core:user:femtocms-local: Uncaught Error: internal error`. The module name becomes a `../..` path. The spike
  first passed only because its cwd was the repo. Reproduced from a scratch cwd and fixed with
  `rootPath: dirname(main)`. Keep a test that runs from an unrelated cwd.
- **miniflare API churn:** in 5.20261118.0-beta, `new Miniflare({ workers: [{ name, scriptPath, ... }] })` is rejected
  (`Unrecognized keys ... expected object at workers[0].config`); the new shape nests under `config`. wrangler itself
  wraps every call in `convertV4MiniflareOptions`, which the runner uses too. miniflare's README says it is "a lower
  level API designed for tool creators" and its README examples are out of date. Mitigation: pin exactly, keep the
  runner tiny, and have one integration test.
- **State format drift:** this spike saw three miniflare versions read each other's state. A future miniflare could
  bump `v3`. cf and wrangler would move at the same time, and pinning keeps femtocms consistent with itself. When the
  pin is bumped, test against a state folder made by the old pin.
- **SQL splitting:** the spike splitter does not handle trigger bodies. Use a proper splitter, or test that migration
  files avoid them.
- **Orphans on SIGKILL:** as today, a SIGKILL of femtocms leaves workerd running on the port. Unchanged by this design.
  The runner could pass its PID and have a watchdog, but that is out of scope.
- **npx and `min-release-age`:** fetching `miniflare@<exact>` can hit ETARGET like cf@1. Pinning to a version older
  than the user's minimum age avoids it. Keep the existing hint text, adapted.
- **Windows/Linux:** not tested. workerd ships binaries for linux-64/arm64, darwin-64/arm64 and windows-64. The runner's
  PATH match accepts `\` separators, but this is untested on Windows.
- **Open:** whether deploy's local schema check should also move to the runner (recommended, so all local access goes
  through one engine) or stay on cf. Whether to expose `unsafeLocalExplorer`. Whether cf@1-as-carrier (variant d) is
  worth adopting to share one download with deploy. Today it relies on an undocumented transitive dependency.
