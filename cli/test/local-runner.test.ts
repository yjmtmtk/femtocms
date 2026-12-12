import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY_RE, generateKey } from "../../worker/src/core/key-format";
import { COMPATIBILITY_DATE, MINIFLARE_VERSION, bundledPaths, packageRoot } from "../src/deploy/site-config";
import type { RunnerConfig, RunnerResult } from "../src/local-runner";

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
  const { main, migrationsDir } = bundledPaths();
  const serveConfig = (port: number, key: string): RunnerConfig => ({ mode: "serve", main, migrationsDir, state, d1Id, port, key });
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
    expect(readdirSync(run1.cwd)).toEqual([]);
  });

  it("SIGTERM stops the runner and frees the port", async () => {
    // For the next tests, while run 1 still serves: another user and a key of theirs.
    const taro = await api(port, "/api/users", K, { name: "taro", role: "editor" });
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

  it("a second serve reads the same state: current, version 4, nothing applied twice, same key", async () => {
    const run = startRunner(serveConfig(port, K));
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "current", version: "4", key: K, keyIsNew: false });
    const users = await api(port, "/api/users", K);
    expect(users.json.items.map((u: { name: string }) => u.name)).toContain("taro");
    expect(await stop(run)).toBe(0);
    expect(run.stderr()).not.toContain("Applied migration");
    const migrations = await withDb(state, d1Id, (db) => db.prepare("SELECT name FROM d1_migrations").all());
    expect(migrations.results).toEqual([{ name: "0001_init.sql" }, { name: "0002_v4.sql" }]);
  });

  it("a key that is not an active owner key is replaced", async () => {
    expect(K3).toMatch(KEY_RE);
    run4 = startRunner(serveConfig(port, K3));
    const result = await run4.result;
    expect(result).toMatchObject({ femtocmsLocal: 1, schema: "current", version: "4", keyIsNew: true });
    const key = (result as { key: string }).key;
    expect(key).toMatch(KEY_RE);
    expect(key).not.toBe(K3);
    expect(key).not.toBe(K);
    const me = await api(port, "/api/me", key);
    expect(me.json.user.id).toBe("u_owner");
  });

  it("check mode works while a server runs on the saved port", async () => {
    const check = startRunner({ ...serveConfig(port, K), mode: "check" });
    expect(await check.result).toEqual({ femtocmsLocal: 1, schema: "current", version: "4" });
    expect(await within(check.exited, 10_000, "the check")).toBe(0);
    expect((await fetch(url(port, "/"))).status).toBe(200);
    expect(await stop(run4)).toBe(0);
  });

  it("Worker logs go to stderr: stdout stays the one result line", async () => {
    // The real Worker only logs on an unexpected error, so a scratch Worker logs at every level on each request.
    const scratch = join(tempDir("femtocms-runner-logs-"), "worker.js");
    writeFileSync(
      scratch,
      'export default { fetch() { console.log("WORKER-LOG-LINE"); console.info("WORKER-INFO-LINE"); console.debug("WORKER-DEBUG-LINE"); ' +
        'console.warn("WORKER-WARN-LINE"); console.error("WORKER-ERROR-LINE"); return new Response("ok"); } };\n',
    );
    const logPort = await freePort();
    const run = startRunner({ mode: "serve", main: scratch, migrationsDir, state: join(tempDir("femtocms-runner-logs-"), "state"), d1Id, port: logPort, key: K });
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
    const sitePort = await freePort();
    const run = startRunner({ mode: "serve", main, migrationsDir, state: old, d1Id: oldId, port: sitePort, key: K });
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

  it("a 0.7.0 database (version 3) is upgraded in place: 0002 is applied, the content stays, version 4", async () => {
    // A schema 3 database exactly as 0.7.0 made it: the runner with only 0001_init.sql in its migrations folder.
    const oldMigrations = tempDir("femtocms-runner-v3-migrations-");
    writeFileSync(join(oldMigrations, "0001_init.sql"), readFileSync(join(migrationsDir, "0001_init.sql"), "utf8"));
    const v3 = join(tempDir("femtocms-runner-v3-"), "state");
    const v3Id = crypto.randomUUID();
    const first = startRunner({ mode: "serve", main, migrationsDir: oldMigrations, state: v3, d1Id: v3Id, port: await freePort(), key: K });
    expect(await first.result).toMatchObject({ femtocmsLocal: 1, schema: "new" });
    expect(await stop(first)).toBe(0);
    await withDb(v3, v3Id, (db) =>
      db.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_1', 'news', 'list', '[]', 'x', 'x')").run());

    const run = startRunner({ mode: "serve", main, migrationsDir, state: v3, d1Id: v3Id, port: await freePort(), key: K });
    expect(await run.result).toEqual({ femtocmsLocal: 1, schema: "upgradable", version: "3", key: K, keyIsNew: false });
    expect(await stop(run)).toBe(0);
    expect(run.stderr()).toContain("Applied migration 0002_v4.sql");
    expect(run.stderr()).not.toContain("Applied migration 0001_init.sql");
    const after = await withDb(v3, v3Id, async (db) => ({
      version: await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first(),
      news: await db.prepare("SELECT name, href FROM collections").all(),
    }));
    expect(after).toEqual({ version: { value: "4" }, news: expect.objectContaining({ results: [{ name: "news", href: null }] }) });
  });

  it("a stop signal during setup (migrating, the result is not written yet) exits 0 with no error on stderr", async () => {
    const fresh = join(tempDir("femtocms-runner-stop-"), "state");
    const run = startRunner({ mode: "serve", main, migrationsDir, state: fresh, d1Id: crypto.randomUUID(), port: await freePort(), key: K });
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
    const run = startRunner({ mode: "serve", main, migrationsDir, state: fresh, d1Id: crypto.randomUUID(), port, key: K });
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
