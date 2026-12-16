// The local runner (dist/cli/local-runner.js): the CLI starts it as its own Node process on the pinned miniflare
// (MINIFLARE_VERSION, fetched with npx). It does all local database work (schema check, migrations, the owner key) and
// serves the bundled Worker. Protocol: the RunnerConfig JSON on stdin; exactly one RunnerResult JSON line on stdout;
// every log line on stderr. Errors exit 1; a stop by signal or after the result line exits 0.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Miniflare } from "miniflare";
import { bootstrapSql, generateKey, hashKey } from "../../worker/src/core/key-format";
import { OWNER_ID } from "../../worker/src/core/roles";
import { type SchemaState, schemaState } from "../../worker/src/core/schema";
import { syncUniqueIndexesVia } from "../../worker/src/core/unique-index";
import { KEPT_PATH_PATTERNS } from "../../worker/src/site/paths";
import type { SiteRoutes } from "../../worker/src/site/routes";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from "./deploy/site-config";
import { splitSql } from "./deploy/split-sql";
import { scanSite, type ScanCollection } from "./site/scan";

export interface RunnerConfig {
  mode: "check" | "serve";
  main: string;
  wasm: string; // the md2html.wasm module main imports as "./md2html.wasm" (beside it)
  migrationsDir: string;
  state: string; // <.femtocms>/state; the runner persists to <state>/v3
  d1Id: string;
  port: number; // check mode ignores port and binds 127.0.0.1:0
  key: string; // serve: the owner key to keep if it is still an active owner key
  site?: string; // serve: a site folder (absolute) to serve as static assets, rendered by the Worker (`dev --site`)
  plan?: "free" | "paid"; // the Workers plan whose caps the local site uses (the PLAN binding); default "paid"
}
/** The site a serve run attached: the route table it built at start, and the problems a deploy would stop on. */
export interface RunnerSite { routes: SiteRoutes; problems: string[] }
export type RunnerResult =
  // check (collections: for a database this femtocms can read), or serve stopped by the schema check
  | { femtocmsLocal: 1; schema: SchemaState; version: string | null; collections?: ScanCollection[] }
  // serve, ready
  | { femtocmsLocal: 1; schema: "new" | "current" | "upgradable"; version: string | null; key: string; keyIsNew: boolean; site?: RunnerSite };

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>;

const NOT_FOUND =
  "miniflare was not found. femtocms dev runs it with npx; to use an installed copy, set FEMTOCMS_MINIFLARE to its package folder";
// The table cf uses for applied migrations, so local databases from femtocms before 0.6 keep their bookkeeping.
const D1_MIGRATIONS_TABLE =
  "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";
const ACTIVE_OWNER_KEY = "SELECT 1 FROM keys WHERE hash = ? AND user_id = ? AND revoked_at IS NULL";

const log = (line: string) => void process.stderr.write(`${line}\n`);
// stdout carries the one result line and nothing else. Anything else that writes there (a console.log in miniflare or a
// library it loads) goes to stderr instead; only writeResult reaches the real stdout.
const stdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
const writeResult = (result: RunnerResult) =>
  new Promise<void>((resolve) => stdoutWrite(`${JSON.stringify(result)}\n`, () => resolve()));

/**
 * The miniflare package folder: FEMTOCMS_MINIFLARE, else the install that `npx -p miniflare@<ver>` put first on PATH as
 * <cache>/_npx/<hash>/node_modules/.bin. ESM ignores NODE_PATH, so a plain `import "miniflare"` cannot find either.
 */
function miniflareFolder(): string | undefined {
  if (process.env.FEMTOCMS_MINIFLARE) return process.env.FEMTOCMS_MINIFLARE;
  for (const bin of (process.env.PATH ?? "").split(delimiter)) {
    if (!/[\\/]_npx[\\/][^\\/]+[\\/]node_modules[\\/]\.bin$/.test(bin)) continue;
    const folder = join(bin, "..", "miniflare");
    if (existsSync(join(folder, "package.json"))) return folder;
  }
  return undefined;
}

