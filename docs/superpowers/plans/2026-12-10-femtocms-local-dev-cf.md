# Local-first dev and cf-based deploy — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `npx femtocms dev` runs femtocms locally with no Cloudflare account, `npx femtocms deploy` creates production with the `cf` CLI and moves the local content there, and the package no longer depends on wrangler.

**Architecture:** External tools are resolved at run time (an installed `cf` 1.x / `wrangler` 4.x, else `npx -y cf@1` / `npx -y wrangler@4`) and called through one injectable `Runner`, as 0.1.0 already does for wrangler. Production is deployed by writing a Build Output tree (`.cloudflare/output/v1/`) from the bundled `dist/worker/index.js` and running `cf deploy --prebuilt`. Local state lives in the project's `.femtocms/` folder; `cf … --local --persist-to .femtocms/state` prepares the D1 and `wrangler dev --persist-to .femtocms/state` serves it.

**Tech Stack:** TypeScript, commander, vitest, cf 1.x (spawned), wrangler 4.x (spawned, local only).

**Spec:** `docs/superpowers/specs/2026-12-10-femtocms-local-dev-cf-design.md` (Japanese). Read §3 for what was verified with cf 1.0.0 and §6 for each command's steps.

## Global Constraints

- Messages, comments and test names are English (decided 2026-11-27).
- Child processes are spawned with an argument array, never through a shell (SQL with quotes and `$` must reach cf verbatim).
- Tool choice: `cf` on PATH whose `--version` major is 1, else `npx -y cf@1`; `wrangler` on PATH whose major is 4, else `npx -y wrangler@4`. Env `FEMTOCMS_CF` / `FEMTOCMS_WRANGLER` (a command line split on whitespace) overrides both.
- Every remote cf call gets `CLOUDFLARE_ACCOUNT_ID=<account>` in its env and runs with `cwd` set to a femtocms-owned temp/build dir, so a user's `cloudflare.config.ts` or `.env` in their project can never redirect it.
- cf destructive commands in a non-interactive run print `Aborted.` and exit 0 unless `--force` is passed: always pass `--force` to `cf workers delete`, `cf d1 delete`, `cf r2 buckets delete`.
- D1 is addressed by UUID in every cf call (local too); a local D1 id is a random UUID stored in `.femtocms/`.
- Resource names stay as 0.1.0: Worker `<name>`, D1 `femtocms-<name>`, R2 `femtocms-<name>`; the saved `Profile` shape stays as 0.1.0 so sites made by 0.1.0 keep working.
- Ports: local server binds `127.0.0.1`, default port 8787.
- Baseline: 620 tests pass, typecheck clean, before Task 1.

## Review Focus

1. **Second deploy into a site that already has content** (another machine, `.femtocms/` deleted): must not copy local content. Tested in Task 7.
2. **`npx cf@1` refused by npm (`min-release-age`, ETARGET/notarget)**: the error must say how to install cf or set `FEMTOCMS_CF`. Tested in Task 1.
3. **A 0.1.0 site (profile made by wrangler-based init)**: `upgrade` and `destroy` must work with cf using the stored `d1Id`. Tested in Task 6.
4. **`.femtocms/state` deleted while `.femtocms/local.json` keeps the key**: `dev` must register the key again (idempotent), not leave a server that rejects its own key. Tested in Task 5.
5. **cf delete that "succeeds" without deleting** (missing `--force`): destroy must pass `--force`. Asserted in Task 6.

---

### Task 1: Tool resolution and runner

**Files:**
- Create: `cli/src/deploy/tools.ts`
- Delete: `cli/src/deploy/wrangler.ts` (move what survives into tools.ts)
- Test: `cli/test/tools.test.ts`; update imports in `cli/test/deploy.test.ts`

