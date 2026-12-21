import { type ChildProcess, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY_RE, generateKey, hashKey } from "../../worker/src/core/key-format";
import { splitSql } from "../src/deploy/split-sql";
import { COMPATIBILITY_DATE, MINIFLARE_VERSION, bundledPaths, packageRoot } from "../src/deploy/site-config";
import type { RunnerConfig, RunnerResult } from "../src/local-runner";
import { FemtoClient } from "../src/client";
import { entriesList, entriesStats } from "../src/commands/entries";
import { exportCmd } from "../src/commands/transfer";
import { keysCreate } from "../src/commands/keys";
import { runPhpCommand } from "../src/commands/php";
import { usersAdd, usersList, usersUpdate } from "../src/commands/users";
import { localUrl, type LocalState } from "../src/deploy/local";

// Integration tests: the runner bundled the way tsup ships it (miniflare external), started as its own Node process on
// the repo's pinned miniflare, against the prebuilt Worker (npm run build:worker) and real workerd processes.

const ROOT = packageRoot();
const temps: string[] = [];
const running = new Set<ChildProcess>();
let runnerFile: string;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A free port below every OS's ephemeral range (Linux starts at 32768, macOS at 49152). A test that watches a port for
 * the whole run of a runner uses it: other test files' listen(0) ports come from the ephemeral range, so none of their
 * servers can take this port in between and be mistaken for ours.
 */
async function quietPort(): Promise<number> {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 10000);
    const server = createServer();
    const ok = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (ok) {
      await new Promise((resolve) => server.close(resolve));
      return port;
    }
  }
}

/** True when something accepts a TCP connection on 127.0.0.1:port right now. */
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/** Tries the port every 10 ms until `done` settles; resolves true if it ever accepted a connection. */
async function everAccepted(port: number, done: Promise<unknown>): Promise<boolean> {
  let finished = false;
  void done.finally(() => (finished = true));
  let seen = false;
  while (!finished) {
    if (await accepts(port)) seen = true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return seen;
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface Run {
  child: ChildProcess;
  cwd: string;
  /** The first stdout line, parsed. Rejects when the runner closes stdout without one. */
  result: Promise<RunnerResult>;
  /** The exit code, once the process has exited and its output is read. */
  exited: Promise<number | null>;
  stdout(): string;
  stderr(): string;
}

/** Starts the runner from a fresh, empty cwd whose name has a space, with the config on stdin. */
function startRunner(config: RunnerConfig): Run {
  const cwd = tempDir("femtocms runner cwd-");
  const child = spawn(process.execPath, [runnerFile], {
    cwd,
    env: { ...process.env, FEMTOCMS_MINIFLARE: join(ROOT, "node_modules", "miniflare") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  running.add(child);
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (s: string) => (err += s));
  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      running.delete(child);
      resolve(code);
    });
  });
  const result = new Promise<RunnerResult>((resolve, reject) => {
    child.stdout!.on("data", (s: string) => {
      out += s;
      const end = out.indexOf("\n");
      if (end !== -1) resolve(JSON.parse(out.slice(0, end)) as RunnerResult);
    });
    child.on("close", (code) => reject(new Error(`the runner exited (code ${code}) without a result line. stderr:\n${err}`)));
  });
  result.catch(() => {}); // a test that only awaits `exited` must not see an unhandled rejection
  child.stdin!.end(JSON.stringify(config));
  return { child, cwd, result, exited, stdout: () => out, stderr: () => err };
}

async function stop(run: Run): Promise<number | null> {
  run.child.kill("SIGTERM");
  return within(run.exited, 10_000, "stopping the runner");
}

/** Opens the same local D1 database with the test's own miniflare and a one-line Worker, then closes it again. */
async function withDb<T>(state: string, d1Id: string, f: (db: D1Database) => Promise<T>): Promise<T> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      cf: false,
      resourcePersistencePath: join(state, "v3"),
      modules: true,
      script: "export default { fetch() { return new Response(null); } }",
      compatibilityDate: COMPATIBILITY_DATE,
      d1Databases: { DB: { id: d1Id } },
    }),
  );
  try {
    return await f((await mf.getD1Database("DB")) as unknown as D1Database);
  } finally {
    await mf.dispose();
  }
}

const D1_MIGRATIONS_TABLE =
  "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

/**
 * A database as an older femtocms left it: the named migrations applied as the runner applies them (each with its
 * d1_migrations row), and the owner with `key` in the users table of that version (a role). Today's runner cannot make it
 * itself: its owner key SQL writes the role table of database version 19.
 */