async function loadMiniflare(): Promise<typeof import("miniflare")> {
  const folder = miniflareFolder();
  if (!folder) {
    log(NOT_FOUND);
    process.exit(1);
  }
  return import(pathToFileURL(createRequire(join(folder, "package.json")).resolve(folder)).href);
}

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** One D1 batch: atomic, so a migration file and its d1_migrations row are applied together or not at all. */
async function runSql(db: D1, sql: string, ...extra: ReturnType<D1["prepare"]>[]): Promise<void> {
  await db.batch([...splitSql(sql).map((s) => db.prepare(s)), ...extra]);
}

async function readSchema(db: D1): Promise<{ schema: SchemaState; version: string | null }> {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results.map((r) => r.name);
  let version: string | null = null;
  if (tables.includes("settings")) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first<{ value: unknown }>();
    version = row?.value === undefined || row.value === null ? null : String(row.value);
  }
  return { schema: schemaState({ tables, version }), version };
}

async function migrate(db: D1, migrationsDir: string): Promise<void> {
  await db.prepare(D1_MIGRATIONS_TABLE).run();
  const applied = new Set((await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>()).results.map((r) => r.name));
  for (const name of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    if (applied.has(name)) continue;
    await runSql(db, readFileSync(join(migrationsDir, name), "utf8"), db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name));
    log(`Applied migration ${name}`);
  }
}

/** Makes the unique indexes match the collections' unique fields (a database from before they existed gets them here). */
async function indexUniqueFields(db: D1): Promise<void> {
  const ddl = await syncUniqueIndexesVia(
    async (sql) => (await db.prepare(sql).all<{ k: string; v: string }>()).results,
    async (statements) => void (await db.batch(statements.map((s) => db.prepare(s)))),
  );
  if (ddl.length > 0) log("Indexed unique fields");
}

/** Registers `key` (a no-op when it is there), and keeps it only if it is an active key of the owner; else issues a new one. */
async function ownerKey(db: D1, key: string): Promise<{ key: string; keyIsNew: boolean }> {
  await runSql(db, await bootstrapSql(key, new Date().toISOString()));
  if (await db.prepare(ACTIVE_OWNER_KEY).bind(await hashKey(key), OWNER_ID).first()) return { key, keyIsNew: false };
  const fresh = generateKey();
  await runSql(db, await bootstrapSql(fresh, new Date().toISOString()));
  return { key: fresh, keyIsNew: true };
}

/** The collections with their href (a version 3 database has no href column yet: href is null there). */
async function readCollections(db: D1): Promise<ScanCollection[]> {
  type Row = { name: string; kind: "list" | "single"; href?: string | null };
  let rows: Row[];
  try {
    rows = (await db.prepare("SELECT name, kind, href FROM collections WHERE deleted_at IS NULL ORDER BY name").all<Row>()).results;
  } catch {
    rows = (await db.prepare("SELECT name, kind FROM collections WHERE deleted_at IS NULL ORDER BY name").all<Row>()).results;
  }
  return rows.map((r) => ({ name: r.name, kind: r.kind, href: r.href ?? null }));
}

let mf: Miniflare | undefined;
let stopping = false;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const onSignal = () => void stop(0);

/**
 * miniflare's exit hook also listens for the stop signals and exits at once with 128 + the signal number, before dispose()
 * has finished. The runner stops on them itself; miniflare's "exit" listener stays as the last resort for workerd.
 */
function keepOwnSignalHandlers(): void {
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) if (listener !== onSignal) process.removeListener(signal, listener);
  }
}

/** Disposes miniflare (which stops workerd and frees the port), then exits. Runs once. */
async function stop(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await mf?.dispose();
  } finally {
    process.exit(code);
  }
}

