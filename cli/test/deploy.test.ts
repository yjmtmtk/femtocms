import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configPath, loadConfig, saveConfig, type Profile } from "../src/config";
import { buildProgram } from "../src/index";
import { provision, runDestroy, runUpgrade } from "../src/deploy/production";
import { runDev } from "../src/deploy/dev";
import { actionNeededLines, notesBetween } from "../src/deploy/upgrade-notes";
import { VERSION } from "../../worker/src/version";
import { deploySummaryLines, runDeploy } from "../src/deploy/run-deploy";
import { LOCAL_DIR, ensureLocalDir, readLocalState, writeLocalState, type LocalState } from "../src/deploy/local";
import { StoppedBeforeReady, type LocalStarter } from "../src/deploy/local-server";
import type { RunnerConfig, RunnerResult } from "../src/local-runner";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths, packageRoot } from "../src/deploy/site-config";
import { hashKey } from "../../worker/src/core/key-format";
import { INDEX_STATE_SQL } from "../../worker/src/core/indexes";
import { findWorkersDevUrl, type RunResult, type Runner } from "../src/deploy/tools";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr });

type Reply = RunResult | RunResult[];
interface Call {
  args: string[]; interactive?: boolean; env?: Record<string, string>; cwd?: string;
  /** worker.config.json of the Build Output under the call's cwd, as it was when the call was made (undefined if none). */
  buildAtCall?: Record<string, unknown>;
}

function readBuildAt(cwd: string | undefined): Record<string, unknown> | undefined {
  if (!cwd) return undefined;
  try {
    return JSON.parse(readFileSync(join(cwd, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** What a database holds, for the schema check: its table names and `settings.schema_version` (absent when null), the
 *  webhook setting, and whether `settings.site_attached` records a site ("unreadable": cf prints something else). */
interface Schema {
  tables: string[]; version?: string | null; webhookUrl?: string | null; siteAttached?: boolean | "unreadable"; uniqueState?: string[][];
}
const CURRENT_DB: Schema = { tables: ["collections", "entries", "settings", "users", "keys"], version: "18" };
/** A 0.3.x database: it has `entries` and a `settings(key, value)` table, but no `schema_version` row in it. */
const OLD_DB: Schema = { tables: ["collections", "entries", "api_keys", "media", "settings"] };
const SCHEMA_SQL = /sqlite_master|schema_version|webhook_url|site_attached/;
/** The read-only queries the fake answers from the database description. */
const isSchemaRead = (sql: string) => SCHEMA_SQL.test(sql) && sql.startsWith("SELECT");

/** What `cf d1 raw` prints: a JSON array with one result per statement. */
const rawAnswer = (columns: string[], rows: string[][]) => JSON.stringify([{ success: true, results: { columns, rows }, meta: { changes: 0 } }], null, 2);

function answerSchema(sql: string, schema: Schema): RunResult {
  if (sql === INDEX_STATE_SQL) return ok(rawAnswer(["k", "v"], schema.uniqueState ?? []));
  if (sql.includes("sqlite_master")) return ok(rawAnswer(["name"], schema.tables.map((t) => [t])));
  if (sql.includes("webhook_url")) return ok(rawAnswer(["value"], schema.webhookUrl == null ? [] : [[schema.webhookUrl]]));
  if (sql.includes("site_attached")) return schema.siteAttached === "unreadable" ? ok("Error: something else") : ok(rawAnswer(["value"], schema.siteAttached ? [["1"]] : []));
  return ok(rawAnswer(["value"], schema.version == null ? [] : [[schema.version]]));
}

/**
 * Replies are chosen by the longest key that prefixes the space-joined args. An array is consumed one reply per call (the last one repeats).
 * The read-only queries of the schema check are answered from `schema.remote` (production; a new database with no tables
 * unless given) and are recorded in `calls` like any other call.
 */
function fakeRunner(replies: Record<string, Reply>, schema: { remote?: Schema } = {}) {
  const calls: Call[] = [];
  const used = new Map<string, number>();
  const run: Runner = async (args, opts) => {
    calls.push({
      args, interactive: opts?.interactive, env: opts?.env, cwd: opts?.cwd, buildAtCall: readBuildAt(opts?.cwd),
    });
    const sql = args[0] === "d1" && args[1] === "raw" ? args[args.indexOf("--sql") + 1] : undefined;
    if (sql !== undefined && isSchemaRead(sql)) {
      return answerSchema(sql, schema.remote ?? { tables: [] });
    }
    const joined = args.join(" ");
    const key = Object.keys(replies).filter((k) => joined.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`unexpected cf call: ${joined}`);
    const reply = replies[key]!;
    if (!Array.isArray(reply)) return reply;
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    return reply[Math.min(n, reply.length - 1)]!;
  };
  // names / has / find leave the schema reads out, so they describe what the command did; `reads` lists those.
  const sqlOf = (c: Call) => (c.args[0] === "d1" && c.args[1] === "raw" ? c.args[c.args.indexOf("--sql") + 1] ?? "" : "");
  const isRead = (c: Call) => isSchemaRead(sqlOf(c));
  const acts = () => calls.filter((c) => !isRead(c));
  const joined = () => acts().map((c) => c.args.join(" "));
  return {
    run, calls,
    names: () => acts().map((c) => c.args.slice(0, 2).join(" ")),
    has: (prefix: string) => joined().some((a) => a.startsWith(prefix)),
    find: (prefix: string) => acts().find((c) => c.args.join(" ").startsWith(prefix)),
    /** The schema reads: "local" or "remote", with the d1 id. */
    reads: () => calls.filter(isRead).map((c) => `${c.args.includes("--local") ? "local" : "remote"} ${c.args[2]}`),
    /** The SQL of the writes that record whether a site is attached. */
    siteWrites: () => acts().map(sqlOf).filter((q) => q.includes("site_attached")),
    /** Every call in order, schema reads shown as "read local|remote". */
    order: () => calls.map((c) => (isRead(c) ? `read ${c.args.includes("--local") ? "local" : "remote"}` : c.args.slice(0, 3).join(" "))),
  };
}

const whoami = (accounts: { id: string; name?: string }[], authenticated = true) => ok(JSON.stringify({ authenticated, accounts }));
const buckets = (...names: string[]) => ok(JSON.stringify({ buckets: names.map((name) => ({ name, creation_date: "2026-11-26T00:00:00.000Z" })) }));

const happy = (extra: Record<string, Reply> = {}): Record<string, Reply> => ({
  "auth whoami": whoami([{ id: "acc1", name: "me" }]),
  "d1 list": ok("[]"),
  "d1 create --name femtocms-femtocms": ok(JSON.stringify({ uuid: "db-123", name: "femtocms-femtocms", created_at: "2026-12-10T00:00:00Z" })),
  "r2 buckets list": buckets(),
  "r2 buckets create --name femtocms-femtocms": ok(JSON.stringify({ name: "femtocms-femtocms" })),
  "d1 migrations apply": ok(),
  "deploy --prebuilt": ok("Deployed femtocms\n  https://femtocms.me.workers.dev\nCurrent Version ID: 1"),
  "d1 raw": ok(),
  // Workers Free (no workers_paid subscription)
  "accounts subscriptions get": ok("[]"),
  ...extra,
});

let tmp: string;
let savedXdg: string | undefined;
beforeEach(() => {
  // No real network from this file: anything that does not get a fake fetch sees an unreachable host, except GET /api,
  // where the Worker just deployed answers its version at once (provision and upgrade wait for it).
  vi.stubGlobal("fetch", async (input: URL | string) => {
    if (new URL(String(input)).pathname === "/api") return Response.json({ name: "femtocms", version: VERSION });
    throw new TypeError("fetch failed");
  });
  tmp = mkdtempSync(join(tmpdir(), "femtocms-deploy-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(tmp, { recursive: true, force: true });
});

const KEY = "fcms_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
/** The site record that provision saves in the profile. */
const SITE = { workerName: "femtocms", d1Id: "db-123", bucket: "femtocms-femtocms", accountId: "acc1" };

function seedProfile(profile: Partial<Profile> = {}, name = "femtocms") {
  saveConfig({ current: name, profiles: { [name]: { url: "https://femtocms.me.workers.dev", key: KEY, site: SITE, ...profile } } });
}

/** A fetch that answers every call with the given status (200: GET /api/me is the owner, or `as`) and records every call. */
function fakeFetch(status = 200, kind: "femtocms" | "host" | "network" = "femtocms", as = "u_owner") {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fn = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (kind === "network") throw new TypeError("fetch failed");
    if (status === 200) return Response.json({ user: { id: as, name: as === "u_owner" ? "owner" : "someone", role: "admin" }, items: [] });
    // "host": the platform's own page (a deleted Worker's workers.dev URL), not a femtocms JSON error
    if (kind === "host") return new Response("There is nothing here yet.", { status, headers: { "content-type": "text/html" } });
    return Response.json({ error: { code: "unauthorized", message: "no" } }, { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const deployOf = (r: ReturnType<typeof fakeRunner>) => r.find("deploy --prebuilt")!.buildAtCall!;

describe("provision", () => {
  it("a fresh deploy creates the D1 database and R2 bucket, then migrates, deploys and inserts the key, in that order", async () => {
    const r = fakeRunner(happy());
    const out = await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(out.mcpUrl).toBe("https://femtocms.me.workers.dev/mcp");
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    const done = r.order();
    const order = ["auth whoami", "d1 create", "read remote", "r2 buckets create", "d1 migrations apply", "deploy --prebuilt", "d1 raw"]
      .map((p) => done.findIndex((c) => c.startsWith(p)));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("a first deploy registers no Cron Trigger; a redeploy of a site with a webhook set keeps the minute schedule", async () => {
    const fresh = fakeRunner(happy());
    await provision({ name: "femtocms", cf: fresh.run, log: () => {} });
    expect(fresh.order().indexOf("read remote", fresh.order().indexOf("d1 migrations apply"))).toBeGreaterThan(-1); // read after migrations
    expect(deployOf(fresh)).not.toHaveProperty("triggers");
    const again = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])), "r2 buckets list": buckets("femtocms-femtocms") }),
      { remote: { ...CURRENT_DB, webhookUrl: "https://hooks.example.com/x" } });
    await provision({ name: "femtocms", cf: again.run, log: () => {}, fetch: fakeFetch(200).fn });
    expect(deployOf(again)).toMatchObject({ triggers: [{ type: "scheduled", schedule: "* * * * *" }] });
  });

  it("deploy stops on an outdated production database before applying migrations", async () => {
    const r = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])) }), { remote: OLD_DB });
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/femtocms --profile femtocms destroy --confirm femtocms, then femtocms deploy --name femtocms/);
    expect(r.has("d1 migrations apply")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(false);
    expect(loadConfig().profiles).toEqual({});
  });

  it("uses the cf commands: create by --name, migrations by D1 id with the bundled folder, deploy --prebuilt, the key with d1 raw --sql as one argument", async () => {
    const r = fakeRunner(happy());
    const out = await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expect(r.find("d1 create")!.args).toEqual(["d1", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("r2 buckets create")!.args).toEqual(["r2", "buckets", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("d1 migrations")!.args).toEqual(["d1", "migrations", "apply", "db-123", "--dir", bundledPaths().migrationsDir]);
    expect(r.find("deploy")!.args).toEqual(["deploy", "--prebuilt"]);
    const raw = r.find("d1 raw")!.args;
    expect(raw.slice(0, 4)).toEqual(["d1", "raw", "db-123", "--sql"]);
    expect(raw).toHaveLength(5);
    expect(raw[4]).toMatch(/^INSERT INTO users \(id, name, role, created_at\) SELECT 'u_owner', 'owner', 'admin', .*; INSERT OR IGNORE INTO keys \(id, user_id, hash, prefix, created_at\) VALUES \('k_/);
    expect(raw[4]).not.toContain(out.key); // only the hash and the prefix are stored
  });

  it("deploys a Build Output that binds D1 by the id it just created, the R2 bucket and SITE_NAME", async () => {
    const r = fakeRunner(happy());
    await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expect(deployOf(r)).toMatchObject({
      name: "femtocms",
      compatibilityDate: COMPATIBILITY_DATE,
      env: {
        DB: { type: "d1", id: "db-123" },
        MEDIA: { type: "r2", name: "femtocms-femtocms" },
        SITE_NAME: { type: "text", value: "femtocms" },
      },
    });
    expect(deployOf(r)).not.toHaveProperty("domains");
    expect(deployOf(r).env).not.toHaveProperty("CORS_ORIGINS");
  });

  it("saves the profile (url, key, site) without making it current", async () => {
    saveConfig({ current: "other", profiles: { other: { url: "https://other.test", key: KEY } } });
    const out = await provision({ name: "femtocms", cf: fakeRunner(happy()).run, log: () => {} });
    expect(loadConfig()).toEqual({
      current: "other",
      profiles: { other: { url: "https://other.test", key: KEY }, femtocms: { url: out.url, key: out.key, site: { ...SITE, plan: "free" } } },
    });
    expect(out.keyIsNew).toBe(true);
    expect(out.site).toEqual({ ...SITE, plan: "free" });
    expect(out.mcpUrl).toBe(`${out.url}/mcp`);
  });

  it("a second run reuses the existing D1 database and R2 bucket and the saved key that is still the owner's", async () => {
    seedProfile();
    const r = fakeRunner(happy({
      // cf may follow the array with a result_info line
      "d1 list": ok(`${JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])}\n{"result_info":{"page":1,"per_page":20,"count":1,"total_count":1}}`),
      "r2 buckets list": buckets("femtocms-femtocms"),
    }));
    const f = fakeFetch(200);
    const out = await provision({ name: "femtocms", cf: r.run, log: () => {}, fetch: f.fn });
    expect(out.key).toBe(KEY);
    expect(r.has("d1 create")).toBe(false);
    expect(r.has("r2 buckets create")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(r.has("d1 migrations apply db-123")).toBe(true);
    // GET /api (the version, for the notes) before anything changes, GET /api again after the upload (the new Worker
    // answers), then the key check.
    expect(f.calls).toEqual([
      { method: "GET", url: "https://femtocms.me.workers.dev/api" }, { method: "GET", url: "https://femtocms.me.workers.dev/api" },
      { method: "GET", url: "https://femtocms.me.workers.dev/api/me" },
    ]);
    expect(out.keyIsNew).toBe(false);
  });

  it("a database or bucket whose name only contains ours is not reused", async () => {
    const r = fakeRunner(happy({
      "d1 list": ok(JSON.stringify([{ uuid: "db-other", name: "femtocms-femtocms-old" }])),
      "r2 buckets list": buckets("femtocms-femtocms-old"),
    }));
    await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expect(r.has("d1 create")).toBe(true);
    expect(r.has("r2 buckets create")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-123");
  });

  it("a saved key whose /api/me is not u_owner (a member's key) is not reused: a new owner key is registered and saved to the profile", async () => {
    seedProfile();
    const r = fakeRunner(happy());
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: fakeFetch(200, "femtocms", "u_abc123def456").fn });
    expect(out.key).not.toBe(KEY);
    expect(out.keyIsNew).toBe(true);
    expect(r.find("d1 raw")!.args[4]).toMatch(/SELECT 'u_owner', 'owner', 'admin'/);
    expect(loadConfig().profiles.femtocms!.key).toBe(out.key);
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("when the saved key gets 401, it is not used: a new key is created and inserted (the old key is not printed)", async () => {
    seedProfile();
    const r = fakeRunner(happy());
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: fakeFetch(401).fn });
    expect(out.key).not.toBe(KEY);
    expect(r.has("d1 raw")).toBe(true);
    expect(logs.join("\n")).not.toContain(KEY);
    expect(loadConfig().profiles.femtocms!.key).toBe(out.key);
  });

  it("when R2 is not enabled, stops with the dashboard URL, even at a terminal, and never waits or retries", async () => {
    const r = fakeRunner(happy({ "r2 buckets list": [bad("Error: Please enable R2 through the Cloudflare Dashboard. [code: 10042]"), buckets()] }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {}, terminal: true })).rejects.toThrow(
      "R2 is not enabled on this Cloudflare account. Enable it at https://dash.cloudflare.com/acc1/r2/overview " +
        "(it works within the free tier, but Cloudflare may ask you to add a payment method), then run the command again",
    );
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets list")).toHaveLength(1);
    expect(r.has("deploy --prebuilt")).toBe(false);
  });

  it("R2-not-enabled is detected from error code 10042 alone, and other errors still fail with their own message", async () => {
    const r1 = fakeRunner(happy({ "r2 buckets list": bad("[code: 10042]") }));
    await expect(provision({ name: "femtocms", cf: r1.run, log: () => {} })).rejects.toThrow(/R2 is not enabled/);

    const r2 = fakeRunner(happy({ "r2 buckets list": bad("network down") }));
    const err = await provision({ name: "femtocms", cf: r2.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/network down/);
    expect(err?.message).not.toContain("R2 is not enabled");
  });

  it("when R2 is not enabled at create time, stops with the URL the same way", async () => {
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad("[code: 10042]") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {}, terminal: true })).rejects.toThrow(
      /R2 is not enabled.*https:\/\/dash\.cloudflare\.com\/acc1\/r2\/overview/s,
    );
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets create")).toHaveLength(1);
  });

  it("when not logged in and a terminal is there, runs cf auth login (interactive) and checks again", async () => {
    const r = fakeRunner(happy({
      "auth whoami": [whoami([], false), whoami([{ id: "acc1", name: "me" }])],
      "auth login": ok(),
    }));
    await provision({ name: "femtocms", cf: r.run, log: () => {}, terminal: true });
    expect(r.find("auth login")!.interactive).toBe(true);
    expect(r.calls.filter((c) => c.args.join(" ") === "auth whoami")).toHaveLength(2);
  });

  it("when not logged in without a terminal, stops with the login command and touches nothing", async () => {
    for (const reply of [whoami([], false), bad("You are not logged in. Run cf auth login")]) {
      const r = fakeRunner(happy({ "auth whoami": reply }));
      await expect(provision({ name: "femtocms", cf: r.run, log: () => {} }))
        .rejects.toThrow("Not logged in to Cloudflare. Run: cf auth login");
      expect(r.names()).toEqual(["auth whoami"]);
    }
    const r = fakeRunner(happy({ "auth whoami": whoami([], false) }));
    await expect(provision({ name: "femtocms", cf: r.run, cfCommand: "npx cf@1", terminal: false, log: () => {} }))
      .rejects.toThrow("Not logged in to Cloudflare. Run: npx cf@1 auth login");
  });

  it("a whoami that fails for another reason is reported as a failure, not as a missing login", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("getaddrinfo ENOTFOUND api.cloudflare.com") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/cf exit code 1[\s\S]*ENOTFOUND/);
  });

  it("adds the npx hint when cf could not be fetched", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("npm error notarget No matching version found for cf@1") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/npm i -g cf@1/);
  });

  it("with several accounts and no decider, stops and says to pass --account, listing the accounts, before creating anything (with or without a terminal)", async () => {
    for (const terminal of [false, true]) {
      const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
      await expect(provision({ name: "femtocms", cf: r.run, log: () => {}, terminal })).rejects.toThrow(
        /^Several Cloudflare accounts are available\. Pass --account <id> \(or set CLOUDFLARE_ACCOUNT_ID\)\.\n  acc1  one\n  acc2  two$/,
      );
      expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
    }
  });

  it("a repeat run with several accounts uses the saved site's account without asking, even without a terminal", async () => {
    seedProfile({ site: { ...SITE, accountId: "acc2" } });
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await provision({ name: "femtocms", cf: r.run, log: () => {}, fetch: fakeFetch(401).fn });
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("a saved account that this login cannot use is not taken: the command stops with the list, even at a terminal", async () => {
    seedProfile({ site: { ...SITE, accountId: "gone" } });
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await expect(provision({ name: "femtocms", terminal: true, cf: r.run, log: () => {}, fetch: fakeFetch(401).fn })).rejects.toThrow(/--account <id>[\s\S]*acc1[\s\S]*acc2/);
    expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
  });

  it("with account given, uses that account without asking (works without a terminal, e.g. from an AI agent)", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await provision({ name: "femtocms", account: "acc2", cf: r.run, log: () => {} });
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("when the given account is not available to this login, stops without creating anything and lists the available accounts", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await expect(provision({ name: "femtocms", account: "nope", cf: r.run, log: () => {} }))
      .rejects.toThrow(/nope[\s\S]*acc1[\s\S]*acc2/);
    expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
  });

  it("when r2 buckets create says the bucket already exists (code 10004), reuses it", async () => {
    for (const stderr of ["Error: The bucket you tried to create already exists, and you own it. [code: 10004]", '{"code": 10004}']) {
      saveConfig({ profiles: {} }); // a fresh site each time
      const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(stderr) }));
      const logs: string[] = [];
      await provision({ name: "femtocms", cf: r.run, log: (s) => logs.push(s) });
      expect(r.has("deploy --prebuilt")).toBe(true);
      expect(logs.join("\n")).toContain("Reusing");
    }
  });

  it("when r2 buckets create fails otherwise, the error says a bucket of a site destroyed a moment ago may still be going away", async () => {
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad("Error: A conflicting operation is in progress [code: 10058]") }));
    const err = await provision({ name: "femtocms", cf: r.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("Failed to check or create the R2 bucket");
    expect(err?.message).toContain("[code: 10058]");
    expect(err?.message).toContain("If a site named femtocms was destroyed in the last minute or two, Cloudflare may still be deleting its bucket femtocms-femtocms: wait a minute and run femtocms deploy again.");
    expect(r.has("deploy --prebuilt")).toBe(false);
  });

  describe("a bucket deleted a moment ago (cf's real output, code 10073)", () => {
    const blocked = (until: string) => bad(
      "┌ APIError\n│ [10073] Bucket was deleted at 2026-12-13T02:10:25.778Z; same-name recreation is blocked until " + until + "\n" +
      "│ 409 Conflict · HTTP /accounts/acc/r2/buckets\n└\n",
    );
    const NOW = Date.parse("2026-12-13T02:10:40.000Z");

    it("waits until the time Cloudflare gives (plus 2 s), says so once, and creates it", async () => {
      const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": [blocked("2026-12-13T02:11:25.778Z"), ok("")] }));
      const waits: number[] = [];
      const logs: string[] = [];
      await provision({ name: "femtocms", cf: r.run, log: (l) => logs.push(l), sleep: async (ms) => { waits.push(ms); }, now: () => NOW });
      expect(waits).toEqual([45_778 + 2000]);
      expect(logs.filter((l) => l.includes("still deleting"))).toHaveLength(1);
      expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets create")).toHaveLength(2);
      expect(r.has("deploy --prebuilt")).toBe(true);
    });

    it("waits at most 120 s, and 60 s when the time cannot be read", async () => {
      for (const [out, wait] of [[blocked("2026-12-13T03:00:00.000Z"), 120_000], [bad("[10073] same-name recreation is blocked"), 60_000]] as const) {
        saveConfig({ profiles: {} });
        const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": [out, ok("")] }));
        const waits: number[] = [];
        await provision({ name: "femtocms", cf: r.run, log: () => {}, sleep: async (ms) => { waits.push(ms); }, now: () => NOW });
        expect(waits).toEqual([wait]);
      }
    });

    it("tries once more only: a second refusal is the usual failure with the wait-a-minute hint", async () => {
      const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": [blocked("2026-12-13T02:11:25.778Z"), blocked("2026-12-13T02:11:25.778Z")] }));
      const waits: number[] = [];
      const err = await provision({ name: "femtocms", cf: r.run, log: () => {}, sleep: async (ms) => { waits.push(ms); }, now: () => NOW })
        .then(() => undefined, (e: Error) => e);
      expect(waits).toHaveLength(1);
      expect(err?.message).toContain("Failed to check or create the R2 bucket");
      expect(err?.message).toContain("wait a minute and run femtocms deploy again");
      expect(r.has("deploy --prebuilt")).toBe(false);
    });
  });

  it("a failed r2 buckets list carries no such hint (the bucket was never being created)", async () => {
    const r = fakeRunner(happy({ "r2 buckets list --name-contains femtocms-femtocms": bad("Error: Authentication error [code: 10000]") }));
    const err = await provision({ name: "femtocms", cf: r.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("Failed to check or create the R2 bucket");
    expect(err?.message).not.toContain("destroyed");
  });

  it("when the deploy output has no URL, fails with an error that includes the end of the output", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": ok("Uploaded femtocms\nDone.") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/URL.*Uploaded femtocms/s);
  });

  it("a deploy that cf aborted (exit 0 with Aborted.) is a failure, not a success", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": { code: 0, stdout: "https://femtocms.me.workers.dev", stderr: "Aborted.\n" } }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/Failed to deploy[\s\S]*Aborted/);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when deploy fails because no workers.dev subdomain is registered, runs it interactively once and then again", async () => {
    const r = fakeRunner(happy({
      "deploy --prebuilt": [
        bad("You can either deploy your worker to one or more routes ..., or register a workers.dev subdomain here:\nhttps://dash.cloudflare.com/acc1/workers/onboarding"),
        ok(""),
        ok("https://femtocms.me.workers.dev"),
      ],
    }));
    const out = await provision({ name: "femtocms", terminal: true, cf: r.run, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(r.calls.filter((c) => c.args[0] === "deploy").map((c) => Boolean(c.interactive))).toEqual([false, true, false]);
  });

  it("when no workers.dev subdomain is registered and nobody is at a terminal, stops with where to register one instead of waiting", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": bad("You can either deploy your worker to one or more routes ..., or register a workers.dev subdomain here:") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} }))
      .rejects.toThrow(/no workers\.dev subdomain[\s\S]*https:\/\/dash\.cloudflare\.com\/acc1\/workers\/onboarding[\s\S]*run the command again/);
    expect(r.calls.some((c) => c.interactive)).toBe(false);
    expect(r.calls.filter((c) => c.args[0] === "deploy")).toHaveLength(1);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when the ID cannot be read from the d1 create output, looks it up with d1 list", async () => {
    const r = fakeRunner(happy({
      "d1 list": [ok("[]"), ok(JSON.stringify([{ uuid: "db-from-list", name: "femtocms-femtocms" }]))],
      "d1 create --name femtocms-femtocms": ok("Created D1 database femtocms-femtocms"),
    }));
    await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-from-list");
    expect(r.find("d1 migrations")!.args[3]).toBe("db-from-list");
  });

  it("does not deploy when the migrations fail", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/apply migrations[\s\S]*boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("rejects an unusable profile name before calling cf", async () => {
    const r = fakeRunner(happy());
    await expect(provision({ name: "Bad Name", cf: r.run, log: () => {} })).rejects.toThrow(/Bad Name/);
    expect(r.calls).toHaveLength(0);
  });
});