**Interfaces:**
- Produces:
  - `interface RunResult { code: number; stdout: string; stderr: string }` and `interface RunOptions { interactive?: boolean; cwd?: string; env?: Record<string, string> }` (unchanged from wrangler.ts)
  - `type Runner = (args: string[], opts?: RunOptions) => Promise<RunResult>`
  - `interface ToolSpec { command: string; args: string[] }`
  - `resolveTool(name: "cf" | "wrangler", deps?: { env?: NodeJS.ProcessEnv; probe?: (command: string) => Promise<string | undefined> }): Promise<ToolSpec>` — `probe` runs `<command> --version` and returns its output or undefined.
  - `toolRunner(spec: ToolSpec): Runner`
  - `npxFailureHint(r: RunResult, name: "cf" | "wrangler"): string | undefined`
  - kept from wrangler.ts: `extractJson`, `findWorkersDevUrl`, `isR2NotEnabled`, `outputTail`. Dropped: `parseDatabaseId`, `parseBucketNames`, `defaultRunner`.

- [ ] **Step 1: Write failing tests** in `cli/test/tools.test.ts`:
  - `resolveTool("cf", { probe: async () => "1.0.0", env: {} })` → `{ command: "cf", args: [] }`
  - probe output `"🍊☁️  cf · v0.15.0"` → npx form; probe `undefined` → npx form. The npx form is `{ command: <npx>, args: [...npxPrefix, "-y", "cf@1"] }`, so assert `args.slice(-2)` equals `["-y", "cf@1"]`.
  - `resolveTool("wrangler", { probe: async () => " ⛅️ wrangler 4.170.0" , env: {} })` → `{ command: "wrangler", args: [] }`; `"3.99.0"` → npx `wrangler@4`.
  - `env: { FEMTOCMS_CF: "node /x/cf.js" }` → `{ command: "node", args: ["/x/cf.js"] }` without calling probe.
  - `npxFailureHint({ code: 1, stdout: "", stderr: "npm error notarget No matching version found for cf@1 with a date before …" }, "cf")` contains `npm i -g cf@1` and `FEMTOCMS_CF`; for an unrelated error it returns `undefined`.
  - `toolRunner({ command: process.execPath, args: ["-e", "console.log(process.argv[1])"] })(["a'b $c"])` resolves `{ code: 0, stdout: "a'b $c\n" }` (no shell).