async function oldDatabase(state: string, d1Id: string, migrationsDir: string, names: string[], key: string): Promise<void> {
  await withDb(state, d1Id, async (db) => {
    await db.prepare(D1_MIGRATIONS_TABLE).run();
    for (const name of names) {
      await db.batch([
        ...splitSql(readFileSync(join(migrationsDir, name), "utf8")).map((sql) => db.prepare(sql)),
        db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
      ]);
    }
    const now = new Date().toISOString();
    await db.batch([
      db.prepare("INSERT INTO users (id, name, role, created_at) VALUES ('u_owner', 'owner', 'admin', ?)").bind(now),
      db.prepare("INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_owner', 'u_owner', ?, ?, ?)").bind(await hashKey(key), key.slice(0, 16), now),
    ]);
  });
}

const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;

async function api(port: number, path: string, key: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(url(port, path), {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  runnerFile = join(tempDir("femtocms-runner-build-"), "local-runner.js");
  await build({
    entryPoints: [join(ROOT, "cli", "src", "local-runner.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["miniflare"],
    outfile: runnerFile,
    logLevel: "silent",
  });
}, 60_000);

afterAll(async () => {
  // A failed test may leave a runner serving: stop it the normal way (SIGTERM disposes workerd), SIGKILL as a last resort.
  await Promise.all(
    [...running].map(async (child) => {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill("SIGTERM");
      try {
        await within(closed, 10_000, "stopping a leftover runner");
      } catch {
        child.kill("SIGKILL");
      }
    }),
  );
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe("local runner", { timeout: 60_000 }, () => {
  const state = join(tempDir("femtocms-runner-state-"), "state");
  const d1Id = crypto.randomUUID();
  const K = generateKey();
  const { main, wasm, migrationsDir } = bundledPaths();
  const serveConfig = (port: number, key: string): RunnerConfig => ({ mode: "serve", main, wasm, migrationsDir, state, d1Id, port, key });
  let port: number;
  let run1: Run;
  let K3: string;
  let run4: Run;

  it("serves the bundled Worker from an unrelated cwd, applies the migration and keeps the given key", async () => {
    port = await freePort();
    run1 = startRunner(serveConfig(port, K));
    // The site's port opens only after the migration: record what the runner had logged when it first accepted.
    let logAtFirstAccept: string | undefined;
    const watching = (async () => {
      while (logAtFirstAccept === undefined) {
        if (await accepts(port)) logAtFirstAccept = run1.stderr();
        else await new Promise((r) => setTimeout(r, 10));
      }
    })();
    expect(await run1.result).toEqual({ femtocmsLocal: 1, schema: "new", version: null, key: K, keyIsNew: false });
    await within(watching, 5_000, "the site's port to accept");
    expect(logAtFirstAccept).toContain("Applied migration 0001_init.sql");
    expect(run1.stderr()).toContain(`Ready on http://127.0.0.1:${port}`);
    expect(run1.stderr()).not.toContain("Updated and ready");
    const root = await fetch(url(port, "/"));
    expect(root.status).toBe(200);
    expect(((await root.json()) as { name: string }).name).toBe("femtocms");
    const me = await api(port, "/api/me", K);
    expect(me.status).toBe(200);
    expect(me.json.user.id).toBe("u_owner");
    // A config without a plan (as from runnerConfig's default) serves the Paid caps.
    expect(me.json).toMatchObject({ plan: "paid", caps: { list: 1000, batch: 1000 } });
    expect(readdirSync(run1.cwd)).toEqual([]);
  });

  it("renders Markdown with the bundled WASM module", async () => {
    expect(await api(port, "/api/collections", K, { name: "md", fields: [{ name: "body", type: "markdown" }] })).toMatchObject({ status: 201 });
    const created = await api(port, "/api/md", K, { data: { body: "1行目\n2行目" } });
    expect(created.status).toBe(201);
    const entry = await api(port, `/api/md/${created.json.id}?html=1`, K);
    expect(entry.status).toBe(200);
    expect(entry.json.html.body).toBe("<p>1行目<br>2行目</p>\n");
  });

  it("SIGTERM stops the runner and frees the port", async () => {
    // For the next tests, while run 1 still serves: another user and a key of theirs.
    const taro = await api(port, "/api/users", K, { name: "taro", roles: { "*": "editor" } });
    expect(taro.status).toBe(201);
    const key = await api(port, `/api/users/${taro.json.user.id}/keys`, K, {});
    expect(key.status).toBe(201);
    K3 = key.json.key;

    expect(await stop(run1)).toBe(0);
    await expect(fetch(url(port, "/"))).rejects.toThrow();
    expect(run1.stderr()).toContain("Applied migration 0001_init.sql");
    expect(run1.stdout().split("\n")).toHaveLength(2); // one line and its newline: nothing else on stdout
    expect(readdirSync(run1.cwd)).toEqual([]); // no .wrangler, no cf.json
  });

  it("a second serve reads the same state: current, version 20, nothing applied twice, same key", async () => {
    const run = startRunner({ ...serveConfig(port, K), plan: "free" });
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "current", version: "20", key: K, keyIsNew: false });
    expect((await api(port, "/api/me", K)).json).toMatchObject({ plan: "free", caps: { list: 100, batch: 25 } });
    const users = await api(port, "/api/users", K);
    expect(users.json.items.map((u: { name: string }) => u.name)).toContain("taro");
    expect(await stop(run)).toBe(0);
    expect(run.stderr()).not.toContain("Applied migration");
    const migrations = await withDb(state, d1Id, (db) => db.prepare("SELECT name FROM d1_migrations").all());
    expect(migrations.results).toEqual([{ name: "0001_init.sql" }, { name: "0002_v4.sql" }, { name: "0003_v5.sql" }, { name: "0004_v6.sql" }, { name: "0005_v7.sql" }, { name: "0006_v8.sql" }, { name: "0007_v9.sql" }, { name: "0008_v10.sql" }, { name: "0009_v11.sql" }, { name: "0010_v12.sql" }, { name: "0011_v13.sql" }, { name: "0012_v14.sql" }, { name: "0013_v15.sql" }, { name: "0014_v16.sql" }, { name: "0015_v17.sql" }, { name: "0016_v18.sql" }, { name: "0017_v19.sql" }, { name: "0018_v20.sql" }]);
  });

  it("a key that is not an active owner key is replaced", async () => {
    expect(K3).toMatch(KEY_RE);
    run4 = startRunner(serveConfig(port, K3));
    const result = await run4.result;
    expect(result).toMatchObject({ femtocmsLocal: 1, schema: "current", version: "20", keyIsNew: true });
    const key = (result as { key: string }).key;
    expect(key).toMatch(KEY_RE);
    expect(key).not.toBe(K3);
    expect(key).not.toBe(K);
    const me = await api(port, "/api/me", key);
    expect(me.json.user.id).toBe("u_owner");
  });

  it("check mode works while a server runs on the saved port", async () => {
    const check = startRunner({ ...serveConfig(port, K), mode: "check" });
    expect(await check.result).toEqual({ femtocmsLocal: 1, schema: "current", version: "20", collections: [{ name: "md", kind: "list", href: null }] });
    expect(await within(check.exited, 10_000, "the check")).toBe(0);
    expect((await fetch(url(port, "/"))).status).toBe(200);
    expect(await stop(run4)).toBe(0);
  });

  it("Worker logs go to stderr: stdout stays the one result line", async () => {
    // The real Worker only logs on an unexpected error, so a scratch Worker logs at every level on each request.
    const scratchDir = tempDir("femtocms-runner-logs-");
    const scratch = join(scratchDir, "worker.js");
    // The runner lists the WASM module beside the main module (their names are relative to the main module's folder).
    const scratchWasm = join(scratchDir, "md2html.wasm");
    copyFileSync(wasm, scratchWasm);
    writeFileSync(
      scratch,
      'export default { fetch() { console.log("WORKER-LOG-LINE"); console.info("WORKER-INFO-LINE"); console.debug("WORKER-DEBUG-LINE"); ' +
        'console.warn("WORKER-WARN-LINE"); console.error("WORKER-ERROR-LINE"); return new Response("ok"); } };\n',
    );
    const logPort = await freePort();
    const run = startRunner({ mode: "serve", main: scratch, wasm: scratchWasm, migrationsDir, state: join(tempDir("femtocms-runner-logs-"), "state"), d1Id, port: logPort, key: K });
    expect(await run.result).toMatchObject({ femtocmsLocal: 1, schema: "new" });
    expect(await (await fetch(url(logPort, "/"))).text()).toBe("ok");
    const lines = ["WORKER-LOG-LINE", "WORKER-INFO-LINE", "WORKER-WARN-LINE", "WORKER-ERROR-LINE"];
    // Worker logs reach the runner asynchronously, after the response.
    for (let i = 0; i < 50 && !lines.every((l) => run.stderr().includes(l)); i++) await new Promise((r) => setTimeout(r, 100));
    expect(await stop(run)).toBe(0);
    for (const line of lines) expect(run.stderr()).toContain(line);
    expect(run.stdout().split("\n")).toHaveLength(2);
  });

  it("a 0.5.0 database stops before any migration", async () => {
    const old = join(tempDir("femtocms-runner-old-"), "state");
    const oldId = crypto.randomUUID();
    await withDb(old, oldId, (db) =>
      db.batch([
        db.prepare("CREATE TABLE entries (id TEXT PRIMARY KEY)"),
        db.prepare("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
        db.prepare("INSERT INTO settings (key, value) VALUES ('schema_version', '2')"),
        db.prepare(D1_MIGRATIONS_TABLE),
        db.prepare("INSERT INTO d1_migrations (name) VALUES ('0001_init.sql'), ('0002_oauth.sql')"),
      ]),
    );
    const sitePort = await quietPort();
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state: old, d1Id: oldId, port: sitePort, key: K });
    const bound = everAccepted(sitePort, run.exited); // the new Worker must never serve the old tables, not even briefly
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "mismatch", version: "2" });
    expect(await within(run.exited, 10_000, "the stopped serve")).toBe(0);
    expect(await bound).toBe(false);
    expect(run.stderr()).not.toMatch(/ready on/i);
    const after = await withDb(old, oldId, async (db) => ({
      migrations: (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all()).results,
      oauth: (await db.prepare("SELECT name FROM sqlite_master WHERE name = 'oauth_codes'").all()).results,
    }));
    expect(after).toEqual({ migrations: [{ name: "0001_init.sql" }, { name: "0002_oauth.sql" }], oauth: [] });
  });

  it("a 0.7.0 database (version 3) is upgraded in place: 0002 to 0018 are applied, the content stays, version 20", async () => {
    // A schema 3 database as 0.7.0 made it: only 0001_init.sql applied, and its owner.
    const v3 = join(tempDir("femtocms-runner-v3-"), "state");
    const v3Id = crypto.randomUUID();
    await oldDatabase(v3, v3Id, migrationsDir, ["0001_init.sql"], K);
    await withDb(v3, v3Id, (db) =>
      db.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_1', 'news', 'list', '[]', 'x', 'x')").run());

    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state: v3, d1Id: v3Id, port: await freePort(), key: K });
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "upgradable", version: "3", key: K, keyIsNew: false });
    expect(await stop(run)).toBe(0);
    expect(run.stderr()).toContain("Applied migration 0002_v4.sql");
    expect(run.stderr()).toContain("Applied migration 0003_v5.sql");
    expect(run.stderr()).toContain("Applied migration 0004_v6.sql");
    expect(run.stderr()).toContain("Applied migration 0005_v7.sql");
    expect(run.stderr()).toContain("Applied migration 0006_v8.sql");
    expect(run.stderr()).toContain("Applied migration 0007_v9.sql");
    expect(run.stderr()).toContain("Applied migration 0008_v10.sql");
    expect(run.stderr()).toContain("Applied migration 0009_v11.sql");
    expect(run.stderr()).toContain("Applied migration 0010_v12.sql");
    expect(run.stderr()).toContain("Applied migration 0011_v13.sql");
    expect(run.stderr()).toContain("Applied migration 0012_v14.sql");
    expect(run.stderr()).toContain("Applied migration 0013_v15.sql");
    expect(run.stderr()).toContain("Applied migration 0014_v16.sql");
    expect(run.stderr()).toContain("Applied migration 0015_v17.sql");
    expect(run.stderr()).toContain("Applied migration 0016_v18.sql");
    expect(run.stderr()).toContain("Applied migration 0017_v19.sql");
    expect(run.stderr()).toContain("Applied migration 0018_v20.sql");
    expect(run.stderr()).not.toContain("Applied migration 0001_init.sql");
    const after = await withDb(v3, v3Id, async (db) => ({
      version: await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first(),
      news: await db.prepare("SELECT name, href FROM collections").all(),
    }));
    expect(after).toEqual({ version: { value: "20" }, news: expect.objectContaining({ results: [{ name: "news", href: null }] }) });
  });

  it("dev upgrades a version 6 database and indexes its unique fields", async () => {
    // A schema 6 database as 0.14.x made it: every migration before 0005 applied, and its owner.
    const v6 = join(tempDir("femtocms-runner-v6-"), "state");
    const v6Id = crypto.randomUUID();
    await oldDatabase(v6, v6Id, migrationsDir, readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f < "0005").sort(), K);
    await withDb(v6, v6Id, (db) =>
      db.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_1', 'products', 'list', ?, 'x', 'x')")
        .bind('[{"name":"sku","type":"text","unique":true}]').run());

    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state: v6, d1Id: v6Id, port: await freePort(), key: K });
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "upgradable", version: "6", key: K, keyIsNew: false });
    expect(await stop(run)).toBe(0);
    expect(run.stderr()).toContain("Applied migration 0005_v7.sql");
    expect(run.stderr()).toContain("Indexed fields");
    const after = await withDb(v6, v6Id, async (db) => ({
      version: await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first(),
      index: (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries_unique_%'").all()).results,
    }));
    expect(after).toEqual({ version: { value: "20" }, index: [{ name: "entries_unique_sku" }] });

    // The next start has nothing left to index.
    const again = startRunner({ mode: "serve", main, wasm, migrationsDir, state: v6, d1Id: v6Id, port: await freePort(), key: K });
    expect(await again.result).toMatchObject({ femtocmsLocal: 1, schema: "current", version: "20" });
    expect(await stop(again)).toBe(0);
    expect(again.stderr()).not.toContain("Indexed fields");
  });

  it("a stop signal during setup (migrating, the result is not written yet) exits 0 with no error on stderr", async () => {
    const fresh = join(tempDir("femtocms-runner-stop-"), "state");
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state: fresh, d1Id: crypto.randomUUID(), port: await freePort(), key: K });
    // The runner logs each migration it applies; the owner key, the move to the site's port and the result come after it.
    run.child.stderr!.on("data", (s: string) => {
      if (s.includes("Applied migration")) run.child.kill("SIGTERM");
    });
    expect(await within(run.exited, 30_000, "the runner stopped during setup")).toBe(0);
    expect(run.stderr()).not.toMatch(/Error|\n\s+at /);
  });

  it("a stop signal during the move to the site's port exits 0 and writes no result line", async () => {
    const port = await freePort();
    const fresh = join(tempDir("femtocms-runner-move-"), "state");
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state: fresh, d1Id: crypto.randomUUID(), port, key: K });
    // The site's port is bound only by the move (setOptions), which resolves a moment after workerd listens there. Signal as
    // soon as the port answers: the stop lands while setOptions is still pending, so the result line must never be written.
    let signalled = false;
    const poll = (async () => {
      while (!signalled) {
        if (await accepts(port)) {
          signalled = true;
          run.child.kill("SIGTERM");
        } else await new Promise((r) => setTimeout(r, 1));
      }
    })();
    const code = await within(run.exited, 30_000, "the runner stopped during the move");
    signalled = true;
    await poll;
    expect(code).toBe(0);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).not.toMatch(/Error|\n\s+at /);
  });
});