describe("runUpgrade", () => {
  // The tests that pass no `fetch` must not reach the network: the usage check after the deploy gets a 404.
  beforeEach(() => { vi.stubGlobal("fetch", async () => Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 })); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const upReplies = () => ({
    "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok(), "d1 raw": ok(), "accounts subscriptions get": ok("[]"),
  });

  describe("--site", () => {
    const PROD = "https://femtocms.me.workers.dev";
    let proj: string;
    beforeEach(() => {
      proj = mkdtempSync(join(tmpdir(), "femtocms-upgradeproj-"));
      mkdirSync(join(proj, "lp"));
      writeFileSync(join(proj, "lp", "news.html"), `<div data-femtocms-entry="news"></div>`);
    });
    afterEach(() => rmSync(proj, { recursive: true, force: true }));
    const prodFetch = () => (async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/collections") return Response.json({ items: [{ name: "news", kind: "list", href: "https://cafe.test/news/{slug}" }] });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as unknown as typeof fetch;
    const linkLocal = (extra: Partial<LocalState> = {}) =>
      writeLocalState(ensureLocalDir(proj), { version: 1, d1Id: "d", key: KEY, port: 8787, production: "femtocms", ...extra });

    it("uses the folder this project remembers for the profile, with routes from production's collections", async () => {
      seedProfile();
      linkLocal({ site: "lp" });
      const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, siteAttached: true } });
      await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, fetch: prodFetch() });
      expect(deployOf(r).env).toMatchObject({ ASSETS: { type: "assets" }, SITE_ROUTES: { value: [{ pattern: "/news/{slug}", page: "news.html" }] } });
    });

    it("refuses when production's database records a site and no folder is given or remembered here, before migrations; --site none or --site <dir> pass", async () => {
      seedProfile();
      const attached = { ...CURRENT_DB, siteAttached: true };
      const r = fakeRunner(upReplies(), { remote: attached });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, fetch: prodFetch() }))
        .rejects.toThrow(/serves a site.*--site <dir>.*--site none/s);
      expect(r.names()).toEqual([]); // reads only: no migrations, no deploy, no write
      const r1 = fakeRunner(upReplies(), { remote: attached });
      await runUpgrade({ profile: "femtocms", cf: r1.run, log: () => {}, cwd: proj, site: "none", fetch: prodFetch() });
      expect(deployOf(r1)).not.toHaveProperty("assets");
      const r2 = fakeRunner(upReplies(), { remote: attached });
      await runUpgrade({ profile: "femtocms", cf: r2.run, log: () => {}, cwd: proj, site: "lp", fetch: prodFetch() });
      expect(deployOf(r2).env).toMatchObject({ ASSETS: { type: "assets" } });
      expect(r2.siteWrites()).toEqual([]); // already recorded: nothing written
    });

    it("refuses without a reachable Worker: the record is in D1, so a down or erroring Worker does not let it through", async () => {
      seedProfile();
      const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, siteAttached: true } });
      const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, fetch: down })).rejects.toThrow(/serves a site/);
    });

    it("an unreadable site record stops the upgrade with cf's output: it is never taken for \"no site\"", async () => {
      seedProfile();
      const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, siteAttached: "unreadable" } });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, fetch: prodFetch() })).rejects.toThrow(/Could not read the site record/);
      expect(r.names()).toEqual([]);
    });

    it("attaching records the site in D1 before the Worker deploy; --site none clears it after the deploy", async () => {
      seedProfile();
      const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
      await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, site: "lp", fetch: prodFetch() });
      expect(r.siteWrites()).toHaveLength(1);
      expect(r.siteWrites()[0]).toMatch(/^INSERT INTO settings .*'site_attached'/);
      expect(r.names()).toEqual(["d1 migrations", "accounts subscriptions", "d1 raw", "deploy --prebuilt"]);
      const r2 = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, siteAttached: true } });
      await runUpgrade({ profile: "femtocms", cf: r2.run, log: () => {}, cwd: proj, site: "none", fetch: prodFetch() });
      expect(r2.siteWrites()).toEqual(["DELETE FROM settings WHERE key = 'site_attached'"]);
      expect(r2.names()).toEqual(["d1 migrations", "accounts subscriptions", "deploy --prebuilt", "d1 raw"]);
    });

    it("a folder given to a linked project is remembered; --site none forgets it", async () => {
      seedProfile();
      linkLocal();
      const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
      await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, site: "lp", fetch: prodFetch() });
      expect(readLocalState(join(proj, LOCAL_DIR))!.site).toBe("lp");
      await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, site: "none", fetch: prodFetch() });
      expect(readLocalState(join(proj, LOCAL_DIR))!.site).toBeUndefined();
    });

    it("a project linked to another production is not used", async () => {
      seedProfile();
      linkLocal({ production: "other", site: "lp" });
      const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
      await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, cwd: proj, fetch: prodFetch() });
      expect(deployOf(r)).not.toHaveProperty("assets");
    });
  });

  it("a saved profile upgrades: migrations on its D1 id first, then a Build Output bound to that id", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} });
    // the schema and the site record are read before migrations; the indexes and the webhook setting after them
    expect(r.order()).toEqual([...Array(3).fill("read remote"), "d1 migrations apply", "read remote", "read remote", "accounts subscriptions get", "deploy --prebuilt"]);
    expect(r.reads()).toEqual(Array(5).fill("remote db-123"));
    expect(r.calls.filter((c) => !c.args.includes("--sql")).map((c) => c.args.join(" "))).toEqual([
      `d1 migrations apply db-123 --dir ${bundledPaths().migrationsDir}`,
      "accounts subscriptions get --per-page 50",
      "deploy --prebuilt",
    ]);
    expect(r.calls.every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc1")).toBe(true);
    expect(deployOf(r)).toMatchObject({
      name: "femtocms",
      env: { DB: { type: "d1", id: "db-123" }, MEDIA: { type: "r2", name: "femtocms-femtocms" }, SITE_NAME: { type: "text", value: "femtocms" } },
    });
    // the saved record is left as it was, but for the plan the upgrade detected
    expect(loadConfig().profiles.femtocms!.site).toEqual({ ...SITE, plan: "free" });
  });

  it("deploy and upgrade index fields after migrating", async () => {
    const CREATE = "CREATE INDEX IF NOT EXISTS entries_unique_sku ON entries(collection_id, json_extract(data, '$.sku'))";
    const sku = [["f", '[{"name":"sku","type":"text","unique":true}]']];
    const sqls = (r: ReturnType<typeof fakeRunner>) => r.calls.map((c) => (c.args[0] === "d1" && c.args[1] === "raw" ? c.args[c.args.indexOf("--sql") + 1]! : c.args.slice(0, 2).join(" ")));

    // upgrade: the CREATE is the next d1 raw call after the state read, after the migrations and before the Worker deploy
    seedProfile();
    const up = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, uniqueState: sku } });
    const logs: string[] = [];
    await runUpgrade({ profile: "femtocms", cf: up.run, log: (m) => logs.push(m) });
    const upSql = sqls(up);
    const stateAt = upSql.indexOf(INDEX_STATE_SQL);
    expect(upSql.indexOf("d1 migrations")).toBeLessThan(stateAt);
    expect(upSql[stateAt + 1]).toBe(CREATE);
    expect(upSql.indexOf("deploy --prebuilt")).toBeGreaterThan(stateAt + 1);
    expect(upSql.filter((q) => q.startsWith("CREATE INDEX"))).toEqual([CREATE]);
    expect(upSql.some((q) => /PRAGMA|ANALYZE/i.test(q))).toBe(false);
    expect(logs.filter((m) => m === "Indexing fields")).toHaveLength(1);
    expect(logs.indexOf("Applying database migrations")).toBeLessThan(logs.indexOf("Indexing fields"));
    expect(logs.indexOf("Indexing fields")).toBeLessThan(logs.indexOf("Updating the Worker (this takes a moment)"));

    // deploy of an existing site: the same
    const dep = fakeRunner(
      happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])), "r2 buckets list": buckets("femtocms-femtocms") }),
      { remote: { ...CURRENT_DB, uniqueState: sku } },
    );
    await provision({ name: "femtocms", cf: dep.run, log: () => {}, fetch: fakeFetch(200).fn });
    const depSql = sqls(dep);
    const depState = depSql.indexOf(INDEX_STATE_SQL);
    expect(depSql.indexOf("d1 migrations")).toBeLessThan(depState);
    expect(depSql[depState + 1]).toBe(CREATE);
    expect(depSql.indexOf("deploy --prebuilt")).toBeGreaterThan(depState + 1);

    // nothing to do: the state is read and no further d1 raw call is made before the Worker deploy
    for (const state of [[], [...sku, ["i", "entries_unique_sku"]]]) {
      seedProfile();
      const quiet = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, uniqueState: state } });
      const quietLogs: string[] = [];
      await runUpgrade({ profile: "femtocms", cf: quiet.run, log: (m) => quietLogs.push(m) });
      const q = sqls(quiet);
      expect(q.filter((x) => x === INDEX_STATE_SQL)).toHaveLength(1);
      expect(q.filter((x) => /^(CREATE|DROP) INDEX/.test(x))).toEqual([]);
      expect(quiet.names()).toEqual(["d1 migrations", "accounts subscriptions", "deploy --prebuilt"]);
      expect(quietLogs).not.toContain("Indexing fields");
    }
  });

  it("an index D1 refuses to build warns and does not stop upgrade", async () => {
    seedProfile();
    const r = fakeRunner(
      { ...upReplies(), "d1 raw": { code: 1, stdout: "", stderr: "D1_ERROR: daily write limit" } },
      { remote: { ...CURRENT_DB, uniqueState: [["f", '[{"name":"sku","type":"text","unique":true}]']] } },
    );
    const logs: string[] = [];
    await runUpgrade({ profile: "femtocms", cf: r.run, log: (m) => logs.push(m) });
    expect(r.names()).toContain("deploy --prebuilt");
    const warning = logs.find((m) => m.startsWith("Warning: could not build the field indexes"));
    expect(warning).toMatch(/Lists still work, without them\. Run femtocms upgrade again later/);
    expect(logs).not.toContain("Indexing fields");
  });

  it("upgrade prints action needed after Updated", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    const lines: string[] = [];
    let apiAt = -1;
    const f = (async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api") {
        if (r.has("deploy --prebuilt")) return Response.json({ name: "femtocms", version: VERSION });
        apiAt = r.calls.length;
        return Response.json({ name: "femtocms", version: "0.17.1" });
      }
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as unknown as typeof fetch;
    const out = await runUpgrade({ profile: "femtocms", cf: r.run, log: (s) => lines.push(s), fetch: f });
    const migrationsAt = r.calls.findIndex((c) => c.args.slice(0, 3).join(" ") === "d1 migrations apply");
    expect(apiAt).toBeGreaterThanOrEqual(0);
    expect(apiAt).toBeLessThan(migrationsAt);
    const expected = actionNeededLines("0.17.1", VERSION);
    expect(expected[0]).toBe(`Action needed (production ran 0.17.1, now ${VERSION}):`);
    expect(expected.some((l) => l.endsWith("[femtocms/render]"))).toBe(true);
    expect(expected).toContain(`A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@${VERSION} there, then deploy it.`);
    const updated = lines.indexOf("Updated: https://femtocms.me.workers.dev");
    expect(lines.slice(updated + 1)).toEqual(expected);
    expect(out).toEqual({
      url: "https://femtocms.me.workers.dev", plan: "free", from: "0.17.1", to: VERSION, actionNeeded: notesBetween("0.17.1", VERSION).notes,
    });

    // An /api that fails: the upgrade completes and prints every note under the could-not-read line.
    const r2 = fakeRunner(upReplies(), { remote: CURRENT_DB });
    const lines2: string[] = [];
    const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const out2 = await runUpgrade({ profile: "femtocms", cf: r2.run, log: (s) => lines2.push(s), fetch: down, sleep: async () => {} });
    expect(out2).toMatchObject({ from: null, to: VERSION, actionNeeded: notesBetween(null, VERSION).notes });
    const at = lines2.indexOf("Updated: https://femtocms.me.workers.dev");
    expect(lines2.slice(at + 1)).toEqual(actionNeededLines(null, VERSION));
    expect(lines2[at + 1]).toBe("Could not read the version production ran before this upgrade; these notes cover every release from 0.18.0:");
  });

  it("the Worker keeps the minute schedule only while the site has a webhook set", async () => {
    seedProfile();
    const none = fakeRunner(upReplies(), { remote: CURRENT_DB });
    await runUpgrade({ profile: "femtocms", cf: none.run, log: () => {} });
    expect(deployOf(none)).not.toHaveProperty("triggers");
    const set = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, webhookUrl: "https://hooks.example.com/x" } });
    await runUpgrade({ profile: "femtocms", cf: set.run, log: () => {} });
    expect(deployOf(set)).toMatchObject({ triggers: [{ type: "scheduled", schedule: "* * * * *" }] });
  });

  it("a 0.5.0 production database (version 2) is refused with the short message and nothing is applied", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "2" } });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(
      /^The production database of "femtocms" was made by an older femtocms \(its database is not version 18\), so this version cannot use it\. Nothing was changed\.\nTo keep its content: export it with the femtocms version that made it, rebuild \(femtocms --profile femtocms destroy --confirm femtocms, then femtocms deploy --name femtocms\), then import the export with this version\./,
    );
    expect(r.has("d1 migrations")).toBe(false);
    expect(r.has("deploy")).toBe(false);
  });

  it("a 0.7.0 production database (version 3) is upgraded in place: migrations are applied, then the Worker is deployed", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "3" } });
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} });
    expect(r.has("d1 migrations")).toBe(true);
    expect(r.has("deploy")).toBe(true);
  });

  it("upgrade succeeds even when the deploy output has no URL, and returns the saved URL", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "deploy --prebuilt": ok("Uploaded femtocms\nDone.") });
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).toMatchObject({ url: "https://femtocms.me.workers.dev", plan: "free" });
  });

  it("does not deploy when the migration fails", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "d1 migrations apply": bad("boom") });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("upgrade refuses a 0.3.x production database and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: OLD_DB });
    const err = await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("The production database of \"femtocms\" was made by an older femtocms");
    expect(err?.message).toContain("femtocms --profile femtocms destroy --confirm femtocms, then femtocms deploy --name femtocms");
    expect(r.has("d1 migrations")).toBe(false);
    expect(r.has("deploy")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
  });

  it("upgrade stops on a database with another schema version and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "x" } });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/destroy/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("upgrade on a database from a newer femtocms says to update, with no rebuild steps, and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "19" } });
    const err = await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("made by a newer femtocms (database version 19; this one knows 18)");
    expect((err as Error).message).not.toMatch(/destroy|--reset/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("upgrade stops when the schema read fails, instead of treating the database as new", async () => {
    seedProfile();
    const r = fakeRunner(upReplies());
    const run: Runner = async (a, o) => (a[1] === "raw" ? { code: 1, stdout: "", stderr: "network down" } : r.run(a, o));
    await expect(runUpgrade({ profile: "femtocms", cf: run, log: () => {} })).rejects.toThrow(/network down/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("refuses a profile that was not created by femtocms deploy", async () => {
    saveConfig({ current: "x", profiles: { x: { url: "https://x.test", key: KEY } } });
    await expect(runUpgrade({ profile: "x", cf: fakeRunner({}).run, log: () => {} })).rejects.toThrow(/femtocms dev, then femtocms deploy/);
  });
});

describe("waiting for the version just deployed", () => {
  const PROD = "https://femtocms.me.workers.dev";
  const WAITING = `Waiting for the new Worker to answer at ${PROD}`;
  const NOT_VISIBLE = `The new version (${VERSION}) does not answer everywhere at ${PROD} yet`;
  const gaveUp = (logs: string[]) => logs.filter((l) => l.startsWith(NOT_VISIBLE));
  const upReplies = () => ({
    "deploy --prebuilt": ok(PROD), "d1 migrations apply": ok(), "d1 raw": ok(), "accounts subscriptions get": ok("[]"),
  });
  const network = (): Response => { throw new TypeError("fetch failed"); };
  const plain404 = () => new Response("There is nothing here yet", { status: 404, headers: { "content-type": "text/plain" } });
  const error1042 = () => new Response("error code: 1042", { status: 404, headers: { "content-type": "text/plain" } });
  const page500 = () => new Response("<html>Worker threw exception</html>", { status: 500, headers: { "content-type": "text/html" } });
  const version = (v: string) => () => Response.json({ name: "femtocms", version: v });

  /**
   * Production before and after cf uploaded the Worker. Before: GET /api answers 0.19.0. After: the n-th GET /api gets
   * `after(n)`; /api/me is the owner. Every call is recorded with the side of the upload it was on.
   */
  function production(r: ReturnType<typeof fakeRunner>, after: (n: number) => () => Response) {
    const calls: string[] = [];
    let n = 0;
    const fn = (async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      const uploaded = r.has("deploy --prebuilt");
      calls.push(`${uploaded ? "after" : "before"} GET ${path}`);
      if (path === "/api") return uploaded ? after(n++)() : Response.json({ name: "femtocms", version: "0.19.0" });
      if (path === "/api/me") return Response.json({ user: { id: "u_owner" } });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as unknown as typeof fetch;
    return { fn, calls };
  }
  const existing = () => fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])), "r2 buckets list": buckets("femtocms-femtocms") }), { remote: CURRENT_DB });

  it("deploy: no connection, the platform's 404 page, error 1042 and a 500 page are not yet; the saved key is checked once the new version answers", async () => {
    seedProfile();
    const r = existing();
    const cold = [network, plain404, error1042, page500];
    const p = production(r, (n) => cold[n] ?? version(VERSION));
    const waits: number[] = [];
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, sleep: async (ms) => { waits.push(ms); } });
    expect(out.keyIsNew).toBe(false);
    expect(waits).toEqual([2000, 2000, 2000, 2000]);
    expect(logs.filter((l) => l.startsWith("Waiting for the new Worker"))).toEqual([WAITING]);
    expect(gaveUp(logs)).toEqual([]);
    expect(p.calls).toEqual(["before GET /api", ...Array(5).fill("after GET /api"), "after GET /api/me"]);
  });

  it("upgrade: an older version is not yet; Updated comes after the new version answers, and from is the version before", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    const p = production(r, (n) => (n < 2 ? version("0.19.0") : version(VERSION)));
    const waits: number[] = [];
    const logs: string[] = [];
    const out = await runUpgrade({ profile: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, sleep: async (ms) => { waits.push(ms); } });
    expect(out.from).toBe("0.19.0");
    expect(waits).toEqual([2000, 2000]);
    expect(p.calls).toEqual(["before GET /api", "after GET /api", "after GET /api", "after GET /api"]);
    expect(logs.indexOf(WAITING)).toBeGreaterThan(logs.findIndex((l) => l.startsWith("Updating the Worker")));
    expect(logs.indexOf(WAITING)).toBeLessThan(logs.indexOf(`Updated: ${PROD}`));
  });

  it("a version that never shows within a minute is not an error: one line says so and the command goes on", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    const p = production(r, () => version("0.19.0"));
    const waits: number[] = [];
    const logs: string[] = [];
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, sleep: async (ms) => { waits.push(ms); } }))
      .resolves.toMatchObject({ url: PROD, from: "0.19.0", to: VERSION });
    expect(waits.reduce((a, b) => a + b, 0)).toBe(60_000);
    // It says what it last saw.
    expect(gaveUp(logs)).toEqual([`${NOT_VISIBLE} (last answer: version 0.19.0); continuing`]);
    expect(logs.indexOf(gaveUp(logs)[0]!)).toBeLessThan(logs.indexOf(`Updated: ${PROD}`));
    expect(p.calls.at(-1)).toBe("after GET /api");
  });

  it("a femtocms JSON error on GET /api is a real answer: it is not asked again", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    const p = production(r, () => () => Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 }));
    const waits: number[] = [];
    const logs: string[] = [];
    await runUpgrade({ profile: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, sleep: async (ms) => { waits.push(ms); } });
    expect(waits).toEqual([]);
    expect(p.calls.filter((c) => c === "after GET /api")).toHaveLength(1);
    expect(logs).not.toContain(WAITING);
    expect(gaveUp(logs)).toEqual([]);
  });
  it("a newer version than this one, or a femtocms JSON 404, ends the wait at once", async () => {
    for (const answer of [version("99.0.0"), () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 })]) {
      seedProfile();
      const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
      const p = production(r, () => answer);
      const waits: number[] = [];
      const logs: string[] = [];
      await runUpgrade({ profile: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, sleep: async (ms) => { waits.push(ms); } });
      expect(waits).toEqual([]);
      expect(p.calls.filter((c) => c === "after GET /api")).toHaveLength(1);
      expect(gaveUp(logs)).toEqual([]);
    }
  });

  it("the minute is counted by the clock: requests that take 10 s each end the wait after a minute, not after 30 sleeps", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    let clock = 0;
    const p = production(r, () => () => { clock += 10_000; return plain404(); });
    const waits: number[] = [];
    const logs: string[] = [];
    await runUpgrade({
      profile: "femtocms", cf: r.run, log: (s) => logs.push(s), fetch: p.fn, now: () => clock,
      sleep: async (ms) => { waits.push(ms); clock += ms; },
    });
    // 12 s per try: the sixth try ends at 70 s, past the minute.
    expect(p.calls.filter((c) => c === "after GET /api")).toHaveLength(6);
    expect(waits).toEqual([2000, 2000, 2000, 2000, 2000]);
    expect(gaveUp(logs)).toEqual([`${NOT_VISIBLE} (last answer: HTTP 404, not JSON); continuing`]);
  });
});