- [ ] **Step 2: Run** `npx vitest run cli/test/tools.test.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement `cli/src/deploy/tools.ts`.** Version = first `\d+\.\d+\.\d+` in the probe output. The npx command is `process.execPath` with `<dir of node>/node_modules/npm/bin/npx-cli.js` when that file exists (works on Windows without a shell), else plain `npx`. The probe spawns `<command> --version` without a shell and treats a spawn error as `undefined`. `toolRunner` keeps 0.1.0's runner behaviour: `NO_COLOR=1` for captured runs, stdin ignored, ANSI stripped, `interactive` inherits the terminal.
- [ ] **Step 4: Run** the new tests — expect PASS. Update `deploy.test.ts` imports so the suite compiles (its cf rewrite comes in Task 6).
- [ ] **Step 5: Commit** `feat(cli): resolve cf / wrangler at run time and run them without a shell`

### Task 2: Build Output writer

**Files:**
- Create: `cli/src/deploy/build-output.ts`
- Modify: `cli/src/deploy/site-config.ts` (keep `COMPATIBILITY_DATE`, `COMPATIBILITY_FLAGS`, `packageRoot`, `bundledPaths`; remove `writeSiteConfig`, `siteConfigPath`, `sitesDir` once Task 6 no longer uses them)
- Test: `cli/test/build-output.test.ts`

**Interfaces:**
- Consumes: `bundledPaths()`, `COMPATIBILITY_*` from site-config.ts; `VERSION` from `worker/src/version`.
- Produces: `writeBuildOutput(root: string, site: { workerName: string; d1Id: string; bucket: string; corsOrigins?: string; domain?: string }): void` — writes `root/.cloudflare/output/v1/`.

- [ ] **Step 1: Write failing tests:**
  - `config.json` equals `{ producer: { name: "femtocms", version: VERSION }, buildContext: { isPreview: false } }`.
  - `workers/default/worker.config.json` has `name`, `compatibilityDate: COMPATIBILITY_DATE`, `compatibilityFlags: COMPATIBILITY_FLAGS`, `env.DB = { type: "d1", id: "<d1Id>" }`, `env.MEDIA = { type: "r2", name: "<bucket>" }`, `env.SITE_NAME = { type: "text", value: "<workerName>" }`, `manifest = { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } }`.
  - `env.CORS_ORIGINS` is present only when `corsOrigins` is set; `domains: ["cms.example.com"]` only when `domain` is set.
  - `workers/default/bundle/index.js` is byte-identical to `bundledPaths().main`.
  - Writing twice into the same root leaves no stale files (the v1 directory is recreated).
  - If `cf` 1.x is on PATH (`resolveTool` gives `command: "cf"`), `cf deploy --prebuilt --dry-run` in `root` exits 0 and its output lists `env.DB`, `env.MEDIA` and `env.SITE_NAME`; otherwise the test is skipped (`it.skipIf`). This is the check that the hand-written tree matches cf's Build Output Specification.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `writeBuildOutput` (create directories, copy the bundle, write the two JSON files).
- [ ] **Step 4: Run** — expect PASS (including the dry-run test on a machine with cf 1.x).
- [ ] **Step 5: Commit** `feat(cli): write the Build Output tree that cf deploy --prebuilt reads`

### Task 3: Local project state

**Files:**
- Create: `cli/src/deploy/local.ts`
- Modify: `worker/src/core/key-format.ts` (`bootstrapSql` gains `opts?: { ifAbsent?: boolean }` → `INSERT OR IGNORE`; `api_keys.hash` is UNIQUE)
- Test: `cli/test/local.test.ts`, one case in the existing key-format test

**Interfaces:**
- Produces:
  - `const LOCAL_DIR = ".femtocms"`
  - `interface LocalState { version: 1; d1Id: string; key: string; port: number; production?: string; transferredAt?: string }`
  - `findLocalDir(cwd: string): string | undefined` — walks up like `femtocms.json`.
  - `ensureLocalDir(cwd: string): string` — creates `<cwd>/.femtocms/` with a `.gitignore` containing `*`.
  - `readLocalState(dir: string): LocalState | undefined`, `writeLocalState(dir: string, s: LocalState): void` (file `local.json`).
  - `localUrl(s: LocalState): string` → `http://127.0.0.1:<port>`.
  - `stateDir(dir: string): string` → `<dir>/state`.
  - `writeDevConfig(dir: string, s: LocalState): string` — writes `<dir>/wrangler.json` (name `femtocms-local`, `main` = absolute bundle path, `no_bundle: true`, compat date/flags, D1 `DB` with `database_name: "femtocms-local"` and `database_id: s.d1Id`, R2 `MEDIA` bucket `femtocms-local`, `vars.SITE_NAME: "local"`) and returns its path.

- [ ] **Step 1: Write failing tests** for each function, including: `findLocalDir` from a nested folder finds the parent's `.femtocms`; `.gitignore` is exactly `*\n`; a malformed `local.json` throws an error naming the file; `bootstrapSql(key, "local", now, { ifAbsent: true })` starts with `INSERT OR IGNORE INTO api_keys`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): .femtocms/ project folder for the local site`

### Task 4: Connection order with `.femtocms/` and `--local`

**Files:**
- Modify: `cli/src/config.ts` (`resolveProfile`), `cli/src/index.ts` (global `--local`), `cli/src/commands/admin.ts` (`clientFor`), `cli/src/commands/deploy.ts` (`profileNameOf`)
- Test: `cli/test/config.test.ts`