async function main(): Promise<void> {
  const config = JSON.parse(await readStdin()) as RunnerConfig;
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = await loadMiniflare();
  class StderrLog extends Log {
    protected override log(message: string): void {
      log(message);
    }
    // The move to the site's port below is miniflare's second start, which it calls "Updated and ready"; for the person it
    // is the first time the site is ready.
    override logReady(message: string): void {
      super.logReady(message.replace(/^Updated and ready/, "Ready"));
    }
  }
  const serve = config.mode === "serve";
  // Setup (schema read, migrations, owner key) runs on a free port with no request log. The site's port is bound only for
  // a database this femtocms may serve, once it is migrated: nothing ever reaches the Worker on tables it does not know.
  // The site is attached only on the site's port, like the deployed Worker's assets (Build Output: workers/default/assets).
  type SiteOptions = { dir: string; routes: SiteRoutes; workerFirst: string[] };
  const options = (port: number, serving: boolean, site?: SiteOptions) =>
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port,
      resourcePersistencePath: join(config.state, "v3"), // where femtocms before 0.6 kept it (cf --local --persist-to <state>)
      // The Worker never reads request.cf; without this miniflare downloads cf.json into a cache folder under the cwd.
      cf: false,
      log: new StderrLog(serving ? LogLevel.INFO : LogLevel.WARN),
      logRequests: serving,
      // The Worker's console output (and workerd's own): miniflare's default sends levels below warn to stdout.
      handleStructuredLogs: ({ message }) => log(message),
      workers: [
        {
          name: "femtocms-local",
          // Module names are relative to modulesRoot (default: the cwd). A module outside the cwd would get a "../" name,
          // and workerd fails at startup with "Uncaught Error: internal error". The list names both modules: index.js and
          // the md2html.wasm it imports (miniflare rejects modulesRules next to an explicit list).
          modulesRoot: dirname(config.main),
          modules: [
            { type: "ESModule" as const, path: config.main },
            { type: "CompiledWasm" as const, path: config.wasm },
          ],
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: COMPATIBILITY_FLAGS,
          d1Databases: { DB: { id: config.d1Id } },
          r2Buckets: { MEDIA: { id: "femtocms-local" } },
          // SiteRoute is an interface (no index signature), so it does not pass as miniflare's Json type as it is.
          bindings: { SITE_NAME: "local", PLAN: config.plan ?? "paid", ...(site ? { SITE_ROUTES: site.routes as unknown as Record<string, string>[] } : {}) },
          ...(site
            ? {
              assets: {
                directory: site.dir,
                binding: "ASSETS",
                run_worker_first: [...KEPT_PATH_PATTERNS, ...site.workerFirst],
                routerConfig: { has_user_worker: true },
                assetConfig: { html_handling: "auto-trailing-slash" as const, not_found_handling: "404-page" as const },
              },
            }
            : {}),
        },
      ],
    });
  mf = new Miniflare(options(0, false));
  keepOwnSignalHandlers();
  await mf.ready;
  const db = await mf.getD1Database("DB");
  const { schema, version } = await readSchema(db);
  const readable = schema === "current" || schema === "upgradable";
  let result: RunnerResult = { femtocmsLocal: 1, schema, version, ...(!serve && readable ? { collections: await readCollections(db) } : {}) };
  if (serve && (schema === "new" || schema === "current" || schema === "upgradable")) {
    await migrate(db, config.migrationsDir);
    await indexUniqueFields(db);
    result = { femtocmsLocal: 1, schema, version, ...(await ownerKey(db, config.key)) };
    // The route table is built once, here: a changed href or a new article page needs a restart.
    let site: SiteOptions | undefined;
    if (config.site) {
      const scan = scanSite(config.site, await readCollections(db));
      for (const p of scan.problems) log(`Site: ${p}`);
      site = { dir: config.site, routes: scan.routes, workerFirst: scan.workerFirst };
      result = { ...result, site: { routes: scan.routes, problems: scan.problems } };
    }
    // setOptions restarts workerd on the site's port with the same state; it resolves once workerd listens there.
    await mf.setOptions(options(config.port, true, site));
    keepOwnSignalHandlers();
    if (stopping) return; // a stop signal during the move: dev must not print its summary after Ctrl-C
  }
  // Wait for the write: stdout to a pipe is asynchronous, and the check path exits right after.
  await writeResult(result);
  if (!("key" in result)) await stop(0); // check mode, or a database this femtocms must not touch: nothing was migrated
}

for (const signal of SIGNALS) process.on(signal, onSignal);
main().catch((e: unknown) => {
  // A stop signal during setup disposes miniflare under main, which then fails: that is the stop, not an error to show.
  if (stopping) return;
  log(e instanceof Error ? (e.stack ?? e.message) : String(e));
  void stop(1);
});