describe("local runner with a site folder (dev --site, real static assets)", { timeout: 60_000 }, () => {
  const state = join(tempDir("femtocms-runner-site-state-"), "state");
  const d1Id = crypto.randomUUID();
  const K = generateKey();
  const { main, wasm, migrationsDir } = bundledPaths();
  const site = tempDir("femtocms runner site-");
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(site, rel)), { recursive: true });
    writeFileSync(join(site, rel), text);
  };
  write("index.html", `<!DOCTYPE html><html><head><title>Home</title></head><body><div data-femtocms="news" data-fields="title"></div></body></html>`);
  write("news.html", `<!DOCTYPE html><html><head><title>News</title></head><body><div data-femtocms-entry="news" data-document-title data-empty="Not found"></div></body></html>`);
  write("plain.html", "<p>plain</p>");
  write("css/site.css", "h1{color:red}");
  write("404.html", "<p>Lost</p>");
  const config = (port: number): RunnerConfig => ({ mode: "serve", main, wasm, migrationsDir, state, d1Id, port, key: K, site });
  let port: number;

  it("reads the collections at start: none yet, so no routes; the site is served and GET /api says so", async () => {
    port = await freePort();
    const run = startRunner(config(port));
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "new", version: null, key: K, keyIsNew: false, site: { routes: [], problems: [] } });
    const info = await fetch(url(port, "/api"));
    expect(((await info.json()) as { siteServing: boolean }).siteServing).toBe(true);
    expect(await (await fetch(url(port, "/plain"))).text()).toBe("<p>plain</p>");
    const css = await fetch(url(port, "/css/site.css"));
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    expect(await css.text()).toBe("h1{color:red}");
    expect(await api(port, "/api/collections", K, { name: "news", href: "https://cafe.test/news/{slug}", fields: [{ name: "title", type: "text", required: true }] })).toMatchObject({ status: 201 });
    expect(await api(port, "/api/news", K, { data: { title: "Hello <b>dev</b>" }, slug: "hello", status: "published" })).toMatchObject({ status: 201 });
    expect(await stop(run)).toBe(0);
  });

  it("a restart builds the route table; pages are rendered, path-style articles work, unknown paths get 404.html", async () => {
    const run = startRunner(config(port));
    const result = await run.result;
    expect(result).toMatchObject({ site: { routes: [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }], problems: [] } });
    const home = await (await fetch(url(port, "/"))).text();
    expect(home).toContain("data-femtocms-rendered");
    expect(home).toContain("Hello &lt;b&gt;dev&lt;/b&gt;");
    const article = await fetch(url(port, "/news/hello"));
    expect(article.status).toBe(200);
    const html = await article.text();
    expect(html).toContain("<title>Hello &lt;b&gt;dev&lt;/b&gt; | News</title>");
    // The canonical names the href's origin (production), not the local server; it is a tag, never a navigation.
    expect(html).toContain(`<link rel="canonical" href="https://cafe.test/news/hello">`);
    // The article page at its own path, with no key, is not a page of its own.
    expect((await fetch(url(port, "/news"))).status).toBe(404);
    const missing = await fetch(url(port, "/news/nope"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Not found");
    const lost = await fetch(url(port, "/nope/deeper"));
    expect(lost.status).toBe(404);
    expect(await lost.text()).toContain("<p>Lost</p>");
    // Clean URLs: /news.html redirects to /news, which is the rendered page.
    const redirect = await fetch(url(port, "/news.html?slug=hello"), { redirect: "manual" });
    expect([307, 308]).toContain(redirect.status);
    expect(redirect.headers.get("location")).toMatch(/^\/news\?slug=hello$|\/news\?slug=hello$/);
    const query = await (await fetch(url(port, "/news?slug=hello"))).text();
    expect(query).toContain(`<link rel="canonical" href="https://cafe.test/news/hello">`);
    // The kept paths still belong to femtocms.
    expect((await fetch(url(port, "/embed.js"))).headers.get("content-type")).toMatch(/javascript/);
    // A file edited while dev runs is served fresh (a new file needs a restart: miniflare lists the files at start).
    write("plain.html", "<p>edited</p>");
    expect(await (await fetch(url(port, "/plain"))).text()).toBe("<p>edited</p>");
    expect(await stop(run)).toBe(0);
  });

  it("problems are logged and served around (the deploy is where they stop)", async () => {
    write("embed.js", "// a site file under a kept path");
    const run = startRunner(config(port));
    const result = (await run.result) as { site: { problems: string[] } };
    expect(result.site.problems).toHaveLength(1);
    expect(run.stderr()).toContain("Site: embed.js:");
    expect(await (await fetch(url(port, "/embed.js"))).text()).toContain("femtocms");
    expect(await stop(run)).toBe(0);
    rmSync(join(site, "embed.js"));
  });

  it("a list page and the article page inside the article URLs' folder (news/index.html, news/item.html beside /news/*)", async () => {
    // miniflare checks run_worker_first like Cloudflare does: "/news/" and "/news/item" beside "/news/*" stopped dev here.
    renameSync(join(site, "news.html"), join(site, "news-article.html.keep"));
    write("news/item.html", `<!DOCTYPE html><html><head><title>News</title></head><body><div data-femtocms-entry="news" data-document-title data-empty="Not found"></div></body></html>`);
    write("news/index.html", `<!DOCTYPE html><html><head><title>All news</title></head><body><div data-femtocms="news" data-fields="title"></div></body></html>`);
    try {
      const run = startRunner(config(port));
      expect(await run.result).toMatchObject({ site: { routes: [{ pattern: "/news/{slug}", page: "news/item.html" }], problems: [] } });
      const list = await fetch(url(port, "/news/"));
      expect(list.status).toBe(200);
      const html = await list.text();
      expect(html).toContain("<title>All news</title>");
      expect(html).toContain("data-femtocms-rendered");
      expect(html).toContain("Hello &lt;b&gt;dev&lt;/b&gt;");
      // /news is the static assets' redirect to /news/ (auto-trailing-slash).
      const bare = await fetch(url(port, "/news"), { redirect: "manual" });
      expect([307, 308]).toContain(bare.status);
      expect(bare.headers.get("location")).toMatch(/(^|\/\/[^/]+)\/news\/$/);
      const article = await fetch(url(port, "/news/hello"));
      expect(article.status).toBe(200);
      expect(await article.text()).toContain("<title>Hello &lt;b&gt;dev&lt;/b&gt; | News</title>");
      expect(await stop(run)).toBe(0);
    } finally {
      rmSync(join(site, "news"), { recursive: true });
      renameSync(join(site, "news-article.html.keep"), join(site, "news.html"));
    }
  });
});