**Interfaces:**
- Consumes: `findLocalDir`, `readLocalState`, `localUrl` (Task 3).
- Produces: `resolveProfile(opts: { profile?: string; cwd: string; env: NodeJS.ProcessEnv; local?: boolean }): { name: string; profile: Profile }`. Order: env (`FEMTOCMS_URL`+`FEMTOCMS_KEY`) → `--profile` → `femtocms.json` → `.femtocms/` → `current`. In `.femtocms/`: `local` flag or no `production` → `{ name: "local", profile: { url: localUrl(s), key: s.key } }`; else the saved profile named by `production`.

- [ ] **Step 1: Write failing tests:** `.femtocms` without `production` → local URL and key; with `production: "shop"` → the `shop` profile; with `production` and `local: true` → local; `femtocms.json` beats `.femtocms`; `local: true` with no `.femtocms` throws `No local site here. Run femtocms dev first`; a `.femtocms` in a parent folder is found.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement**, and add the global option `--local` ("Use the local site started by femtocms dev in this folder") passed through `clientFor` and `profileNameOf`.
- [ ] **Step 4: Run** `npx vitest run cli` — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): a project's .femtocms/ picks the site; --local forces the local one`

### Task 5: `femtocms dev`

**Files:**
- Modify: `cli/src/commands/deploy.ts` (add `runDev` and the `dev` command)
- Test: `cli/test/deploy.test.ts` (new `describe("dev")`)

**Interfaces:**
- Consumes: Tasks 1, 3; `generateKey`, `bootstrapSql` (`ifAbsent`), `bundledPaths().migrationsDir`.
- Produces: `runDev(opts: { cwd: string; port?: number; cf: Runner; wrangler: Runner; log: (s: string) => void; serve?: boolean }): Promise<{ url: string; key: string; mcpUrl: string }>`. With `serve: false` it prepares everything and returns without starting the server (used by tests and by deploy in Task 7).

- [ ] **Step 1: Write failing tests** with `fakeRunner` for both runners:
  - First run in an empty folder: creates `.femtocms/` with `.gitignore`; calls `cf d1 migrations apply <uuid> --local --persist-to <dir>/state --dir <migrationsDir>` then `cf d1 raw <uuid> --local --persist-to <dir>/state --sql INSERT OR IGNORE…`; writes `local.json` with a UUID `d1Id`, an admin key matching `^fcms_admin_[0-9a-zA-Z]{32}$`, `port: 8787`; then (`serve` default) calls `wrangler dev --config <dir>/wrangler.json --persist-to <dir>/state --port 8787 --ip 127.0.0.1` with `interactive: true`.
  - Second run: same `d1Id` and key; migrations and the `INSERT OR IGNORE` run again (covers Review Focus 4).
  - `port: 9000` is saved and used.
  - A failing migration throws `Failed to apply local migrations (cf exit code 1)` and `local.json` is not written on a first run.
  - The summary printed through `log` contains the URL, the MCP URL, the key, the `claude mcp add` line and the two embed lines with `http://127.0.0.1:8787`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `runDev` and register `dev` (`--port <n>`). `--json` prints `{ url, key, mcpUrl }` on stdout before the server starts; progress goes to stderr. Wire the real runners with `toolRunner(await resolveTool(...))`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): femtocms dev runs the site locally without a Cloudflare account`

### Task 6: Move init / upgrade / destroy to cf

**Files:**
- Modify: `cli/src/commands/deploy.ts`, `cli/src/deploy/site-config.ts` (drop wrangler config writing)
- Test: `cli/test/deploy.test.ts` (rewrite the `happy` replies and existing init/upgrade/destroy cases for cf)

**Interfaces:**
- Consumes: Tasks 1, 2.
- Produces (signatures keep 0.1.0's names; `runner: WranglerRunner` becomes `cf: Runner`): `runInit(opts: InitOpts)`, `runUpgrade(opts)`, `runDestroy(opts)`; plus an internal `provision(...)` that Task 7 reuses: account → D1 → R2 → migrations → Worker → key → profile.
- cf commands (all with the account env and a femtocms-owned `cwd`):
  - login check: `cf auth whoami` → JSON `{ authenticated: boolean, accounts: [{ id, name }] }`. Not authenticated: with a terminal run `cf auth login` interactively, else throw `Not logged in to Cloudflare. Run: <cf command> auth login`.
  - D1: `cf d1 list` (JSON array of `{ uuid, name }`), create `cf d1 create --name femtocms-<name>`, then read the uuid from its JSON or the list.
  - R2: `cf r2 buckets list` (JSON `{ buckets: [{ name }] }`), create `cf r2 buckets create --name femtocms-<name>`; keep the R2-not-enabled wait loop.
  - migrations: `cf d1 migrations apply <d1Id> --dir <migrationsDir>`.
  - key: `cf d1 raw <d1Id> --sql <bootstrapSql>`.
  - deploy: write Build Output into a temp dir, then `cf deploy --prebuilt` with `cwd` = that dir; URL = `https://<domain>` or `findWorkersDevUrl(output)`.
  - destroy: `cf r2 buckets delete femtocms-<name> --force`, `cf workers delete <name> --force`, `cf d1 delete <d1Id> --force`.