describe("Workers plan", () => {
  beforeEach(() => { vi.stubGlobal("fetch", async () => Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 })); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const PAID = ok(JSON.stringify([{ rate_plan: { id: "workers_paid", scope: "account" }, state: "Paid" }]));
  const FREE = ok("[]");
  const upReplies = (subs: Reply) => ({
    "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok(), "d1 raw": ok(), "accounts subscriptions get": subs,
  });
  const planOfBuild = (r: ReturnType<typeof fakeRunner>) => (deployOf(r).env as Record<string, unknown>).PLAN;

  it("deploy and upgrade write PLAN", async () => {
    const r = fakeRunner(happy({ "accounts subscriptions get": PAID }));
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, log: (m) => logs.push(m) });
    expect(planOfBuild(r)).toEqual({ type: "text", value: "paid" });
    const line = logs.indexOf("Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000");
    expect(line).toBeGreaterThan(-1);
    expect(line).toBeLessThan(logs.findIndex((l) => l.startsWith("Deploying the Worker")));
    expect(r.find("accounts subscriptions get")!.env?.CLOUDFLARE_ACCOUNT_ID).toBe("acc1");
    expect(out.plan).toBe("paid");
    expect(loadConfig().profiles.femtocms!.site!.plan).toBe("paid");

    // --plan free: no detection, "free" deployed and stored.
    const flagged = fakeRunner(happy({ "accounts subscriptions get": PAID, "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])), "r2 buckets list": buckets("femtocms-femtocms") }));
    const flagLogs: string[] = [];
    await provision({ name: "femtocms", cf: flagged.run, log: (m) => flagLogs.push(m), plan: "free", fetch: fakeFetch(200).fn });
    expect(flagged.has("accounts subscriptions")).toBe(false);
    expect(planOfBuild(flagged)).toEqual({ type: "text", value: "free" });
    expect(flagLogs).toContain("Workers plan: Free (--plan): lists up to 100, batches up to 25");
    expect(loadConfig().profiles.femtocms!.site!.plan).toBe("free");

    // upgrade detects again: a stored "paid" with an account now on Free deploys "free" and stores it.
    seedProfile({ site: { ...SITE, plan: "paid" } });
    const up = fakeRunner(upReplies(FREE));
    expect(await runUpgrade({ profile: "femtocms", cf: up.run, log: () => {} })).toMatchObject({ url: "https://femtocms.me.workers.dev", plan: "free" });
    expect(planOfBuild(up)).toEqual({ type: "text", value: "free" });
    expect(loadConfig().profiles.femtocms!.site!.plan).toBe("free");
    // upgrade --plan paid: no detection, stored.
    const upFlag = fakeRunner(upReplies(FREE));
    expect(await runUpgrade({ profile: "femtocms", cf: upFlag.run, log: () => {}, plan: "paid" })).toMatchObject({ plan: "paid" });
    expect(upFlag.has("accounts subscriptions")).toBe(false);
    expect(planOfBuild(upFlag)).toEqual({ type: "text", value: "paid" });
    expect(loadConfig().profiles.femtocms!.site!.plan).toBe("paid");
  });

  it("a failed detection deploys free and the upgrade completes", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(bad("Authentication error [code: 10000]")));
    const logs: string[] = [];
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: (m) => logs.push(m) })).toMatchObject({ url: "https://femtocms.me.workers.dev", plan: "free" });
    expect(logs).toContain(
      "Workers plan: Free (could not detect it: Authentication error [code: 10000]): lists up to 100, batches up to 25. " +
        "If this account is on Workers Paid, run the command again with --plan paid.",
    );
    expect(r.has("d1 migrations apply")).toBe(true);
    expect(planOfBuild(r)).toEqual({ type: "text", value: "free" });
    // The upgrade completes; the notes that follow (production gave no version here) are advice only.
    expect(logs).toContain("Updated: https://femtocms.me.workers.dev");
    // Nothing was detected, so nothing is stored.
    expect(loadConfig().profiles.femtocms!.site).not.toHaveProperty("plan");
  });

  it("a failed detection keeps the plan stored by the last deploy or upgrade", async () => {
    seedProfile({ site: { ...SITE, plan: "paid" } });
    const r = fakeRunner(upReplies(bad("Missing permission")));
    const logs: string[] = [];
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: (m) => logs.push(m) })).toMatchObject({ plan: "paid" });
    expect(planOfBuild(r)).toEqual({ type: "text", value: "paid" });
    expect(logs).toContain(
      "Workers plan: Paid (as stored by the last deploy or upgrade; could not detect it: Missing permission): lists up to 1,000, batches up to 1,000. " +
        "If the account's plan has changed, run the command again with --plan free or --plan paid.",
    );
    expect(loadConfig().profiles.femtocms!.site!.plan).toBe("paid");
  });

  it("--plan is checked before anything changes", async () => {
    for (const command of ["deploy", "upgrade", "dev"]) {
      const program = buildProgram();
      for (const c of [program, ...program.commands]) c.exitOverride().configureOutput({ writeErr: () => {} });
      await expect(program.parseAsync(["node", "femtocms", command, "--plan", "pro"]), command)
        .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining('--plan must be free or paid (received "pro")') });
    }
  });
});