// deploy (local to cf) exports through a client on localUrl: a private file's URL in the export must be on that same
// origin, or exportCmd would refuse to send the key and the first deploy with a private file would fail.
describe("local runner: the deploy's export of a private file", { timeout: 60_000 }, () => {
  it("downloads a private file with the key from the local runner's own origin", async () => {
    const state = join(tempDir("femtocms-runner-private-state-"), "state");
    const K = generateKey();
    const { main, wasm, migrationsDir } = bundledPaths();
    const port = await freePort();
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state, d1Id: crypto.randomUUID(), port, key: K });
    try {
      await run.result;
      const created = await api(port, "/api/collections", K, { name: "applications", public: false, fields: [{ name: "cv", type: "file" }] });
      expect(created.status).toBe(201);
      const bytes = new TextEncoder().encode("%PDF-1.4\nprivate\n%%EOF\n");
      const up = await fetch(url(port, "/api/media?filename=cv.pdf&private=applications"), {
        method: "POST", headers: { authorization: `Bearer ${K}`, "content-type": "application/pdf" }, body: bytes,
      });
      expect(up.status).toBe(201);
      const { id } = (await up.json()) as { id: string };
      const base = localUrl({ port } as LocalState);
      const out = join(tempDir("femtocms-runner-export-"), "export");
      const exported = await exportCmd(new FemtoClient({ url: base, key: K }), { out });
      expect(exported.media).toBe(1);
      const data = JSON.parse(readFileSync(join(out, "data.json"), "utf8")) as { media: { id: string; url: string; private: string }[] };
      expect(data.media[0]).toMatchObject({ id, private: "applications" });
      expect(new URL(data.media[0]!.url).origin).toBe(new URL(base).origin);
      expect((await fetch(data.media[0]!.url)).status).toBe(404); // without the key it stays closed
      expect(new Uint8Array(readFileSync(join(out, "media", `${id}-cv.pdf`)))).toEqual(bytes);
    } finally {
      expect(await stop(run)).toBe(0);
    }
  });
});