- Order: init/deploy = D1 + R2 → migrations → Worker (the D1 id is known before deploying, so the Build Output binds D1 by id). upgrade = migrations → Worker (0.1.0 order).

- [ ] **Step 1: Rewrite the tests** to the cf commands above and keep every 0.1.0 behaviour test (key reuse, `--account`, `--domain`, CORS, R2-not-enabled loop, workers.dev URL missing, destroy `--confirm` mismatch, `emptySite` cases). Add:
  - destroy passes `--force` to all three deletes (Review Focus 5);
  - a profile saved by 0.1.0 (`site.d1Id` set, no other new fields) upgrades with `cf d1 migrations apply <that id>` and a Build Output whose `env.DB.id` is that id (Review Focus 3);
  - every cf call has `env.CLOUDFLARE_ACCOUNT_ID` and a `cwd` outside the user's cwd;
  - not logged in without a terminal throws the login message.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** Rewrite `ALREADY_GONE` / `BUCKET_NOT_EMPTY` patterns for cf's messages; keep them narrow (a bare "not found" may mean the wrong account). The exact cf texts are confirmed in Task 9. Remove leftover `sites/<name>/` directories from 0.1.0 when destroying.
- [ ] **Step 4: Run** `npx vitest run cli` — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): init, upgrade and destroy use cf instead of wrangler`

### Task 7: `femtocms deploy`

**Files:**
- Modify: `cli/src/commands/deploy.ts` (add `runDeploy`, `findLocalUrlFiles`, the `deploy` command)
- Test: `cli/test/deploy.test.ts` (new `describe("deploy")`)

**Interfaces:**
- Consumes: Tasks 3, 5, 6; `exportCmd`, `importCmd` from `cli/src/commands/admin.ts`; `FemtoClient`.
- Produces:
  - `runDeploy(opts: InitOpts & { cwd: string; startLocal: (dir: string, s: LocalState) => Promise<{ stop(): Promise<void> }> }): Promise<{ url: string; key: string; mcpUrl: string; transferred: boolean; localUrlFiles: string[] }>`
  - `findLocalUrlFiles(cwd: string, port: number): string[]` — relative paths of text files under `cwd` containing `127.0.0.1:<port>` or `localhost:<port>`; skips `node_modules`, `.git`, `.femtocms`, `dist`, and files over 1 MB; extensions `.html .htm .js .mjs .cjs .ts .jsx .tsx .vue .svelte .astro .md .json`.
  - `startLocal` default: spawn the wrangler runner's `dev` command in the background and poll `GET <localUrl>/` until it answers (timeout 60 s); `stop()` kills it.

- [ ] **Step 1: Write failing tests** (fake runners, fake `fetch`):
  - No `.femtocms/` → throws `No local site here. Run femtocms dev first, or femtocms init to create production directly`.
  - Production empty (`GET /api/collections` → `{ items: [] }`, `GET /api/media` → `{ items: [] }`, `GET /api/trash` → `{ items: [] }`) and local server already answering: exports from the local URL, imports into production with `mode: "merge"`, sets `transferred: true`, writes `transferredAt` and `production: <name>` into `local.json`, and does not call `startLocal`.
  - Local server not answering: calls `startLocal`, transfers, then `stop()`.
  - Production has a collection, media or anything in the trash → no export/import, `transferred: false`, and the log explains how to move content by hand (`femtocms export --local` and `femtocms import`) — Review Focus 1, even when `local.json` has no `transferredAt`.
  - `transferredAt` already set → no emptiness check and no transfer.
  - `config.current` is unchanged after deploy; the profile `<name>` is saved.
  - `findLocalUrlFiles`: finds `index.html` with `http://127.0.0.1:8787/embed.js`, ignores the same text inside `node_modules/` and `.femtocms/`.
  - The summary lists the files to update with the production URL and the new `claude mcp add` line.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** and register `deploy` with init's options (`--name`, `--account`, `--domain`, `--cors-origins`, `--json`). Never rewrite the user's files.