describe("runDestroy", () => {
  const destroyReplies = {
    "workers delete": ok("Deleted femtocms"),
    "d1 delete": ok(),
    "r2 buckets delete": ok(),
  };

  it("with a confirm that is not the Worker name, throws and deletes nothing (no cf command, no request, profile kept)", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    await expect(runDestroy({ profile: "femtocms", confirm: "other", cf: r.run, log: () => {}, fetch: f.fn })).rejects.toThrow(
      '--confirm "other" does not match the Worker name "femtocms". Nothing was deleted',
    );
    expect(r.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("deletes when confirm is the Worker name (surrounding spaces ignored), asking nothing", async () => {
    seedProfile();
    const f = fakeFetch();
    const r = fakeRunner(destroyReplies);
    await runDestroy({ profile: "femtocms", confirm: " femtocms ", cf: r.run, log: () => {}, fetch: f.fn });
    expect(r.calls).toHaveLength(3);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when it matches, empties the site through the API, deletes R2, the Worker and D1 (by id) with --force, in that order, and removes the profile", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, log: () => {}, fetch: f.fn });
    expect(f.calls).toEqual([
      { method: "POST", url: "https://femtocms.me.workers.dev/api/reset" },
      { method: "DELETE", url: "https://femtocms.me.workers.dev/api/trash" },
    ]);
    expect(r.calls.map((c) => c.args.join(" "))).toEqual([
      "r2 buckets delete femtocms-femtocms --force",
      "workers delete femtocms --force",
      "d1 delete db-123 --force",
    ]);
    expect(r.calls.every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc1")).toBe(true);
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it("destroy no longer touches the sites directory", async () => {
    seedProfile();
    const sites = join(dirname(configPath()), "sites");
    const left = join(sites, "femtocms");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "wrangler.jsonc"), "{}");
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: fakeRunner(destroyReplies).run, log: () => {}, fetch: fakeFetch().fn });
    expect(existsSync(join(left, "wrangler.jsonc"))).toBe(true);
  });

  it("destroy without --confirm refuses before any request, and the message names what is lost, the export and --confirm", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    const err = await runDestroy({ profile: "femtocms", cf: r.run, log: () => {}, fetch: f.fn }).then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("This deletes the site and all its content (entries, media, users, keys).");
    expect(err!.message).toContain("To keep the content, run `femtocms export --profile femtocms` first.");
    expect(err!.message).toContain("pass --confirm femtocms (the Worker name). Nothing was deleted");
    expect(r.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a delete that cf aborted (exit 0 with Aborted.) stops destroy and keeps the profile", async () => {
    seedProfile();
    const r = fakeRunner({ ...destroyReplies, "workers delete": { code: 0, stdout: "", stderr: "Aborted.\n" } });
    await expect(
      runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, log: () => {}, fetch: fakeFetch().fn }),
    ).rejects.toThrow(/Failed to delete the Worker[\s\S]*Aborted/);
    expect(r.has("d1 delete")).toBe(false);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("when the API that empties the site returns an HTTP error (401/403/5xx/JSON error), stops without deleting anything", async () => {
    for (const status of [401, 403, 500, 503]) {
      seedProfile();
      const r = fakeRunner(destroyReplies);
      await expect(
        runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: () => {}, fetch: fakeFetch(status).fn }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}.*Nothing was deleted.*can no longer be removed\\. Save a valid.*femtocms login`, "s"));
      expect(r.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("when the host itself answers 404 (a deleted Worker) or the connection fails, continues as if the Worker is gone", async () => {
    for (const f of [fakeFetch(404, "host"), fakeFetch(200, "network")]) {
      seedProfile();
      const r = fakeRunner(destroyReplies);
      const logs: string[] = [];
      await runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: (s) => logs.push(s), fetch: f.fn });
      expect(r.calls).toHaveLength(3);
      expect(logs.join("\n")).toContain("already gone");
      expect(loadConfig().profiles).toEqual({});
    }
  });

  it("a resource that is already gone counts as success only for that resource's own answer", async () => {
    seedProfile();
    const r = fakeRunner({
      "r2 buckets delete": bad("Error: The specified bucket does not exist. [code: 10006]"),
      "workers delete": bad('{"success":false,"errors":[{"code": 10007,"message":"workers.api.error.script_not_found"}]}'),
      "d1 delete": bad("Error [code: 7404]: The database db-123 could not be found"),
    });
    const logs: string[] = [];
    await runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: (s) => logs.push(s), fetch: fakeFetch().fn });
    expect(r.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("already gone"))).toHaveLength(3);
  });

  it("another resource's not-found answer does not count as success", async () => {
    seedProfile();
    const r = fakeRunner({ ...destroyReplies, "d1 delete": bad("Error: The specified bucket does not exist. [code: 10006]") });
    await expect(
      runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: () => {}, fetch: fakeFetch().fn }),
    ).rejects.toThrow(/Failed to delete the D1 database/);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a generic not found (it may be another account) is not treated as success: it stops and keeps the profile", async () => {
    for (const stderr of ["Error: Not found", "404 Not Found", "The resource could not be found"]) {
      seedProfile();
      const r = fakeRunner({ ...destroyReplies, "r2 buckets delete": bad(stderr) });
      await expect(
        runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: () => {}, fetch: fakeFetch().fn }),
        stderr,
      ).rejects.toThrow(stderr);
      expect(r.names()).toEqual(["r2 buckets"]);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("when deleting R2 fails (not empty), does not delete the Worker and D1, explains how to remove the leftover objects and keeps the profile", async () => {
    for (const stderr of ["The bucket you tried to delete is not empty [code: 10008]", "Error [code: 10008]"]) {
      seedProfile();
      const r = fakeRunner({ ...destroyReplies, "r2 buckets delete": bad(stderr) });
      const err = await runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: () => {}, fetch: fakeFetch().fn })
        .then(() => null, (e: Error) => e);
      expect(err?.message).toContain("femtocms-femtocms");
      expect(err?.message).toContain("cf r2 objects delete <key> --bucket-name femtocms-femtocms --force");
      expect(err?.message).toContain("https://dash.cloudflare.com/acc1/r2/default/buckets/femtocms-femtocms");
      expect(err?.message).toContain("femtocms destroy --confirm femtocms again");
      expect(err?.message).toContain("10008"); // cf's own output is kept
      expect(r.names()).toEqual(["r2 buckets"]);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });
});

describe("cf 1.0.0's real error output (captured 2026-12-10, account id replaced)", () => {
  const acct = "<acct>";
  /** cf prints every API error as `[code] message` in a box on stderr, exit code 1. */
  const box = (code: number, message: string, status: string, path: string) =>
    `┌ APIError\n│ [${code}] ${message}\n│ ${status} · HTTP ${path}\n└\n`;
  const WORKER_GONE =
    '▲  Could not check for Container applications: NotFoundError Status code: 404 Body: {   "result": null,   "success": false,   "errors": [     {       "code": 10007,       "message": "This Worker does not exist on your account."     }   ],   "messages": [] }\n' +
    "│  Any Container applications owned by this Worker may continue running and billing after deletion.\n\n   cf containers applications list\n\n\n" +
    box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/workers/workers/fcms-nonexistent-zz91`);
  const D1_GONE = box(7404, "The database 00000000-0000-4000-8000-000000000000 could not be found", "404 Not Found", `/accounts/${acct}/d1/database/00000000-0000-4000-8000-000000000000`);
  const R2_GONE = box(10006, "The specified bucket does not exist.", "404 Not Found", `/accounts/${acct}/r2/buckets/femtocms-nonexistent-zz91`);
  const R2_NOT_EMPTY = box(10008, `The bucket you tried to delete (femtocms-fcms-e2e-old) is not empty (account ${acct}).`, "409 Conflict", `/accounts/${acct}/r2/buckets/femtocms-fcms-e2e-old`);
  const R2_EXISTS = box(10004, "The bucket you tried to create already exists, and you own it.", "409 Conflict", `/accounts/${acct}/r2/buckets`);
  const destroyReplies = { "workers delete": ok("Deleted femtocms"), "d1 delete": ok(), "r2 buckets delete": ok() };
  const destroyWith = (replies: Parameters<typeof fakeRunner>[0], logs: string[] = []) => {
    const r = fakeRunner({ ...destroyReplies, ...replies });
    const done = runDestroy({ profile: "femtocms", cf: r.run, confirm: "femtocms", log: (s) => logs.push(s), fetch: fakeFetch().fn });
    return { r, done };
  };

  it("destroy treats each real 'does not exist' text as already gone", async () => {
    seedProfile();
    const logs: string[] = [];
    const { r, done } = destroyWith(
      { "r2 buckets delete": bad(R2_GONE), "workers delete": bad(WORKER_GONE), "d1 delete": bad(D1_GONE) },
      logs,
    );
    await done;
    expect(r.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("already gone"))).toHaveLength(3);
    expect(loadConfig().profiles).toEqual({});
  });

  it("the Worker is already gone from the API error line alone, without the Container warning", async () => {
    seedProfile();
    const { done } = destroyWith({ "workers delete": bad(box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/workers/workers/x`)) });
    await done;
  });

  it("the real bucket-not-empty text gives the friendly hint and keeps the profile", async () => {
    seedProfile();
    const { r, done } = destroyWith({ "r2 buckets delete": bad(R2_NOT_EMPTY) });
    const err = await done.then(() => null, (e: Error) => e);
    expect(err?.message).toContain("cf r2 objects delete <key> --bucket-name femtocms-femtocms --force");
    expect(err?.message).toContain("femtocms destroy --confirm femtocms again");
    expect(err?.message).not.toContain("Failed to delete the R2 bucket");
    expect(r.names()).toEqual(["r2 buckets"]);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a 404 with another code, or a not-found text without the right code, is not already gone", async () => {
    const cases: [string, string, string][] = [
      ["r2 buckets delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/r2/buckets/x`), "R2 bucket"],
      ["r2 buckets delete", box(7404, "The database could not be found", "404 Not Found", `/accounts/${acct}/r2/buckets/x`), "R2 bucket"],
      ["workers delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/workers/workers/x`), "Worker"],
      ["workers delete", box(10006, "The specified bucket does not exist.", "404 Not Found", `/accounts/${acct}/workers/workers/x`), "Worker"],
      ["d1 delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/d1/database/x`), "D1 database"],
      ["d1 delete", box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/d1/database/x`), "D1 database"],
    ];
    for (const [step, stderr, label] of cases) {
      seedProfile();
      const { done } = destroyWith({ [step]: bad(stderr) });
      await expect(done, stderr).rejects.toThrow(`Failed to delete the ${label}`);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("provision reuses a bucket when create answers with the real 'already exists' text", async () => {
    saveConfig({ profiles: {} });
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(R2_EXISTS) }));
    const logs: string[] = [];
    await provision({ name: "femtocms", cf: r.run, log: (s) => logs.push(s) });
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(logs.join("\n")).toContain("Reusing");
  });

  it("provision does not reuse a bucket when create fails with a different 'already exists'", async () => {
    saveConfig({ profiles: {} });
    const other = box(7502, "Database with name: 'x' already exists", "400 Bad Request", `/accounts/${acct}/r2/buckets`);
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(other) }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/Failed to check or create the R2 bucket/);
  });
});

describe("revalidating the saved Worker name (a tampered config file must not reach cf with an unusable name)", () => {
  it("upgrade and destroy reject an unusable workerName before calling cf", async () => {
    for (const workerName of ["../../outside", "Bad", ""]) {
      seedProfile({ site: { ...SITE, workerName } });
      const r = fakeRunner({ deploy: ok(), "d1 migrations": ok(), "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }), workerName).rejects.toThrow(/not allowed/);
      const f = fakeFetch();
      await expect(runDestroy({ profile: "femtocms", cf: r.run, confirm: workerName, log: () => {}, fetch: f.fn }), workerName)
        .rejects.toThrow(/not allowed/);
      expect(r.calls).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });
});

describe("pinning the account and the working folder (the user's own project settings must not interfere)", () => {
  /** Every call runs in one femtocms-made folder under the OS temp dir (never the user's cwd), which is gone afterwards. */
  function expectWorkDir(calls: Call[]) {
    expect(calls.length).toBeGreaterThan(0);
    const dirs = new Set(calls.map((c) => c.cwd));
    expect(dirs.size).toBe(1);
    const dir = [...dirs][0]!;
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(dir).not.toBe(process.cwd());
    expect(existsSync(dir)).toBe(false);
  }
  /** Every call that touches the account carries it in the environment. */
  function expectAccount(calls: Call[], account = "acc1") {
    const pinned = calls.filter((c) => c.args[0] !== "auth");
    expect(pinned.length).toBeGreaterThan(0);
    for (const c of pinned) expect(c.env, c.args.join(" ")).toEqual({ CLOUDFLARE_ACCOUNT_ID: account });
  }

  it("provision: every cf call has the account and runs in a temporary folder that is removed afterwards", async () => {
    const r = fakeRunner(happy());
    await provision({ name: "femtocms", cf: r.run, log: () => {} });
    expectWorkDir(r.calls);
    expectAccount(r.calls);
  });

  it("provision: the temporary folder is removed when a step fails too", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(provision({ name: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/boom/);
    expectWorkDir(r.calls);
  });

  it("the same holds for upgrade and destroy", async () => {
    seedProfile();
    const up = fakeRunner({ "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok() });
    await runUpgrade({ profile: "femtocms", cf: up.run, log: () => {} });
    expectWorkDir(up.calls);
    expectAccount(up.calls);

    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", cf: d.run, confirm: "femtocms", log: () => {}, fetch: fakeFetch().fn });
    expectWorkDir(d.calls);
    expectAccount(d.calls);
  });
});

describe("site-config", () => {
  it("the compatibility date and flags match the development worker/wrangler.jsonc (a mismatch is caught here)", () => {
    const dev = JSON.parse(readFileSync(join(packageRoot(), "worker", "wrangler.jsonc"), "utf8"));
    expect(COMPATIBILITY_DATE).toBe(dev.compatibility_date);
    expect(COMPATIBILITY_FLAGS).toEqual(dev.compatibility_flags);
  });

  it("the bundled migrations folder exists", () => {
    expect(existsSync(bundledPaths().migrationsDir)).toBe(true);
  });
});

describe("deploy output parsing", () => {
  it("reads the workers.dev URL from the deploy output (preferring one that starts with the Worker name)", () => {
    expect(findWorkersDevUrl("Deployed w triggers\n  https://w.me.workers.dev\nCurrent Version ID: 1", "w")).toBe("https://w.me.workers.dev");
    expect(findWorkersDevUrl("see https://dash.example.workers.dev and https://w.me.workers.dev", "w")).toBe("https://w.me.workers.dev");
    expect(findWorkersDevUrl("nothing here", "w")).toBeUndefined();
  });
});

describe("package", () => {
  const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));

  it("none of wrangler, miniflare or the bundled-only libraries is a runtime dependency (they are bundled, fetched with npx or not needed at run time)", () => {
    for (const name of ["wrangler", "miniflare", "hono", "@modelcontextprotocol/sdk", "@cfworker/json-schema", "zod"]) {
      expect(Object.keys(pkg.dependencies), name).not.toContain(name);
      expect(Object.keys(pkg.devDependencies), name).toContain(name);
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["commander", "yaml"]);
    expect(Object.keys(pkg.dependencies)).not.toContain("@clack/prompts");
    expect(pkg.optionalDependencies).toBeUndefined();
  });

  it("requires the Node versions cf requires, and is version 0.34.1", () => {
    expect(pkg.engines.node).toBe("^22.23.0 || ^24.22.0 || >=26.12.0");
    expect(pkg.version).toBe("0.34.1");
  });
});

describe("built worker bundle", () => {
  const built = join(packageRoot(), "dist", "worker", "index.js");
  // dist/ is a build artifact (npm run build:worker); the build script also fails loudly on its own.
  it.skipIf(!existsSync(built))("the embed script (browser glue + shared renderer) is embedded as a minified string and no import of an external module is left", async () => {
    const text = readFileSync(built, "utf8");
    // @ts-expect-error -- plain .mjs build helper without type declarations
    const { buildEmbed } = await import("../../scripts/embed.mjs");
    const embed = buildEmbed() as string;
    expect(embed.startsWith("/* femtocms embed */")).toBe(true);
    expect(embed).not.toContain("// ---- basics");
    expect(embed).not.toMatch(/\bimport\b[^(]/);
    expect(text).toContain(JSON.stringify(embed));
    expect(text).not.toMatch(/from\s+"\.\/[^"]*\.client\.js"/);
  });

  it.skipIf(!existsSync(built))("ships md2html.wasm beside index.js, byte for byte the committed module, and imports no other sibling", () => {
    const wasm = join(packageRoot(), "dist", "worker", "md2html.wasm");
    expect(readFileSync(wasm).equals(readFileSync(join(packageRoot(), "worker", "src", "core", "md2html.wasm")))).toBe(true);
    const text = readFileSync(built, "utf8");
    const siblings = [...text.matchAll(/from\s+"(\.\/[^"]+)"/g)].map((m) => m[1]);
    expect([...new Set(siblings)]).toEqual(["./md2html.wasm"]);
  });
});

/** A ready result for a serve run: the key the runner was given, still an active owner key. */
const ready = (over: { key?: string; keyIsNew?: boolean; schema?: "new" | "current" | "upgradable" } = {}) =>
  (c: RunnerConfig): RunnerResult => ({ femtocmsLocal: 1, schema: over.schema ?? "current", version: "14", key: over.key ?? c.key, keyIsNew: over.keyIsNew ?? false });

/** What one start of the fake runner does: answer with a result (or a function of the config), or reject. */
type Step = RunnerResult | ((c: RunnerConfig) => RunnerResult) | Error;

/**
 * A fake LocalStarter: records every (config, opts) and answers the starts with the scripted steps in order (the last one
 * repeats; default: a ready result for the key it was given). `exited` resolves with `exitCode` (default 0) at once, as if
 * the server had been stopped; `stops` counts stop() calls.
 */
function fakeLocal(steps: Step[] = [ready()], o: { exitCode?: number } = {}) {
  const calls: { config: RunnerConfig; opts: { cwd: string; foreground: boolean } }[] = [];
  let stops = 0;
  const start: LocalStarter = async (config, opts) => {
    calls.push({ config, opts });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    const result = typeof step === "function" ? step(config) : step;
    return { result, exited: Promise.resolve(o.exitCode ?? 0), stop: async () => void stops++ };
  };
  return { start, calls, stops: () => stops };
}

describe("dev", () => {
  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-dev-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const RESULT_KEY = "fcms_" + "r".repeat(32);

  it("--site gives the runner the folder, remembers it, and a later run without it keeps serving it", async () => {
    mkdirSync(join(proj, "lp"));
    const logs: string[] = [];
    const l = fakeLocal([(c) => ({ ...(ready()(c) as object), site: { routes: [], problems: [] } }) as unknown as RunnerResult]);
    const out = (await runDev({ cwd: proj, local: l.start, log: (m) => logs.push(m), site: "lp" }))!;
    expect(l.calls[0]!.config.site).toBe(join(proj, "lp"));
    expect(readLocalState(join(proj, LOCAL_DIR))!.site).toBe("lp");
    expect(out.site).toBe("lp");
    expect(logs.join("\n")).toMatch(/serves the folder lp.*\n.*restart dev/);
    await runDev({ cwd: proj, local: l.start, log: () => {} });
    expect(l.calls[1]!.config.site).toBe(join(proj, "lp"));
    await runDev({ cwd: proj, local: l.start, log: () => {}, site: "none" });
    expect(l.calls[2]!.config).not.toHaveProperty("site");
    expect(readLocalState(join(proj, LOCAL_DIR))!.site).toBeUndefined();
  });

  it("first run: sets up .femtocms, starts the runner in serve mode in the foreground, and writes local.json only once it is ready", async () => {
    const dir = join(proj, LOCAL_DIR);
    let localJsonAtStart: boolean | undefined;
    const l = fakeLocal([(c) => {
      localJsonAtStart = existsSync(join(dir, "local.json"));
      return ready({ key: RESULT_KEY, schema: "new" })(c);
    }]);
    const out = (await runDev({ cwd: proj, local: l.start, log: () => {} }))!;
    expect(localJsonAtStart).toBe(false);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    const state = readLocalState(dir)!;
    expect(state.d1Id).toMatch(UUID_RE);
    expect(state.key).toBe(RESULT_KEY); // the key the runner reports
    expect(state.port).toBe(8787);
    expect(out).toEqual({ url: "http://127.0.0.1:8787", key: RESULT_KEY, mcpUrl: "http://127.0.0.1:8787/mcp", localDir: dir, pid: process.pid });

    expect(l.calls).toHaveLength(1);
    const { config, opts } = l.calls[0]!;
    expect(config).toEqual({
      mode: "serve", main: bundledPaths().main, wasm: bundledPaths().wasm, migrationsDir: bundledPaths().migrationsDir, state: join(dir, "state"),
      d1Id: state.d1Id, port: 8787, key: config.key, plan: "paid",
    });
    expect(config.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(opts).toEqual({ cwd: dir, foreground: true });
  });

  it("a second run gives the runner the saved id, key and port and leaves local.json as it was", async () => {
    await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const logs: string[] = [];
    const l = fakeLocal();
    const out = (await runDev({ cwd: proj, local: l.start, log: (m) => logs.push(m) }))!;
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual(first);
    expect(out.key).toBe(first.key);
    expect(l.calls[0]!.config).toMatchObject({ d1Id: first.d1Id, key: first.key, port: first.port });
    expect(logs.join("\n")).not.toContain("Issued a new owner key");
  });

  it("dev issues a new owner key: keyIsNew rewrites local.json and logs the line", async () => {
    await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const logs: string[] = [];
    const out = (await runDev({ cwd: proj, local: fakeLocal([ready({ key: RESULT_KEY, keyIsNew: true })]).start, log: (m) => logs.push(m) }))!;
    expect(out.key).toBe(RESULT_KEY);
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual({ ...first, key: RESULT_KEY });
    expect(logs).toContain("Issued a new owner key (the saved one no longer works).");
    expect(logs.join("\n")).toContain(`Owner key: ${RESULT_KEY}`); // the summary shows the key that works
  });

  it("from a subfolder, reuses the project's .femtocms (same id and key, .gitignore restored) and creates none in the subfolder", async () => {
    await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} });
    const dir = join(proj, LOCAL_DIR);
    const first = readLocalState(dir)!;
    rmSync(join(dir, ".gitignore"));
    const sub = join(proj, "site");
    mkdirSync(sub);
    const l = fakeLocal();
    const logs: string[] = [];
    const out = (await runDev({ cwd: sub, local: l.start, log: (s) => logs.push(s) }))!;
    expect(existsSync(join(sub, LOCAL_DIR))).toBe(false);
    expect(out.key).toBe(first.key);
    expect(out.localDir).toBe(dir);
    expect(l.calls[0]!.config).toMatchObject({ d1Id: first.d1Id, state: join(dir, "state") });
    expect(l.calls[0]!.opts.cwd).toBe(dir);
    expect(readLocalState(dir)).toEqual(first);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    expect(logs.join("\n")).toContain(`Local site: ${dir}`);
  });

  it("--port is saved and used; a later run without it keeps the saved port; an explicit one replaces it", async () => {
    const l = fakeLocal();
    const out = (await runDev({ cwd: proj, port: 9000, local: l.start, log: () => {} }))!;
    expect(out.url).toBe("http://127.0.0.1:9000");
    expect(l.calls[0]!.config.port).toBe(9000);
    expect(readLocalState(join(proj, LOCAL_DIR))!.port).toBe(9000);
    const again = (await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} }))!;
    expect(again.url).toBe("http://127.0.0.1:9000");
    await runDev({ cwd: proj, port: 9100, local: fakeLocal().start, log: () => {} });
    expect(readLocalState(join(proj, LOCAL_DIR))!.port).toBe(9100);
  });

  it("rejects a port that is not 1-65535 before the runner starts", async () => {
    const l = fakeLocal();
    await expect(runDev({ cwd: proj, port: 70000, local: l.start, log: () => {} })).rejects.toThrow(/port/i);
    expect(l.calls).toHaveLength(0);
  });

  it("a runner that fails to start throws its error and, on a first run, leaves no local.json; a later run leaves local.json as it was", async () => {
    const failure = new Error("The local server stopped before it was ready (exit code 1). End of its output:\nboom");
    await expect(runDev({ cwd: proj, local: fakeLocal([failure]).start, log: () => {} })).rejects.toThrow(failure.message);
    expect(existsSync(join(proj, LOCAL_DIR, "local.json"))).toBe(false);
    await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    await expect(runDev({ cwd: proj, port: 9300, local: fakeLocal([failure]).start, log: () => {} })).rejects.toThrow(failure.message);
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual(first);
  });

  it("a stop (Ctrl-C) before the runner is ready ends dev quietly, with no local.json on a first run", async () => {
    const logs: string[] = [];
    const onReady = vi.fn();
    const out = await runDev({ cwd: proj, local: fakeLocal([new StoppedBeforeReady()]).start, log: (m) => logs.push(m), onReady });
    expect(out).toBeUndefined();
    expect(existsSync(join(proj, LOCAL_DIR, "local.json"))).toBe(false);
    expect(onReady).not.toHaveBeenCalled();
    expect(logs.join("\n")).not.toContain("API URL:");
  });

  it("a stale .femtocms/wrangler.json is deleted and no wrangler.json is written", async () => {
    const dir = ensureLocalDir(proj);
    writeFileSync(join(dir, "wrangler.json"), "{}");
    let staleAtStart: boolean | undefined;
    await runDev({ cwd: proj, local: fakeLocal([(c) => ((staleAtStart = existsSync(join(dir, "wrangler.json"))), ready()(c))]).start, log: () => {} });
    expect(staleAtStart).toBe(false);
    expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([".gitignore", "local.json"]);
  });

  it("the summary and onReady come once the runner is ready", async () => {
    const events: string[] = [];
    const l = fakeLocal();
    const start: LocalStarter = async (c, o) => (events.push("start"), l.start(c, o));
    const out = await runDev({
      cwd: proj, local: start, log: (s) => events.push(s),
      onReady: (o) => events.push(`ready ${o.url} ${o.localDir}`),
    });
    expect(events.indexOf("Starting the local server (Ctrl-C to stop)")).toBe(0);
    expect(events[1]).toBe("start");
    const summary = events.indexOf("femtocms is running locally.");
    expect(summary).toBeGreaterThan(1);
    expect(events.at(-1)).toBe(`ready http://127.0.0.1:8787 ${join(proj, LOCAL_DIR)}`);
    expect(events).toContain(`Owner key: ${out!.key}`);
  });

  it("a non-zero exit after ready throws 'The local server exited with code 1'", async () => {
    const logs: string[] = [];
    await expect(runDev({ cwd: proj, local: fakeLocal([ready()], { exitCode: 1 }).start, log: (m) => logs.push(m) }))
      .rejects.toThrow(new Error("The local server exited with code 1"));
    expect(logs).toContain("femtocms is running locally."); // it was ready: the summary came first
    expect(readLocalState(join(proj, LOCAL_DIR))).toBeDefined();
  });

  it("prints the URL, MCP URL, key, the CLI line for terminal AIs and the embed lines", async () => {
    const logs: string[] = [];
    const out = (await runDev({ cwd: proj, local: fakeLocal().start, log: (s) => logs.push(s) }))!;
    const text = logs.join("\n");
    expect(text).toContain("API URL:   http://127.0.0.1:8787");
    expect(text).toContain("MCP URL:   http://127.0.0.1:8787/mcp");
    expect(text).toContain(`Owner key: ${out.key}`);
    // The process to stop, so an agent never has to stop it by name (which can hit another project's dev).
    expect(text).toContain(`PID:       ${process.pid} (stop it with kill ${process.pid} or Ctrl-C)`);
    expect(text).toContain("AIs with a terminal (Claude Code, Codex, ...): run femtocms commands in this folder; they use this local site and its key.");
    expect(text).not.toMatch(/claude mcp add|Authorization: Bearer/);
    expect(text).toContain("claude.ai / ChatGPT: they connect over the internet, so after femtocms deploy add <site>/mcp as a custom connector.");
    expect(text).not.toContain("as a custom connector and paste your key");
    expect(text).toContain('<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>');
    expect(text).toContain('<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    expect(text).toContain("femtocms deploy");
    expect(text).toContain("Next: femtocms guide news");
  });

  it("with --site the embed code follows the site's routes and loads the site's own /embed.js", async () => {
    mkdirSync(join(proj, "lp"));
    const logs: string[] = [];
    const routes = [{ pattern: "/column/{slug}", collection: "column", param: "slug", page: "_article/column.html" }];
    const l = fakeLocal([(c) => ({ ...(ready()(c) as object), site: { routes, problems: [] } }) as unknown as RunnerResult]);
    await runDev({ cwd: proj, local: l.start, log: (m) => logs.push(m), site: "lp" });
    const text = logs.join("\n");
    expect(text).toContain('<div data-femtocms="column" data-limit="5" data-href="/column/{slug}"></div>');
    expect(text).toContain('<script src="/embed.js" defer></script>');
  });

  it("showSummary: false keeps the summary out of the log; onReady still gets the connection details", async () => {
    const logs: string[] = [];
    const seen: string[] = [];
    await runDev({ cwd: proj, local: fakeLocal().start, log: (s) => logs.push(s), showSummary: false, onReady: (o) => seen.push(o.url) });
    expect(seen).toEqual(["http://127.0.0.1:8787"]);
    expect(logs.join("\n")).not.toContain("Owner key:");
    expect(logs).toEqual(["Starting the local server (Ctrl-C to stop)"]);
  });
});

describe("dev schema check and --reset", () => {
  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-devreset-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  const dirOf = () => join(proj, LOCAL_DIR);
  /** A site that was started before: local.json, plus something in the state folder. */
  function seeded(extra: Partial<LocalState> = {}): LocalState {
    const dir = ensureLocalDir(proj);
    const state: LocalState = { version: 1, d1Id: "0e9f5d2a-6c1b-4f6e-9a57-1c2d3e4f5a6b", key: "fcms_" + "k".repeat(32), port: 9100, ...extra };
    writeLocalState(dir, state);
    mkdirSync(join(dir, "state", "v3", "d1"), { recursive: true });
    writeFileSync(join(dir, "state", "v3", "d1", "db.sqlite"), "old data");
    return state;
  }
  /** What the port answers: an older femtocms (info at GET /), a femtocms serving a site (info at GET /api, HTML at /),
   *  another program's page, or nothing (connection refused). */
  const portFetch = (kind: "femtocms" | "site" | "other" | "none") => {
    const urls: string[] = [];
    const fn = (async (input: URL | string) => {
      urls.push(String(input));
      if (kind === "none") throw new TypeError("fetch failed");
      const api = new URL(String(input)).pathname === "/api";
      if (kind === "site" && api) return Response.json({ name: "femtocms", site: "local", version: "0.9.0", siteServing: true });
      if (kind === "femtocms" && api) return Response.json({ name: "femtocms", site: "local", version: "0.21.0", siteServing: false });
      return new Response("<h1>Welcome</h1>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    return { fn, urls };
  };

  it("dev serves a 0.7.0 local database (version 3) that the runner upgraded in place", async () => {
    await runDev({ cwd: proj, local: fakeLocal().start, log: () => {} });
    const out = (await runDev({ cwd: proj, local: fakeLocal([ready({ key: "fcms_" + "u".repeat(32), schema: "upgradable" })]).start, log: () => {} }))!;
    expect(out.key).toBe("fcms_" + "u".repeat(32));
  });

  it("dev stops on a mismatch result and leaves local.json as it was", async () => {
    const saved = seeded({ production: "cafe" });
    const logs: string[] = [];
    const onReady = vi.fn();
    const l = fakeLocal([{ femtocmsLocal: 1, schema: "mismatch", version: "2" }]);
    const err = await runDev({ cwd: proj, local: l.start, log: (m) => logs.push(m), onReady }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toBe(
      "The local database was made by an older femtocms (its database is not version 18), so this version cannot use it. Nothing was changed.\n" +
        "To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See \"Database version\" in docs/reference.md.",
    );
    expect(readLocalState(dirOf())).toEqual(saved);
    expect(readFileSync(join(dirOf(), "state", "v3", "d1", "db.sqlite"), "utf8")).toBe("old data");
    expect(onReady).not.toHaveBeenCalled();
    expect(logs.join("\n")).not.toContain("API URL:");
  });

  it("a newer result gives the update message, and local.json stays as it was", async () => {
    const saved = seeded();
    const l = fakeLocal([{ femtocmsLocal: 1, schema: "newer", version: "19" }]);
    await expect(runDev({ cwd: proj, local: l.start, log: () => {} })).rejects.toThrow(new Error(
      "This database was made by a newer femtocms (database version 19; this one knows 18). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    ));
    expect(readLocalState(dirOf())).toEqual(saved);
  });

  it("--reset keeps port, production and key, clears transferredAt, deletes the state folder and starts as a normal dev", async () => {
    const saved = seeded({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const f = portFetch("none");
    let oldDataAtStart: boolean | undefined;
    let localJsonAtStart: LocalState | undefined;
    const l = fakeLocal([(c) => {
      oldDataAtStart = existsSync(join(dirOf(), "state", "v3"));
      localJsonAtStart = readLocalState(dirOf());
      return ready({ schema: "new" })(c);
    }]);
    const out = (await runDev({ cwd: proj, reset: true, fetch: f.fn, local: l.start, log: () => {} }))!;
    expect(f.urls).toEqual(["http://127.0.0.1:9100/api"]);
    const after = readLocalState(dirOf())!;
    expect(after).toEqual({ version: 1, d1Id: after.d1Id, key: saved.key, port: 9100, production: "cafe" });
    expect(after.transferredAt).toBeUndefined();
    expect(after.d1Id).not.toBe(saved.d1Id);
    expect(oldDataAtStart).toBe(false); // the old data is gone before the runner starts
    expect(localJsonAtStart).toEqual(after); // local.json no longer claims the transfer once the data is deleted
    expect(out.key).toBe(saved.key);
    expect(l.calls).toHaveLength(1);
    expect(l.calls[0]!.config).toMatchObject({ mode: "serve", d1Id: after.d1Id, key: saved.key, port: 9100 });
  });

  it("--reset with --port uses and saves the new port, and checks the saved port for a running server", async () => {
    seeded();
    const f = portFetch("none");
    await runDev({ cwd: proj, reset: true, port: 9200, fetch: f.fn, local: fakeLocal().start, log: () => {} });
    expect(f.urls).toEqual(["http://127.0.0.1:9100/api"]);
    expect(readLocalState(dirOf())!.port).toBe(9200);
  });

  it("--reset refuses while a femtocms server answers on the port, and changes nothing", async () => {
    const saved = seeded({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const l = fakeLocal();
    await expect(runDev({ cwd: proj, reset: true, fetch: portFetch("femtocms").fn, local: l.start, log: () => {} }))
      .rejects.toThrow("A local server is running for this folder (port 9100). Stop it first.");
    expect(readLocalState(dirOf())).toEqual(saved);
    expect(readFileSync(join(dirOf(), "state", "v3", "d1", "db.sqlite"), "utf8")).toBe("old data");
    expect(l.calls).toHaveLength(0);
  });

  it("--reset refuses while a femtocms server serving a site answers on the port (GET / is HTML there)", async () => {
    const saved = seeded();
    const l = fakeLocal();
    await expect(runDev({ cwd: proj, reset: true, fetch: portFetch("site").fn, local: l.start, log: () => {} }))
      .rejects.toThrow("A local server is running for this folder (port 9100). Stop it first.");
    expect(readLocalState(dirOf())).toEqual(saved);
    expect(l.calls).toHaveLength(0);
  });

  it("--reset goes ahead when something else answers on the port (the runner will report the port is taken)", async () => {
    seeded();
    await runDev({ cwd: proj, reset: true, fetch: portFetch("other").fn, local: fakeLocal().start, log: () => {} });
    expect(existsSync(join(dirOf(), "state", "v3"))).toBe(false);
  });

  it("--reset issues a new key when the saved one is not in the 0.4.0 format", async () => {
    const saved = seeded({ key: "fcms_admin_" + "o".repeat(32) });
    const out = (await runDev({ cwd: proj, reset: true, fetch: portFetch("none").fn, local: fakeLocal().start, log: () => {} }))!;
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
    expect(out.key).not.toBe(saved.key);
  });

  it("a saved key that is not in the 0.4.0 format (a 0.3.x local.json) gets a fresh key before the runner starts, without --reset", async () => {
    const saved = seeded({ key: "fcms_admin_" + "o".repeat(32) });
    const l = fakeLocal();
    const out = (await runDev({ cwd: proj, local: l.start, log: () => {} }))!;
    expect(l.calls[0]!.config.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(JSON.stringify(l.calls)).not.toContain(saved.key); // the runner never sees the old one
    expect(out.key).toBe(l.calls[0]!.config.key);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
    expect(readLocalState(dirOf())!.d1Id).toBe(saved.d1Id);
  });

  it("--reset in a folder with no local site is a normal first dev", async () => {
    const f = portFetch("femtocms");
    const out = (await runDev({ cwd: proj, reset: true, fetch: f.fn, local: fakeLocal().start, log: () => {} }))!;
    expect(f.urls).toHaveLength(0);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
  });
});

describe("commands", () => {
  it("there is no init command and no message mentions femtocms init", () => {
    const names = buildProgram().commands.map((c) => c.name());
    expect(names).not.toContain("init");
    expect(names).toEqual(expect.arrayContaining(["upgrade", "destroy", "dev", "deploy"]));
    const srcDir = join(packageRoot(), "cli", "src");
    const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(readFileSync(join(srcDir, f), "utf8"), f).not.toMatch(/femtocms init|runInit|InitOpts|sitesDir/);
  });

  it("registers upgrade / destroy / dev / deploy with their options", () => {
    const deploy = buildProgram().commands.find((c) => c.name() === "deploy")!;
    expect(deploy.options.map((o) => o.long)).toEqual(["--name", "--account", "--site", "--plan", "--new-owner-key"]);
    expect(deploy.options.find((o) => o.long === "--new-owner-key")!.description).toBe(
      "Register a new owner key even when the saved one works, such as when the saved key cannot be used from here; the old keys stay until you revoke them",
    );
    expect(deploy.options.find((o) => o.long === "--name")!.defaultValue).toBeUndefined(); // so local.json's production can win
    expect(buildProgram().commands.find((c) => c.name() === "dev")!.options.map((o) => o.long)).toEqual(["--port", "--reset", "--site", "--plan"]);
    const upgrade = buildProgram().commands.find((c) => c.name() === "upgrade")!;
    expect(upgrade.options.map((o) => o.long)).toEqual(["--site", "--plan"]);
    const destroy = buildProgram().commands.find((c) => c.name() === "destroy")!;
    expect(destroy.options.map((o) => o.long)).toEqual(["--confirm"]);
  });

  it("deploy and upgrade reject --domain and --cors-origins as unknown options", async () => {
    for (const command of ["deploy", "upgrade"]) {
      for (const option of ["--domain", "--cors-origins"]) {
        const program = buildProgram();
        for (const c of [program, ...program.commands]) c.exitOverride().configureOutput({ writeErr: () => {} });
        await expect(program.parseAsync(["node", "femtocms", command, option, "x"]), `${command} ${option}`)
          .rejects.toMatchObject({ code: "commander.unknownOption" });
      }
    }
  });
});

describe("deploy", () => {
  const PROD = "https://femtocms.me.workers.dev";
  const LOCAL = "http://127.0.0.1:8787";
  const LOCAL_KEY = "fcms_" + "l".repeat(32);
  const MEDIA_ID = "m_abcdefghijkl";
  const EXPORTED = {
    collections: [{ name: "news", fields: [{ name: "title", type: "text" }] }],
    entries: [{ id: "e_1", collection: "news", data: { title: "Hello" } }],
    media: [{ id: MEDIA_ID, filename: "a.png", mimeType: "image/png", url: `${LOCAL}/media/${MEDIA_ID}/a.png` }],
  };

  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-deployproj-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  /** A local site that dev has run: local.json and (unless `db` is false) a local database under state/v3. */
  function seedLocal(extra: Partial<LocalState> = {}, o: { db?: boolean } = {}): string {
    const dir = ensureLocalDir(proj);
    writeLocalState(dir, { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: LOCAL_KEY, port: 8787, ...extra });
    if (o.db !== false) mkdirSync(join(dir, "state", "v3"), { recursive: true });
    return dir;
  }

  /** Production and the local server behind one fetch. The local one answers only while `state.localUp`. */
  function sites(o: {
    prod?: { collections?: readonly unknown[]; media?: readonly unknown[]; trash?: readonly unknown[] }; localUp?: boolean; fail?: string;
    /** The error body `fail` answers (default: a 500 "boom"); a 4xx code answers with status 400. */
    failError?: { code: string; message: string; issues?: { path: string; message: string }[] };
    exported?: Record<string, unknown>;
    /** The new Worker's URL answers this many requests with workers.dev's plain 404 (or a network error) before it is up. */
    notUpFor?: number; notUpAs?: "404" | "network";
    /** These requests ("METHOD url") get workers.dev's plain 404 this many times before they reach the Worker. */
    coldAt?: Record<string, number>;
    /** This request ("METHOD url") gets femtocms's own JSON 404. */
    notFoundAt?: string;
    /**
     * The first POST /api/import loses its answer (a network error) after production took it ("content": it now lists the
     * collections, and a second import is refused as not empty), before production wrote anything ("empty"), or production
     * stops working ("down": every later request is a 500).
     */
    lostImport?: "content" | "empty" | "down";
    /** GET /api answers this version (else femtocms's JSON 404, as before the route was looked at). */
    apiVersion?: string | (() => string);
  } = {}) {
    const state = {
      localUp: o.localUp ?? true, notUpFor: o.notUpFor ?? 0, cold: { ...o.coldAt } as Record<string, number>,
      prod: { ...o.prod }, importLost: false, down: false,
    };
    const calls: { method: string; url: string; auth: string | null; body?: unknown }[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ method, url: url.href, auth: new Headers(init?.headers).get("authorization"), body });
      const at = `${method} ${url.origin}${url.pathname}`;
      if (o.fail && at.startsWith(o.fail)) return Response.json({ error: o.failError ?? { code: "internal", message: "boom" } }, { status: o.failError ? 400 : 500 });
      if (url.origin === LOCAL) {
        if (!state.localUp) throw new TypeError("fetch failed");
        if (at === `GET ${LOCAL}/`) return Response.json({ name: "femtocms", site: "local" });
        if (at === `GET ${LOCAL}/api/export`) return Response.json(structuredClone(o.exported ?? EXPORTED));
        if (at === `GET ${LOCAL}/media/${MEDIA_ID}/a.png`) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
      }
      if (url.origin === PROD && state.notUpFor > 0) {
        state.notUpFor--;
        if (o.notUpAs === "network") throw new TypeError("fetch failed");
        return new Response("There is nothing here yet", { status: 404, headers: { "content-type": "text/plain" } });
      }
      if (url.origin === PROD && (state.cold[at] ?? 0) > 0) {
        state.cold[at]!--;
        return new Response("There is nothing here yet", { status: 404, headers: { "content-type": "text/plain" } });
      }
      if (url.origin === PROD && at === o.notFoundAt) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
      if (url.origin === PROD && state.down) return Response.json({ error: { code: "internal", message: "down" } }, { status: 500 });
      if (url.origin === PROD) {
        const p = state.prod;
        if (at === `GET ${PROD}/api/me`) return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
        if (at === `GET ${PROD}/api` && o.apiVersion) {
          return Response.json({ name: "femtocms", version: typeof o.apiVersion === "function" ? o.apiVersion() : o.apiVersion });
        }
        if (at === `GET ${PROD}/api/collections`) return Response.json({ items: p.collections ?? [] });
        if (at === `GET ${PROD}/api/media`) return Response.json({ items: p.media ?? [], total: (p.media ?? []).length, limit: 10, offset: 0 });
        if (at === `GET ${PROD}/api/trash`) return Response.json({ items: p.trash ?? [] });
        if (at === `PUT ${PROD}/api/media/${MEDIA_ID}`) return Response.json({ id: MEDIA_ID });
        if (at === `POST ${PROD}/api/import`) {
          if ((p.collections ?? []).length > 0) return Response.json({ error: { code: "conflict", message: "The site is not empty" } }, { status: 409 });
          if (o.lostImport && !state.importLost) {
            state.importLost = true;
            if (o.lostImport === "content") state.prod = { ...state.prod, collections: EXPORTED.collections };
            else if (o.lostImport === "down") state.down = true;
            throw new TypeError("fetch failed");
          }
          return Response.json({ collections: 1, entries: 1, media: 1 });
        }
      }
      return Response.json({ error: { code: "not_found", message: `unexpected ${at}` } }, { status: 404 });
    }) as unknown as typeof fetch;
    const has = (at: string) => calls.some((c) => `${c.method} ${c.url}`.startsWith(at));
    return { fn, calls, state, has };
  }

  /**
   * The local runner behind `sites`. A check run answers `check` (default: a current database) and calls `onCheck`. A serve
   * run brings the local server up until stop() and reports `key` (default: the key it was given), or rejects with `fail`.
   */
  function starter(s: ReturnType<typeof sites>, o: { check?: RunnerResult; onCheck?: () => void; key?: string; fail?: Error } = {}) {
    const log = { calls: [] as { config: RunnerConfig; opts: { cwd: string; foreground: boolean } }[], starts: [] as string[], stops: 0 };
    const local: LocalStarter = async (config, opts) => {
      log.calls.push({ config, opts });
      if (config.mode === "check") {
        o.onCheck?.();
        return { result: o.check ?? { femtocmsLocal: 1, schema: "current", version: "18" }, exited: Promise.resolve(0), stop: async () => {} };
      }
      if (o.fail) throw o.fail;
      log.starts.push(`${opts.cwd} ${config.port}`);
      s.state.localUp = true;
      const key = o.key ?? config.key;
      return {
        result: { femtocmsLocal: 1, schema: "current", version: "14", key, keyIsNew: key !== config.key },
        exited: Promise.resolve(0),
        stop: async () => { log.stops++; s.state.localUp = false; },
      };
    };
    return { local, log };
  }

  const base = (s: ReturnType<typeof sites>, st: ReturnType<typeof starter>, r = fakeRunner(happy())) => ({
    cwd: proj, cf: r.run, fetch: s.fn, local: st.local,
  });

  describe("--site", () => {
    const NEWS_HREF = "https://cafe.test/news/{slug}";
    /** A site folder in the project: a home page with a list and an article page. */
    function seedSite(rel = "lp"): string {
      const site = join(proj, rel);
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, "index.html"), `<div data-femtocms="news"></div>`);
      writeFileSync(join(site, "news.html"), `<div data-femtocms-entry="news"></div>`);
      writeFileSync(join(site, "site.css"), "h1{}");
      return site;
    }
    const localNews: RunnerResult = { femtocmsLocal: 1, schema: "current", version: "14", collections: [{ name: "news", kind: "list", href: NEWS_HREF }] };

    it("a first deploy with --site attaches the folder, routes from the local collections (moved there), and remembers it", async () => {
      const dir = seedLocal();
      seedSite();
      const s = sites();
      const r = fakeRunner(happy());
      const logs: string[] = [];
      const out = await runDeploy({ ...base(s, starter(s, { check: localNews }), r), site: "lp", log: (m) => logs.push(m) });
      const config = deployOf(r);
      expect(config.env).toMatchObject({ ASSETS: { type: "assets" }, SITE_ROUTES: { type: "json", value: [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }] } });
      expect((config.assets as { runWorkerFirst: string[] }).runWorkerFirst.slice(-3)).toEqual(["/", "/news", "/news/*"]);
      expect(readLocalState(dir)!.site).toBe("lp");
      expect(out.site).toBe("lp");
      expect(logs.some((l) => l.includes("lp") && l.includes(PROD))).toBe(true);
    });

    it("a routed collection whose href is on this machine is a warning in the log, not a stop", async () => {
      seedLocal();
      seedSite();
      const s = sites();
      const logs: string[] = [];
      const loopback: RunnerResult = { ...localNews, collections: [{ name: "news", kind: "list", href: "http://127.0.0.1:8787/news/{slug}" }] } as RunnerResult;
      await runDeploy({ ...base(s, starter(s, { check: loopback })), site: "lp", log: (m) => logs.push(m) });
      expect(logs.some((l) => l.startsWith('Warning: Collection "news" has the href http://127.0.0.1:8787/news/{slug}'))).toBe(true);
    });

    it("the summary's embed code follows the site: the route's path as data-href and the site's own /embed.js", async () => {
      seedLocal();
      seedSite();
      const s = sites();
      const logs: string[] = [];
      await runDeploy({ ...base(s, starter(s, { check: localNews })), site: "lp", log: (m) => logs.push(m) });
      const text = logs.join("\n");
      expect(text).toContain('<div data-femtocms="news" data-limit="5" data-href="/news/{slug}"></div>');
      expect(text).toContain('<script src="/embed.js" defer></script>');
      expect(text).not.toContain("news.html?slug=");
    });

    it("a later deploy without --site keeps the remembered folder; production's collections give the routes once it has content", async () => {
      seedLocal({ site: "lp", production: "femtocms", transferredAt: "2026-12-10T00:00:00.000Z" });
      seedSite();
      seedProfile({ url: PROD });
      const s = sites({ prod: { collections: [{ name: "news", kind: "list", href: "https://cafe.test/articles/{id}", fields: [] }] } });
      const r = fakeRunner(happy());
      await runDeploy({ ...base(s, starter(s, { check: localNews }), r), log: () => {} });
      expect(deployOf(r).env).toMatchObject({ SITE_ROUTES: { value: [{ pattern: "/articles/{id}", collection: "news", param: "id", page: "news.html" }] } });
    });

    it("problems in the folder stop the deploy before any Cloudflare call", async () => {
      seedLocal();
      const site = seedSite();
      writeFileSync(join(site, "embed.js"), "x");
      const s = sites();
      const r = fakeRunner(happy());
      await expect(runDeploy({ ...base(s, starter(s, { check: localNews }), r), site: "lp", log: () => {} })).rejects.toThrow(/cannot be attached:\n {2}- embed\.js/);
      expect(r.calls).toHaveLength(0);
    });

    it("refuses a deploy without a folder when production's database records a site, before migrations and the Worker deploy", async () => {
      const dir = seedLocal({ production: "femtocms" });
      const before = readLocalState(dir);
      seedProfile({ url: PROD });
      const s = sites();
      const r = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])) }), { remote: { ...CURRENT_DB, siteAttached: true } });
      await expect(runDeploy({ ...base(s, starter(s), r), log: () => {} })).rejects.toThrow(/serves a site.*--site <dir>.*--site none/s);
      expect(r.has("d1 migrations")).toBe(false);
      expect(r.has("deploy --prebuilt")).toBe(false);
      expect(readLocalState(dir)).toEqual(before);
    });

    it("refuses also without a saved profile (a deploy from another machine or folder)", async () => {
      seedLocal();
      const s = sites();
      const r = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])) }), { remote: { ...CURRENT_DB, siteAttached: true } });
      await expect(runDeploy({ ...base(s, starter(s), r), log: () => {} })).rejects.toThrow(/serves a site/);
      expect(r.has("deploy --prebuilt")).toBe(false);
    });

    it("--site none takes the site down on purpose and forgets the folder", async () => {
      const dir = seedLocal({ site: "lp", production: "femtocms" });
      seedProfile({ url: PROD });
      const s = sites();
      const r = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])) }), { remote: { ...CURRENT_DB, siteAttached: true } });
      const out = await runDeploy({ ...base(s, starter(s), r), site: "none", log: () => {} });
      expect(deployOf(r)).not.toHaveProperty("assets");
      expect(readLocalState(dir)!.site).toBeUndefined();
      expect(out.site).toBeNull();
    });

    it("a remembered folder that is missing refuses, naming it", async () => {
      seedLocal({ site: "gone" });
      const s = sites();
      const r = fakeRunner(happy());
      await expect(runDeploy({ ...base(s, starter(s), r), log: () => {} })).rejects.toThrow(/\(gone\) is missing/);
      expect(r.calls).toHaveLength(0);
    });

    it("without --site and without a served site, nothing changes from 0.8.0 (no assets, nothing remembered)", async () => {
      const dir = seedLocal();
      const s = sites();
      const r = fakeRunner(happy());
      const out = await runDeploy({ ...base(s, starter(s), r), log: () => {} });
      expect(deployOf(r)).not.toHaveProperty("assets");
      expect(Object.keys(deployOf(r).env as object)).toEqual(["DB", "MEDIA", "SITE_NAME", "PLAN"]);
      expect(readLocalState(dir)!.site).toBeUndefined();
      expect(out.site).toBeNull();
    });
  });

  it("with no .femtocms here, stops before touching Cloudflare", async () => {
    const r = fakeRunner(happy());
    const s = sites();
    await expect(runDeploy({ ...base(s, starter(s), r), log: () => {} }))
      .rejects.toThrow("No local site here. Run femtocms dev first, then femtocms deploy");
    expect(r.calls).toHaveLength(0);
  });

  it("reads the local schema with the runner in check mode before any Cloudflare call, and production's before applying migrations", async () => {
    const dir = seedLocal();
    const s = sites();
    const r = fakeRunner(happy());
    let cfCallsAtCheck: number | undefined;
    const st = starter(s, { onCheck: () => (cfCallsAtCheck = r.calls.length) });
    await runDeploy({ ...base(s, st, r), log: () => {} });
    expect(cfCallsAtCheck).toBe(0);
    expect(st.log.calls[0]).toEqual({
      config: {
        mode: "check", main: bundledPaths().main, wasm: bundledPaths().wasm, migrationsDir: bundledPaths().migrationsDir, state: join(dir, "state"),
        d1Id: "11111111-2222-3333-4444-555555555555", port: 8787, key: LOCAL_KEY, plan: "paid",
      },
      opts: { cwd: dir, foreground: false },
    });
    const order = r.order();
    expect(order[0]).toBe("auth whoami");
    expect(order.indexOf("read remote")).toBeGreaterThan(order.indexOf("d1 create --name"));
    expect(order.indexOf("read remote")).toBeLessThan(order.indexOf("d1 migrations apply"));
    expect(r.calls.some((c) => c.args.includes("--local"))).toBe(false); // cf never touches the local database
  });

  it("with no local database yet (no state/v3), the check starts no runner: there is nothing to check", async () => {
    const dir = seedLocal({}, { db: false });
    const s = sites();
    const st = starter(s);
    const out = await runDeploy({ ...base(s, st), log: () => {} });
    expect(st.log.calls).toHaveLength(0);
    expect(out.transferred).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([".gitignore", "local.json"]); // the check wrote no state files
  });

  it("deploy with an outdated local database stops before any Cloudflare call", async () => {
    const dir = seedLocal();
    const before = readLocalState(dir);
    const s = sites();
    const r = fakeRunner(happy());
    const st = starter(s, { check: { femtocmsLocal: 1, schema: "mismatch", version: null } });
    const err = await runDeploy({ ...base(s, st, r), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("rebuild (femtocms dev --reset deletes the local database)");
    expect(r.calls).toHaveLength(0); // no whoami, no D1, no R2
    expect(st.log.calls.map((c) => c.config.mode)).toEqual(["check"]);
    expect(s.calls).toHaveLength(0);
    expect(readLocalState(dir)).toEqual(before);
    expect(loadConfig().profiles).toEqual({});
  });

  it("deploy with a local database from a newer femtocms says to update, before any Cloudflare call", async () => {
    seedLocal();
    const s = sites();
    const r = fakeRunner(happy());
    const st = starter(s, { check: { femtocmsLocal: 1, schema: "newer", version: "19" } });
    await expect(runDeploy({ ...base(s, st, r), log: () => {} })).rejects.toThrow(
      "This database was made by a newer femtocms (database version 19; this one knows 18). Update femtocms (for example npx femtocms@latest). Nothing was changed.",
    );
    expect(r.calls).toHaveLength(0);
  });

  it("deploy stops on an outdated production database before applying migrations", async () => {
    const dir = seedLocal({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const before = readLocalState(dir);
    const s = sites();
    const existing = ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-cafe" }]));
    const r = fakeRunner(happy({ "d1 list": existing }), { remote: OLD_DB });
    const err = await runDeploy({ ...base(s, starter(s), r), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("femtocms --profile cafe destroy --confirm cafe, then femtocms deploy --name cafe");
    expect(r.has("r2 buckets create")).toBe(false); // nothing is created before the stop
    expect(r.has("d1 migrations apply")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(readLocalState(dir)).toEqual(before); // nothing written, the transfer mark included
    expect(loadConfig().profiles).toEqual({});
  });

  it("empty production and a running local server: exports from local, imports it into production, records the transfer", async () => {
    const dir = seedLocal();
    const s = sites();
    const st = starter(s);
    const out = await runDeploy({ ...base(s, st), log: () => {} });
    expect(out.transferred).toBe(true);
    expect(out.url).toBe(PROD);
    expect(out.mcpUrl).toBe(`${PROD}/mcp`);
    expect(st.log.starts).toHaveLength(0);

    const exp = s.calls.find((c) => c.url === `${LOCAL}/api/export`)!;
    expect(exp.auth).toBe(`Bearer ${LOCAL_KEY}`);
    const put = s.calls.find((c) => c.method === "PUT")!;
    expect(put.url).toContain(`${PROD}/api/media/${MEDIA_ID}`);
    expect(put.auth).toBe(`Bearer ${out.key}`);
    const imp = s.calls.find((c) => c.method === "POST" && c.url === `${PROD}/api/import`)!;
    expect(imp.auth).toBe(`Bearer ${out.key}`);
    expect(Object.keys(imp.body as object)).toEqual(["data"]); // no mode, no confirm
    expect((imp.body as { data: { collections: unknown[] } }).data.collections).toEqual(EXPORTED.collections);

    const local = readLocalState(dir)!;
    expect(local.production).toBe("femtocms");
    expect(Date.parse(local.transferredAt!)).not.toBeNaN();
    expect(local.key).toBe(LOCAL_KEY);
  });

  it("the transfer logs the values the local export left out", async () => {
    seedLocal();
    const one = { collection: "codes", entry: "e_000000000001", path: "data.code", message: "does not match the pattern" };
    const s = sites({ exported: { ...EXPORTED, dropped: Array.from({ length: 12 }, () => one) } });
    const lines: string[] = [];
    await runDeploy({ ...base(s, starter(s)), log: (l: string) => lines.push(l) });
    const text = lines.join("\n");
    expect(text).toContain("Left out 12 values that do not pass their fields' current definition");
    // All of them: the export deploy made is a temporary folder that is deleted afterwards.
    expect(text.split("codes e_000000000001 data.code: does not match the pattern")).toHaveLength(13);
    expect(text).not.toContain("more");
  });

  it("the transfer drops the local owner key (the one dev prints) from what production imports; other keys carry over", async () => {
    seedLocal();
    const localOwner = { id: "k_aaaaaaaaaaaa", userId: "u_owner", hash: await hashKey(LOCAL_KEY), prefix: LOCAL_KEY.slice(0, 16), createdAt: "t", revokedAt: null };
    const ownerOther = { id: "k_bbbbbbbbbbbb", userId: "u_owner", hash: await hashKey("fcms_" + "o".repeat(32)), prefix: "fcms_ooooooooooo", createdAt: "t", revokedAt: null };
    const teammate = { id: "k_cccccccccccc", userId: "u_hana00000000", hash: await hashKey("fcms_" + "h".repeat(32)), prefix: "fcms_hhhhhhhhhhh", createdAt: "t", revokedAt: null };
    const users = [{ id: "u_owner", name: "owner", role: "admin", createdAt: "t", removedAt: null }, { id: "u_hana00000000", name: "hana", role: "contributor", createdAt: "t", removedAt: null }];
    const s = sites({ exported: { ...EXPORTED, users, keys: [localOwner, ownerOther, teammate] } });
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {} });
    expect(out.transferred).toBe(true);
    const imp = s.calls.find((c) => c.method === "POST" && c.url === `${PROD}/api/import`)!;
    const data = (imp.body as { data: { users: unknown[]; keys: { id: string }[] } }).data;
    expect(data.keys.map((k) => k.id)).toEqual([ownerOther.id, teammate.id]);
    expect(JSON.stringify(imp.body)).not.toContain(localOwner.hash);
    expect(data.users).toEqual(users);
  });

  it("when the local server is not answering, starts the runner in the background for the transfer and stops it", async () => {
    const dir = seedLocal();
    const s = sites({ localUp: false });
    const st = starter(s);
    const r = fakeRunner(happy());
    const out = await runDeploy({ ...base(s, st, r), log: () => {} });
    expect(out.transferred).toBe(true);
    expect(st.log.calls.map((c) => c.config.mode)).toEqual(["check", "serve"]);
    expect(st.log.calls[1]).toEqual({
      config: {
        mode: "serve", main: bundledPaths().main, wasm: bundledPaths().wasm, migrationsDir: bundledPaths().migrationsDir, state: join(dir, "state"),
        d1Id: "11111111-2222-3333-4444-555555555555", port: 8787, key: LOCAL_KEY, plan: "paid",
      },
      opts: { cwd: dir, foreground: false },
    });
    expect(st.log.stops).toBe(1);
    expect(s.state.localUp).toBe(false);
    expect(r.calls.some((c) => c.args.includes("--local"))).toBe(false); // cf never touches the local database
    expect(s.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(readLocalState(dir)!.key).toBe(LOCAL_KEY);
  });

  it("the transfer uses the key the runner reports, saves it to local.json and leaves it out of the import", async () => {
    const dir = seedLocal();
    const NEW_KEY = "fcms_" + "n".repeat(32);
    const newOwner = { id: "k_nnnnnnnnnnnn", userId: "u_owner", hash: await hashKey(NEW_KEY), prefix: NEW_KEY.slice(0, 16), createdAt: "t", revokedAt: null };
    const s = sites({ localUp: false, exported: { ...EXPORTED, keys: [newOwner] } });
    const st = starter(s, { key: NEW_KEY });
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, st), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(s.calls.find((c) => c.url === `${LOCAL}/api/export`)!.auth).toBe(`Bearer ${NEW_KEY}`);
    const imp = s.calls.find((c) => c.method === "POST" && c.url === `${PROD}/api/import`)!;
    expect((imp.body as { data: { keys: unknown[] } }).data.keys).toEqual([]);
    expect(logs).toContain("Issued a new owner key (the saved one no longer works).");
    const local = readLocalState(dir)!;
    expect(local.key).toBe(NEW_KEY);
    expect(local.production).toBe("femtocms");
    expect(Date.parse(local.transferredAt!)).not.toBeNaN();
  });

  it("a runner that cannot start for the transfer stops deploy with its error, and nothing is marked as moved", async () => {
    const dir = seedLocal();
    const s = sites({ localUp: false });
    const st = starter(s, { fail: new Error("The local server stopped before it was ready (exit code 1). End of its output:\nboom") });
    const err = await runDeploy({ ...base(s, st), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("the local content was not moved (The local server stopped before it was ready (exit code 1)");
    expect(err?.message).toContain("boom");
    expect(s.has(`POST ${PROD}/api/import`)).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  for (const [what, prod] of [
    ["a collection", { collections: [{ name: "news" }] }],
    ["media", { media: [{ id: "m_000000000000" }] }],
    ["something in the trash", { trash: [{ type: "entry", id: "e_1" }] }],
  ] as const) {
    it(`production with ${what} is never overwritten, even without a transfer mark, and the log says to destroy and deploy again`, async () => {
      const dir = seedLocal();
      const s = sites({ prod });
      const logs: string[] = [];
      const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
      expect(out.transferred).toBe(false);
      expect(s.has(`GET ${LOCAL}/api/export`)).toBe(false);
      expect(s.has(`POST ${PROD}/api/import`)).toBe(false);
      expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
      const text = logs.join("\n");
      expect(text).toContain("run femtocms destroy --confirm femtocms, then femtocms deploy again");
      expect(text).not.toMatch(/--replace|merge/);
      const local = readLocalState(dir)!;
      expect(local.production).toBe("femtocms");
      expect(local.transferredAt).toBeUndefined();
    });
  }

  it("deploy prints notes only when production answered a version", async () => {
    seedProfile();
    seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
    const r = fakeRunner(happy());
    const s = sites({ apiVersion: () => (r.has("deploy --prebuilt") ? VERSION : "0.17.1") });
    const logs: string[] = [];
    await runDeploy({ ...base(s, starter(s), r), log: (l) => logs.push(l) });
    const expected = actionNeededLines("0.17.1", VERSION);
    expect(expected.length).toBeGreaterThan(0);
    expect(logs.slice(-expected.length)).toEqual(expected);
    // read before the migrations
    expect(s.calls.findIndex((c) => c.url === `${PROD}/api`)).toBeGreaterThanOrEqual(0);

    for (const prepare of [() => seedProfile(), () => saveConfig({ current: "femtocms", profiles: {} })]) {
      rmSync(join(proj, LOCAL_DIR), { recursive: true, force: true });
      prepare();
      seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
      const quiet = sites(); // GET /api is not answered with a version
      const lines: string[] = [];
      await runDeploy({ ...base(quiet, starter(quiet)), log: (l) => lines.push(l) });
      expect(lines.join("\n")).not.toContain("Action needed");
      expect(lines.join("\n")).not.toContain("Could not read the version");
    }
  });

  it("with transferredAt already set for a saved production, skips the emptiness check and the transfer, and says to destroy and deploy again", async () => {
    seedProfile();
    seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
    const s = sites();
    const st = starter(s);
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, st), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(false);
    expect(s.has(`GET ${PROD}/api/collections`)).toBe(false);
    expect(s.has(`GET ${PROD}/api/trash`)).toBe(false);
    expect(s.has(`GET ${LOCAL}`)).toBe(false);
    expect(st.log.starts).toHaveLength(0);
    const line = logs.find((l) => l.includes("already moved"))!;
    expect(line).toContain("2026-12-01T00:00:00.000Z");
    expect(line).toContain("run femtocms destroy --confirm femtocms, then femtocms deploy again");
    expect(line).not.toMatch(/--replace/);
    expect(readLocalState(join(proj, LOCAL_DIR))!.transferredAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("a transfer mark for a production whose profile was not saved before (destroyed elsewhere) is ignored: the empty new production gets the content", async () => {
    const dir = seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
    const s = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(s.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(logs.join("\n")).not.toContain("already moved");
    expect(readLocalState(dir)!.transferredAt).not.toBe("2026-12-01T00:00:00.000Z");
  });

  it("deploy, then destroy from this folder, then deploy again: the mark is cleared and the content moves into the new empty production", async () => {
    const dir = seedLocal();
    const s1 = sites();
    expect((await runDeploy({ ...base(s1, starter(s1)), log: () => {} })).transferred).toBe(true);

    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cwd: join(proj, "sub"), cf: d.run, log: () => {}, fetch: fakeFetch().fn });
    const cleared = readLocalState(dir)!;
    expect(cleared.production).toBeUndefined();
    expect(cleared.transferredAt).toBeUndefined();
    expect(cleared.key).toBe(LOCAL_KEY);

    const s2 = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s2, starter(s2)), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(s2.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(logs.join("\n")).not.toContain("already moved");
  });

  it("destroying another production leaves this folder's link alone", async () => {
    const dir = seedLocal({ production: "shop", transferredAt: "2026-12-01T00:00:00.000Z" });
    seedProfile();
    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cwd: proj, cf: d.run, log: () => {}, fetch: fakeFetch().fn });
    expect(readLocalState(dir)).toMatchObject({ production: "shop", transferredAt: "2026-12-01T00:00:00.000Z" });
  });

  it("leaves config.current alone and saves the production profile", async () => {
    saveConfig({ current: "other", profiles: { other: { url: "https://other.test", key: KEY } } });
    seedLocal();
    const s = sites();
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {} });
    const cfg = loadConfig();
    expect(cfg.current).toBe("other");
    expect(cfg.profiles.femtocms).toEqual({ url: PROD, key: out.key, site: { ...SITE, plan: "free" } });
  });

  it("names production by --name, else the production recorded in local.json, else femtocms", async () => {
    seedLocal({ production: "shop" });
    const shopReplies = happy({
      "d1 create --name femtocms-shop": ok(JSON.stringify({ uuid: "db-shop" })),
      "r2 buckets create --name femtocms-shop": ok("{}"),
    });
    const r1 = fakeRunner(shopReplies);
    const s = sites();
    await runDeploy({ ...base(s, starter(s), r1), log: () => {} });
    expect(r1.find("d1 create")!.args).toEqual(["d1", "create", "--name", "femtocms-shop"]);

    await expect(runDeploy({ ...base(s, starter(s)), name: "Bad Name", log: () => {} })).rejects.toThrow(/Bad Name/);
  });

  it("a move that fails while production stays empty says nothing was moved and to run femtocms deploy again, which then moves it", async () => {
    const dir = seedLocal();
    const s = sites({ localUp: false, fail: `POST ${PROD}/api/import` });
    const st = starter(s);
    const err = await runDeploy({ ...base(s, st), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(s.has(`PUT ${PROD}/api/media/${MEDIA_ID}`)).toBe(true);
    expect(err?.message).toContain(`Production "femtocms" was created at ${PROD}, but moving the local content failed (boom). Production is still empty, so nothing was moved.`);
    expect(err?.message).toContain("To retry, run femtocms deploy again");
    expect(err?.message).not.toMatch(/may now hold part|destroy/);
    expect(st.log.stops).toBe(1);
    const local = readLocalState(dir)!;
    expect(local.production).toBe("femtocms");
    expect(local.transferredAt).toBeUndefined();
    expect(loadConfig().profiles.femtocms).toBeDefined();

    const again = sites();
    const out = await runDeploy({ ...base(again, starter(again)), log: () => {} });
    expect(out.transferred).toBe(true);
    expect(again.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(readLocalState(dir)!.transferredAt).toBeDefined();
  });

  it("the move waits for a cold Worker: a plain 404 on the first media PUT and on the import is sent again, and the content arrives", async () => {
    const dir = seedLocal();
    const s = sites({ coldAt: { [`PUT ${PROD}/api/media/${MEDIA_ID}`]: 1, [`POST ${PROD}/api/import`]: 1 } });
    const waits: number[] = [];
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(waits).toEqual([2000, 2000]);
    expect(s.calls.filter((c) => c.method === "PUT" && c.url.startsWith(`${PROD}/api/media/${MEDIA_ID}?`))).toHaveLength(2);
    const imports = s.calls.filter((c) => c.method === "POST" && c.url === `${PROD}/api/import`);
    expect(imports).toHaveLength(2);
    expect((imports[1]!.body as { data: typeof EXPORTED }).data.collections).toEqual(EXPORTED.collections);
    expect(logs).toContain(`Waiting for the new Worker to answer at ${PROD}`);
    expect(readLocalState(dir)!.transferredAt).toBeDefined();
  });

  it("a femtocms JSON 404 during the move is a real answer: it is not sent again and the move fails at once", async () => {
    seedLocal();
    const s = sites({ notFoundAt: `PUT ${PROD}/api/media/${MEDIA_ID}` });
    const waits: number[] = [];
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("Not found");
    expect(err?.message).toContain("nothing was moved");
    expect(waits).toEqual([]);
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(s.has(`POST ${PROD}/api/import`)).toBe(false);
  });

  it("the move waits at most 60 s in all, then checks production again: still empty means nothing was moved", async () => {
    const dir = seedLocal();
    const s = sites({ coldAt: { [`PUT ${PROD}/api/media/${MEDIA_ID}`]: 1000 } });
    const waits: number[] = [];
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(60_000);
    expect(err?.message).toContain("HTTP 404");
    expect(err?.message).toContain("Production is still empty, so nothing was moved");
    expect(err?.message).toContain("run femtocms deploy again");
    expect(err?.message).not.toContain("may now hold part");
    expect(s.has(`POST ${PROD}/api/import`)).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("a move production refuses names the field of the refused definition", async () => {
    const dir = seedLocal();
    const s = sites({
      localUp: false, fail: `POST ${PROD}/api/import`,
      failError: { code: "validation_failed", message: "Invalid collection definition", issues: [{ path: "collections[0].href", message: "href names something the collection does not have: {author.slug}" }] },
    });
    const err = await runDeploy({ ...base(s, starter(s)), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("moving the local content failed (Invalid collection definition (collections[0].href: href names something the collection does not have: {author.slug})). Production is still empty");
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("a move whose answer was lost while production took the content: the import is not sent again, and the re-check says it most likely went through", async () => {
    const dir = seedLocal();
    const s = sites({ lostImport: "content" });
    const waits: number[] = [];
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(s.calls.filter((c) => c.method === "POST" && c.url === `${PROD}/api/import`)).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(err?.message).toContain(`Production "femtocms" was created at ${PROD}, but moving the local content failed (Could not connect to ${PROD}/api/import`);
    expect(err?.message).toContain("Production already holds content: the import most likely went through and only its answer was lost.");
    expect(err?.message).toContain("Run femtocms deploy again to finish: it moves nothing and prints the summary.");
    expect(err?.message).toContain("Only if entries are missing (check with femtocms entries list <collection>), run femtocms destroy --confirm femtocms, then femtocms deploy again");
    expect(err?.message).not.toMatch(/may now hold part|nothing was moved|The site is not empty/);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("a connection error on the import is not sent again: when production is still empty, the re-check says nothing was moved", async () => {
    seedLocal();
    const s = sites({ lostImport: "empty" });
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async () => {}, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(s.calls.filter((c) => c.method === "POST" && c.url === `${PROD}/api/import`)).toHaveLength(1);
    expect(err?.message).toContain("Could not connect");
    expect(err?.message).toContain("Production is still empty, so nothing was moved");
  });

  it("when production cannot be read after a failed move, the cautious message stays", async () => {
    seedLocal();
    const s = sites({ lostImport: "down" });
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async () => {}, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("moving the local content failed part way");
    expect(err?.message).toContain("Production may now hold part of the local content, so femtocms deploy will not move it again");
    expect(err?.message).toContain("To start over, run femtocms destroy --confirm femtocms, then femtocms deploy again");
  });

  it("when the export fails before anything reaches production, says to run femtocms deploy again", async () => {
    const dir = seedLocal();
    const s = sites({ fail: `GET ${LOCAL}/api/export` });
    const st = starter(s);
    const err = await runDeploy({ ...base(s, st), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("was not moved");
    expect(err?.message).toContain("run femtocms deploy again");
    expect(err?.message).toContain("with femtocms dev running in another terminal, run femtocms export --local --out <folder>, then femtocms import <folder>");
    expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("the result (printed as-is by --json) says that --local reaches the local site, and has no thisFolderUses", async () => {
    seedLocal();
    const s = sites();
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {}, showSummary: false });
    const json = JSON.parse(JSON.stringify(out));
    expect(json).toMatchObject({
      name: "femtocms", url: PROD, mcpUrl: `${PROD}/mcp`, transferred: true, localUrl: LOCAL,
    });
    expect(json).not.toHaveProperty("thisFolderUses");
    expect(json.localHint).toContain("--local");
    expect(json.localHint).toContain(LOCAL);
  });

  it("waits for a new Worker that answers 404 at first (workers.dev not up yet), then moves the content", async () => {
    seedLocal();
    const s = sites({ notUpFor: 3 });
    const waits: number[] = [];
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(waits).toEqual([2000, 2000, 2000]);
    expect(logs.filter((l) => l.startsWith("Waiting for the new Worker to answer"))).toEqual([`Waiting for the new Worker to answer at ${PROD}`]);
  });

  describe("production client headers (headersForUrl) and --new-owner-key", () => {
    const SECRET = "s3cr3t-VALUE-9f2c";
    const HEADERS = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": SECRET };
    /** `sites` behind a fetch that notes which of the production calls carried the profile headers. */
    function watched(s: ReturnType<typeof sites>) {
      const seen: { at: string; headers: boolean }[] = [];
      const fn = (async (input: URL | string, init?: RequestInit) => {
        const url = new URL(String(input));
        seen.push({ at: `${url.origin}${url.pathname}`, headers: new Headers(init?.headers).get("cf-access-client-secret") === SECRET });
        return s.fn(input, init);
      }) as unknown as typeof fetch;
      return { seen, fn };
    }

    it("the emptiness check carries the saved headers when the saved URL is the production URL", async () => {
      seedLocal();
      seedProfile({ url: PROD, headers: HEADERS });
      const s = sites();
      const w = watched(s);
      await runDeploy({ ...base(s, starter(s)), fetch: w.fn, log: () => {} });
      expect(w.seen.filter((c) => c.at === `${PROD}/api/collections`)).toEqual([{ at: `${PROD}/api/collections`, headers: true }]);
      expect(loadConfig().profiles.femtocms!.headers).toEqual(HEADERS);
    });

    it("the headers never go to another origin: a saved workers.dev URL that moved gets the new one without them", async () => {
      seedLocal();
      seedProfile({ url: "https://old.me.workers.dev", headers: HEADERS });
      const s = sites();
      const w = watched(s);
      await runDeploy({ ...base(s, starter(s)), fetch: w.fn, log: () => {} });
      const prod = w.seen.filter((c) => c.at.startsWith(PROD));
      expect(prod.length).toBeGreaterThan(0);
      expect(prod.every((c) => !c.headers)).toBe(true);
      expect(loadConfig().profiles.femtocms).toMatchObject({ url: PROD, headers: HEADERS });
    });

    it("--new-owner-key goes through runDeploy: the saved key is not checked, a new owner key is registered and saved", async () => {
      seedLocal();
      seedProfile({ url: PROD });
      const s = sites();
      const r = fakeRunner(happy());
      const out = await runDeploy({ ...base(s, starter(s), r), log: () => {}, newOwnerKey: true });
      expect(out.keyIsNew).toBe(true);
      expect(out.key).not.toBe(KEY);
      expect(s.calls.some((c) => c.url === `${PROD}/api/me`)).toBe(false);
      expect(r.has("d1 raw")).toBe(true);
      expect(loadConfig().profiles.femtocms!.key).toBe(out.key);
    });
  });

  it("waits through network errors too", async () => {
    seedLocal();
    const s = sites({ notUpFor: 2, notUpAs: "network" });
    const out = await runDeploy({ ...base(s, starter(s)), sleep: async () => {}, log: () => {} });
    expect(out.transferred).toBe(true);
  });

  it("gives up after a minute of 404s for the new version and another for the emptiness check, with the usual message, moving nothing", async () => {
    const dir = seedLocal();
    const s = sites({ notUpFor: 1000 });
    const waits: number[] = [];
    const logs: string[] = [];
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: (l) => logs.push(l) }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("checking whether it is empty failed");
    expect(err?.message).toContain("not moved");
    expect(logs).toContain(`The new version (${VERSION}) does not answer everywhere at ${PROD} yet (last answer: HTTP 404, not JSON); continuing`);
    // Two waits, one waiting line.
    expect(logs.filter((l) => l.startsWith("Waiting for the new Worker"))).toEqual([`Waiting for the new Worker to answer at ${PROD}`]);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(120_000);
    expect(s.has(`GET ${LOCAL}/api/export`)).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("the emptiness check does not wait on a femtocms JSON 404 (only on the platform's own 404 page)", async () => {
    seedLocal();
    const s = sites({ notFoundAt: `GET ${PROD}/api/collections` });
    const waits: number[] = [];
    const err = await runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("checking whether it is empty failed (Not found)");
    expect(waits).toEqual([]);
    expect(s.calls.filter((c) => c.url === `${PROD}/api/collections`)).toHaveLength(1);
  });

  it("does not wait on other errors (a 500 fails at once)", async () => {
    seedLocal();
    const s = sites({ fail: `GET ${PROD}/api/collections` });
    const waits: number[] = [];
    await expect(runDeploy({ ...base(s, starter(s)), sleep: async (ms: number) => { waits.push(ms); }, log: () => {} })).rejects.toThrow(/not moved/);
    expect(waits).toEqual([]);
  });

  it("when checking whether production is empty fails, moves nothing and throws", async () => {
    const dir = seedLocal();
    const s = sites({ fail: `GET ${PROD}/api/trash` });
    await expect(runDeploy({ ...base(s, starter(s)), log: () => {} })).rejects.toThrow(/not moved/);
    expect(s.has(`GET ${LOCAL}/api/export`)).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
    expect(readLocalState(dir)!.production).toBe("femtocms");
  });

  it("the summary names the site without a confirm hint", () => {
    const out = {
      name: "femtocms", url: PROD, key: KEY, mcpUrl: `${PROD}/mcp`, keyIsNew: false, transferred: false,
      localUrl: LOCAL, localHint: "", site: null,
    };
    const text = deploySummaryLines(out).join("\n");
    expect(text).toContain("Site name: femtocms");
    expect(text).not.toContain("--confirm in trash empty");
  });

  it("the summary says to replace the local URL in the pages and run check, the production URL, the CLI line for terminal AIs, and which site this folder now uses", async () => {
    seedLocal();
    writeFileSync(join(proj, "index.html"), '<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    const original = readFileSync(join(proj, "index.html"), "utf8");
    const s = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
    expect(out).not.toHaveProperty("localUrlFiles");
    const text = logs.join("\n");
    expect(text).toContain(`API URL:   ${PROD}`);
    expect(text).toContain(`Replace ${LOCAL} in your pages with ${PROD}, then run femtocms check <pages>.`);
    expect(text).not.toContain("  index.html");
    expect(text).toContain("AIs with a terminal (Claude Code, Codex, ...): femtocms commands in this folder now use the production site.");
    expect(text).not.toMatch(/claude mcp add|Authorization: Bearer/);
    expect(text).toContain(`claude.ai / ChatGPT: add ${PROD}/mcp as a custom connector and paste your key when asked.`);
    expect(text).toMatch(/this folder.*production site "femtocms"/i);
    expect(text).toContain("--local");
    expect(readFileSync(join(proj, "index.html"), "utf8")).toBe(original); // never rewritten
  });

  it("showSummary: false keeps the summary out of the log", async () => {
    seedLocal();
    const s = sites();
    const logs: string[] = [];
    await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l), showSummary: false });
    expect(logs.join("\n")).not.toContain("Admin key:");
  });
});

describe("deploy keeps the profile's URL and headers, and stops when the saved key's place is refused", () => {
  const SECRET = "s3cr3t-VALUE-9f2c";
  const HEADERS = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": SECRET };
  const WORKERS_DEV = "https://femtocms.me.workers.dev";
  const CUSTOM = "https://admin.example.com";
  /** The site record provision saves for a Workers Free account (the plan is detected). */
  const SAVED_SITE = { ...SITE, plan: "free" };
  const reuse = () => happy({
    "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])),
    "r2 buckets list": buckets("femtocms-femtocms"),
  });

  /** A fetch that records each call's origin, path and whether the profile headers came along; `me` answers GET /api/me. */
  function spy(me: () => Response = () => Response.json({ user: { id: "u_owner", name: "owner", role: "admin" } })) {
    const calls: { at: string; headers: boolean }[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ at: `${url.origin}${url.pathname}`, headers: new Headers(init?.headers).get("cf-access-client-secret") === SECRET });
      if (url.pathname.endsWith("/api")) return Response.json({ name: "femtocms", site: "femtocms", version: VERSION });
      if (url.pathname.endsWith("/api/me")) return me();
      return Response.json({ items: [] });
    }) as unknown as typeof fetch;
    return { calls, fn };
  }
  const keyWhere = () => Response.json(
    { error: { code: "key_where", message: "This API key cannot be used from here", hint: "Seen from IP 198.51.100.9 on host admin.example.com. This key may be used only from some IP ranges: use it from there, or ask a manager or admin." } },
    { status: 403 },
  );

  it("a custom URL is kept, with its headers; the key check runs there with them, the wait for the new Worker at workers.dev without", async () => {
    seedProfile({ url: CUSTOM, headers: HEADERS });
    const f = spy();
    const out = await provision({ name: "femtocms", cf: fakeRunner(reuse()).run, log: () => {}, fetch: f.fn });
    expect(out.url).toBe(CUSTOM);
    expect(out.mcpUrl).toBe(`${CUSTOM}/mcp`);
    expect(out.keyIsNew).toBe(false);
    expect(f.calls.map((c) => `${c.at} ${c.headers}`)).toEqual([`${CUSTOM}/api true`, `${WORKERS_DEV}/api false`, `${CUSTOM}/api true`, `${CUSTOM}/api/me true`]);
    expect(loadConfig().profiles.femtocms).toEqual({ url: CUSTOM, key: KEY, site: SAVED_SITE, headers: HEADERS });
  });

  it("a saved URL that answers as another site is not kept: the key is not checked there, the profile gets the workers.dev URL and a new owner key", async () => {
    saveConfig({ current: "femtocms", profiles: { femtocms: { url: CUSTOM, key: KEY, headers: HEADERS } } }); // a plain login: no site
    const seen: string[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push(`${url.origin}${url.pathname}`);
      if (url.pathname === "/api") return Response.json({ name: "femtocms", site: url.origin === CUSTOM ? "someone-else" : "femtocms", version: VERSION });
      if (url.origin === CUSTOM) throw new Error(`the other site must not be asked for ${url.pathname}`);
      return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
    }) as unknown as typeof fetch;
    const out = await provision({ name: "femtocms", cf: fakeRunner(reuse()).run, log: () => {}, fetch: fn });
    expect(out.url).toBe(WORKERS_DEV);
    expect(out.keyIsNew).toBe(true);
    expect(seen.filter((c) => c.startsWith(CUSTOM) && !c.endsWith("/api"))).toEqual([]);
    expect(loadConfig().profiles.femtocms).toEqual({ url: WORKERS_DEV, key: out.key, site: SAVED_SITE, headers: HEADERS });
  });

  it("a workers.dev URL is refreshed from the deploy output; its headers stay in the profile but go only to the profile's own origin", async () => {
    seedProfile({ url: "https://old.me.workers.dev", headers: HEADERS });
    const f = spy();
    const out = await provision({ name: "femtocms", cf: fakeRunner(reuse()).run, log: () => {}, fetch: f.fn });
    expect(out.url).toBe(WORKERS_DEV);
    expect(f.calls.map((c) => `${c.at} ${c.headers}`)).toEqual(["https://old.me.workers.dev/api true", `${WORKERS_DEV}/api false`, `${WORKERS_DEV}/api/me false`]);
    expect(loadConfig().profiles.femtocms).toEqual({ url: WORKERS_DEV, key: KEY, site: SAVED_SITE, headers: HEADERS });
  });

  it("only workers.dev and its subdomains are refreshed: a host that merely ends in the same letters is a custom URL", async () => {
    for (const [saved, kept] of [
      ["https://workers.dev", false], ["https://x.workers.dev", false], ["https://a.b.workers.dev:8443", false],
      ["https://notworkers.dev", true], ["https://workers.dev.example.com", true], ["https://example.com/femtocms", true],
    ] as const) {
      seedProfile({ url: saved });
      const out = await provision({ name: "femtocms", cf: fakeRunner(reuse()).run, log: () => {}, fetch: spy().fn });
      expect(out.url, saved).toBe(kept ? saved : WORKERS_DEV);
    }
  });

  it("a saved key refused for its place stops the deploy after the Worker is deployed: no new owner key, the profile is untouched", async () => {
    seedProfile({ url: CUSTOM, headers: HEADERS });
    const r = fakeRunner(reuse());
    const e = await provision({ name: "femtocms", cf: r.run, log: () => {}, fetch: spy(keyWhere).fn }).catch((x: Error) => x);
    expect((e as Error).message).toBe(
      'The Worker is deployed, but the saved key of profile "femtocms" cannot be used from here: Seen from IP 198.51.100.9 on host admin.example.com. ' +
        "This key may be used only from some IP ranges: use it from there, or ask a manager or admin. " +
        "Run femtocms deploy again from a place the key allows, or run femtocms deploy --new-owner-key to register another owner key with no rule (revoke the old one later with femtocms keys revoke).",
    );
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(r.has("d1 raw")).toBe(false);
    expect(loadConfig().profiles.femtocms).toEqual({ url: CUSTOM, key: KEY, site: SITE, headers: HEADERS });
    expect((e as Error).message).not.toContain(SECRET);
    expect((e as Error).message).not.toContain(KEY);
  });

  it("another 403 (not key_where) still registers a new owner key, as before", async () => {
    seedProfile();
    const r = fakeRunner(reuse());
    const out = await provision({
      name: "femtocms", cf: r.run, log: () => {},
      fetch: spy(() => Response.json({ error: { code: "forbidden", message: "no" } }, { status: 403 })).fn,
    });
    expect(out.keyIsNew).toBe(true);
    expect(r.has("d1 raw")).toBe(true);
  });

  it("a redirect at the kept URL (headers not accepted) stops with what to check, without a value", async () => {
    seedProfile({ url: CUSTOM, headers: HEADERS });
    const e = await provision({
      name: "femtocms", cf: fakeRunner(reuse()).run, log: () => {},
      fetch: spy(() => new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/login" } })).fn,
    }).catch((x: Error) => x);
    expect((e as Error).message).toContain("Could not verify the saved key at https://admin.example.com");
    expect((e as Error).message).toContain("HTTP 302");
    expect((e as Error).message).toContain("Redirects are not followed when a profile has headers.");
    expect((e as Error).message).not.toContain(SECRET);
  });

  it("--new-owner-key skips the check and registers a new owner key with no rule, saved in the profile (even where the old key is refused)", async () => {
    seedProfile({ url: CUSTOM, headers: HEADERS });
    const r = fakeRunner(reuse());
    const f = spy(keyWhere);
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, log: (l) => logs.push(l), fetch: f.fn, newOwnerKey: true });
    expect(out.keyIsNew).toBe(true);
    expect(out.key).not.toBe(KEY);
    expect(f.calls.some((c) => c.at.endsWith("/api/me"))).toBe(false);
    expect(r.find("d1 raw")!.args[4]).toMatch(/SELECT 'u_owner', 'owner', 'admin'/);
    expect(loadConfig().profiles.femtocms).toEqual({ url: CUSTOM, key: out.key, site: SAVED_SITE, headers: HEADERS });
    expect(logs.join("\n")).toContain("Creating the owner key");
    expect(logs.join("\n")).not.toContain(KEY);
  });
});

describe("profile headers", () => {
  const SECRET = "s3cr3t-VALUE-9f2c";
  const HEADERS = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": SECRET };
  const URL_ = "https://femtocms.me.workers.dev";

  /** A fetch that answers like a current site and records each call's path and whether the profile headers came along. */
  function spy() {
    const calls: { path: string; method: string; headers: boolean; manual: boolean }[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const h = new Headers(init?.headers);
      calls.push({ path, method: init?.method ?? "GET", headers: h.get("cf-access-client-secret") === SECRET, manual: init?.redirect === "manual" });
      if (path === "/api") return Response.json({ name: "femtocms", site: "femtocms", version: VERSION });
      if (path === "/api/me") return Response.json({ user: { id: "u_owner", name: "owner", role: "admin" } });
      return Response.json({ items: [] });
    }) as unknown as typeof fetch;
    return { calls, fn };
  }

  it("deploy: the version read and the saved-key check carry them; the wait for the new Worker does not", async () => {
    seedProfile({ headers: HEADERS });
    const r = fakeRunner(happy({
      "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])),
      "r2 buckets list": buckets("femtocms-femtocms"),
    }));
    const f = spy();
    const out = await provision({ name: "femtocms", cf: r.run, log: () => {}, fetch: f.fn });
    expect(out.keyIsNew).toBe(false);
    expect(f.calls.map((c) => `${c.path} ${c.headers}`)).toEqual(["/api true", "/api false", "/api/me true"]);
    expect(f.calls.filter((c) => c.headers).every((c) => c.manual)).toBe(true);
  });

  it("deploy: a saved profile with invalid headers stops before anything changes, without the value", async () => {
    seedProfile({ headers: { Authorization: SECRET } });
    const r = fakeRunner(happy());
    const e = await provision({ name: "femtocms", cf: r.run, log: () => {}, fetch: spy().fn }).catch((x: Error) => x);
    expect((e as Error).message).toBe('The profile "femtocms": femtocms sets Authorization itself, so it cannot be a profile header (the key goes in --key)');
    expect(r.calls).toHaveLength(0);
  });

  it("upgrade: the version read before the migrations carries them", async () => {
    seedProfile({ headers: HEADERS });
    const r = fakeRunner({ "deploy --prebuilt": ok(URL_), "d1 migrations apply": ok(), "d1 raw": ok(), "accounts subscriptions get": ok("[]") }, { remote: CURRENT_DB });
    const f = spy();
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {}, fetch: f.fn });
    expect(f.calls.map((c) => `${c.path} ${c.headers}`)).toEqual(["/api true", "/api false"]);
  });

  it("upgrade: the wait for the new Worker polls the workers.dev address cf printed, not the profile's custom URL (behind Access it would never answer)", async () => {
    seedProfile({ url: "https://admin.example.com", headers: HEADERS });
    const r = fakeRunner({ "deploy --prebuilt": ok(URL_), "d1 migrations apply": ok(), "d1 raw": ok(), "accounts subscriptions get": ok("[]") }, { remote: CURRENT_DB });
    const at: string[] = [];
    const logs: string[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      at.push(`${url.origin}${url.pathname} ${new Headers(init?.headers).get("cf-access-client-secret") === SECRET}`);
      return url.origin === URL_ ? Response.json({ name: "femtocms", version: VERSION }) : new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const out = await runUpgrade({ profile: "femtocms", cf: r.run, log: (l) => logs.push(l), fetch: fn, sleep: async () => { throw new Error("must not wait"); } });
    expect(at).toEqual(["https://admin.example.com/api true", `${URL_}/api false`]);
    expect(logs.join("\n")).not.toContain("does not answer");
    expect(out.url).toBe("https://admin.example.com");
    expect(logs).toContain("Updated: https://admin.example.com");
  });

  it("destroy: emptying the site carries them", async () => {
    seedProfile({ headers: HEADERS });
    const r = fakeRunner({ "workers delete": ok("Deleted femtocms"), "d1 delete": ok(), "r2 buckets delete": ok() });
    const f = spy();
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, log: () => {}, fetch: f.fn });
    expect(f.calls.map((c) => `${c.method} ${c.path} ${c.headers}`)).toEqual(["POST /api/reset true", "DELETE /api/trash true"]);
  });
});