describe("local runner: the commands that set up users, against the Worker", { timeout: 60_000 }, () => {
  it("users add and update, a delegate's invitation and users list, and the php render user", async () => {
    const state = join(tempDir("femtocms-runner-users-state-"), "state");
    const K = generateKey();
    const { main, wasm, migrationsDir } = bundledPaths();
    const port = await freePort();
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state, d1Id: crypto.randomUUID(), port, key: K });
    try {
      await run.result;
      const base = localUrl({ port } as LocalState);
      const owner = new FemtoClient({ url: base, key: K });
      for (const name of ["news", "column"]) {
        expect((await api(port, "/api/collections", K, { name, fields: [{ name: "title", type: "text" }] })).status).toBe(201);
      }
      // A delegate, added with the short form and --can-invite.
      const added = await usersAdd(owner, "dee", "reader,news=editor,column=contributor", true);
      expect(added).toMatchObject({ restored: false, user: { name: "dee", roles: { "*": "reader", column: "contributor", news: "editor" }, canInvite: true, invitedBy: null } });
      const deeKey = (await api(port, `/api/users/${added.user.id}/keys`, K, {})).json.key as string;
      const dee = new FemtoClient({ url: base, key: deeKey });
      // The delegate invites within their roles; the handover note names the table.
      const hana = await usersAdd(dee, "hana", "news=contributor");
      expect(hana.user).toMatchObject({ roles: { news: "contributor" }, canInvite: false, invitedBy: added.user.id });
      const invited = (await keysCreate(dee, "hana", { invite: true })) as { invitation: string };
      expect(invited.invitation.split("\n")[0]).toContain("as hana (contributor in news)");
      // users list: the owner sees everyone; the delegate their invitees, with their keys counted.
      const all = await usersList(owner);
      expect(all.items.map((u) => [u.name, u.invitedBy, u.activeKeys !== null])).toEqual(
        expect.arrayContaining([["hana", added.user.id, true], ["dee", null, true], ["owner", null, true]]),
      );
      const mine = await usersList(dee);
      expect(mine.items.map((u) => [u.name, u.activeKeys])).toEqual([["hana", 1]]);
      // Narrowing the delegate names the invitee now wider; independence and canInvite in one call.
      const narrowed = await usersUpdate(owner, "dee", { roles: "reader,column=contributor" });
      expect(narrowed).toMatchObject({ user: { roles: { "*": "reader", column: "contributor" } }, widerInvitees: ["hana"] });
      const freed = await usersUpdate(owner, "hana", { independent: true, canInvite: true, name: "hanako" });
      expect(freed.user).toMatchObject({ name: "hanako", invitedBy: null, canInvite: true });
      // The former delegate gets the server's refusal, not "not found"; an unknown name is the server's 404.
      await expect(keysCreate(dee, "hanako", { invite: true })).rejects.toMatchObject({ status: 403, message: "You manage only the users you invited" });
      await expect(keysCreate(dee, "ghost", { invite: true })).rejects.toMatchObject({ status: 404, message: 'User "ghost" not found' });
      expect((await usersUpdate(owner, "hanako", { canInvite: false })).user.canInvite).toBe(false);

      // femtocms php: the render user is a reader everywhere; another table is refused with the new command.
      const profile = { url: base, key: K };
      const first = await runPhpCommand({ target: { name: "production", profile }, dir: tempDir("femtocms-runner-php-"), client: owner });
      expect(first.key?.user).toBe("site-render");
      const render = (await usersList(owner)).items.find((u) => u.name === "site-render")!;
      expect(render.roles).toEqual({ "*": "reader" });
      const again = await runPhpCommand({ target: { name: "production", profile }, dir: tempDir("femtocms-runner-php-"), client: owner });
      expect(again.key?.user).toBe("site-render");
      await usersUpdate(owner, "site-render", { roles: "reader,news=editor" });
      await expect(runPhpCommand({ target: { name: "production", profile }, dir: tempDir("femtocms-runner-php-"), client: owner })).rejects.toThrow(
        "change it with femtocms users update site-render --roles reader, then run this again",
      );
    } finally {
      expect(await stop(run)).toBe(0);
    }
  });
});

