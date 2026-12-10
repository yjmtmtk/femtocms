import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "./site-config";

/** The project folder that holds everything `femtocms dev` needs; it git-ignores itself. */
export const LOCAL_DIR = ".femtocms";

export interface LocalState {
  version: 1;
  /** Id of the local D1 database; wrangler dev finds the state `cf d1 ... --local` wrote under this id. */
  d1Id: string;
  /** Admin API key for the local site. */
  key: string;
  port: number;
  /** Profile name of the production site this local site was transferred to (or came from). */
  production?: string;
  transferredAt?: string;
}

const STATE_FILE = "local.json";

/** Walks up from cwd, like femtocms.json, to the nearest `.femtocms` folder. */
export function findLocalDir(cwd: string): string | undefined {
  let dir = resolve(cwd);
  const root = parse(dir).root;
  for (;;) {
    const candidate = join(dir, LOCAL_DIR);
    if (existsSync(candidate)) return candidate;
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

/** Creates `<cwd>/.femtocms/` (with a `.gitignore` of `*`, so the key and DB never get committed) and returns it. */
export function ensureLocalDir(cwd: string): string {
  const dir = join(resolve(cwd), LOCAL_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
  return dir;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function readLocalState(dir: string): LocalState | undefined {
  const path = join(dir, STATE_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${path}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never echo file contents: they hold the API key.
    throw new Error(`${path} is corrupt (it is not valid JSON). Fix it, or delete the ${LOCAL_DIR} folder to start over`);
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.d1Id !== "string" ||
    typeof parsed.key !== "string" ||
    typeof parsed.port !== "number" ||
    !Number.isInteger(parsed.port) ||
    parsed.port < 1 ||
    parsed.port > 65535 ||
    (parsed.production !== undefined && typeof parsed.production !== "string") ||
    (parsed.transferredAt !== undefined && typeof parsed.transferredAt !== "string")
  ) {
    throw new Error(`${path} has an invalid format. Fix it, or delete the ${LOCAL_DIR} folder to start over`);
  }
  const state: LocalState = { version: 1, d1Id: parsed.d1Id, key: parsed.key, port: parsed.port };
  if (parsed.production !== undefined) state.production = parsed.production;
  if (parsed.transferredAt !== undefined) state.transferredAt = parsed.transferredAt;
  return state;
}

export function writeLocalState(dir: string, s: LocalState): void {
  const path = join(dir, STATE_FILE);
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600); // writeFileSync's mode is subject to umask and ignored for an existing file
}

export function localUrl(s: LocalState): string {
  return `http://127.0.0.1:${s.port}`;
}

/** Where `cf d1 migrations apply --local` and `wrangler dev` both persist D1 and R2 state. */
export function stateDir(dir: string): string {
  return join(dir, "state");
}

/**
 * Writes `<dir>/wrangler.json` for `wrangler dev --config`: the bundled worker with local D1 / R2 bindings.
 * The D1 `database_id` must equal the id the migrations were applied under, or dev would see an empty database.
 */
export function writeDevConfig(dir: string, s: LocalState): string {
  const path = join(dir, "wrangler.json");
  const config = {
    name: "femtocms-local",
    main: bundledPaths().main,
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: COMPATIBILITY_FLAGS,
    d1_databases: [{ binding: "DB", database_name: "femtocms-local", database_id: s.d1Id }],
    r2_buckets: [{ binding: "MEDIA", bucket_name: "femtocms-local" }],
    vars: { SITE_NAME: "local" },
  };
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  return path;
}