- [ ] **Step 4: Run** `npx vitest run cli` — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): femtocms deploy creates production with cf and moves local content once`

### Task 8: Package, MCP guidance and README

**Files:**
- Modify: `package.json`, `package-lock.json`, `worker/src/mcp/server.ts` (server instructions), `README.md`, `README.ja.md`, `cli/test/deploy.test.ts` (package checks)

- [ ] **Step 1: Write failing tests:** `package.json` `dependencies` contains none of `wrangler`, `hono`, `marked`, `@modelcontextprotocol/sdk`, `@cfworker/json-schema`, `zod` (they move to `devDependencies`; the CLI imports none of them); `engines.node` is `^22.23.0 || ^24.22.0 || >=26.12.0`; `version` is `0.2.0`; the MCP server instructions mention that production is deployed by a person with `femtocms deploy`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement**, run `npm install` to refresh the lock file, then rewrite both READMEs' quick start as `npx femtocms dev` → build the site → `npx femtocms deploy`. Cover: cf login is needed only for deploy; the `min-release-age` / `FEMTOCMS_CF` note; 0.1.0 sites move to cf with `upgrade`; `--local`.
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, `npm run build`, `npm pack --dry-run` — all pass. Install the packed tarball in a scratch folder and check that `node_modules` is under 20 MB.
- [ ] **Step 5: Commit** `chore: drop wrangler and bundled-only libraries from dependencies; 0.2.0 docs`

### Task 9: Local end-to-end check, then production check with approval

- [ ] **Step 1: Local.** In a scratch folder run `node <repo>/dist/cli/index.js dev`. Then check:
  - `GET /`, a collection and an entry through the CLI (no flags, so the `.femtocms` connection is used);
  - an MCP `tools/list` call;
  - `embed.js` on a small HTML page;
  - a media upload and download.

  Stop the server and run `dev` again: the data and the key must still be there.
- [ ] **Step 2: STOP and ask the owner** before touching Cloudflare. Ask which account to use, and say that everything will be deleted afterwards.
- [ ] **Step 3: Production** (after approval). Run these in order:
  1. `deploy --account <id>` from the scratch folder, then check that the local content arrived;
  2. `deploy` a second time: nothing is transferred;
  3. `upgrade`;
  4. `destroy --confirm <name>`;
  5. confirm with `cf d1 list`, `cf r2 buckets list` and the Worker URL that nothing remains.

  Record the exact cf output for each of these, and narrow the patterns from Task 6 to match it:
  - the deploy URL line;
  - the already-gone messages;
  - the bucket-not-empty message;
  - the R2-not-enabled message.
- [ ] **Step 4: Commit** any pattern fixes with tests: `fix(cli): match cf's real output`.