describe("local runner: status=draft with a reader key, against the Worker", { timeout: 60_000 }, () => {
  it("entries list and entries stats --status draft are refused with the server's 403 and hint; the default list works", async () => {
    const state = join(tempDir("femtocms-runner-status-state-"), "state");
    const K = generateKey();
    const { main, wasm, migrationsDir } = bundledPaths();
    const port = await freePort();
    const run = startRunner({ mode: "serve", main, wasm, migrationsDir, state, d1Id: crypto.randomUUID(), port, key: K });
    try {
      await run.result;
      const base = localUrl({ port } as LocalState);
      const owner = new FemtoClient({ url: base, key: K });
      expect((await api(port, "/api/collections", K, { name: "news", fields: [{ name: "n", type: "number" }] })).status).toBe(201);
      expect((await api(port, "/api/news", K, { data: { n: 1 }, status: "published" })).status).toBe(201);
      const added = await usersAdd(owner, "rita", "reader");
      const key = (await api(port, `/api/users/${added.user.id}/keys`, K, {})).json.key as string;
      const rita = new FemtoClient({ url: base, key });
      const message = 'Drafts are not visible to you in "news", so status=draft cannot be used';
      const hint = 'Your role in "news" is reader: you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "news".';
      await expect(entriesList(rita, "news", { status: "draft" })).rejects.toMatchObject({ status: 403, code: "forbidden", message, hint });
      await expect(entriesStats(rita, "news", "n", { status: "draft" })).rejects.toMatchObject({ status: 403, message, hint });
      expect((await entriesList(rita, "news", {}) as { items: unknown[] }).items).toHaveLength(1);
      expect((await entriesList(owner, "news", { status: "draft" }) as { items: unknown[] }).items).toHaveLength(0);
    } finally {
      expect(await stop(run)).toBe(0);
    }
  });
});

describe("the pinned miniflare", () => {
  it("MINIFLARE_VERSION is the exact devDependency and the installed copy, and its workerd supports COMPATIBILITY_DATE", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.devDependencies.miniflare).toBe(MINIFLARE_VERSION);
    const installed = JSON.parse(readFileSync(join(ROOT, "node_modules", "miniflare", "package.json"), "utf8"));
    expect(installed.version).toBe(MINIFLARE_VERSION);
    const require = createRequire(import.meta.url);
    const workerd = createRequire(require.resolve("miniflare/package.json"))("workerd") as { compatibilityDate: string };
    expect(workerd.compatibilityDate >= COMPATIBILITY_DATE, `workerd ${workerd.compatibilityDate}`).toBe(true);
  });
});
