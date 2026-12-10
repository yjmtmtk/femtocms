import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { findLocalDir, localUrl, readLocalState } from "./deploy/local";

export interface Profile {
  url: string;
  key: string;
  site?: {
    workerName: string;
    d1Name: string;
    d1Id: string;
    bucket: string;
    accountId: string;
    domain?: string;
    /** Comma-separated CORS allow-list written as the Worker's CORS_ORIGINS; absent means every origin. */
    corsOrigins?: string;
  };
}

export interface ConfigFile {
  current?: string;
  profiles: Record<string, Profile>;
}

/** Profile names become object keys and appear in file names, so keep them boring. */
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function configPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg ? xdg : join(homedir(), ".config");
  return join(base, "femtocms", "config.json");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function loadConfig(): ConfigFile {
  const path = configPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { profiles: {} };
    throw new Error(`Could not read the config file ${path}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never echo file contents: they hold API keys.
    throw new Error(`The config file ${path} is corrupt (it is not valid JSON). Fix it, or delete it and run femtocms login again`);
  }
  if (!isRecord(parsed) || (parsed.profiles !== undefined && !isRecord(parsed.profiles))) {
    throw new Error(`The config file ${path} has an invalid format`);
  }
  const config: ConfigFile = { profiles: (parsed.profiles ?? {}) as Record<string, Profile> };
  if (typeof parsed.current === "string") config.current = parsed.current;
  return config;
}

export function saveConfig(c: ConfigFile): void {
  const path = configPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.config.json.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600); // writeFileSync's mode is subject to umask
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function lookup(config: ConfigFile, name: string): Profile {
  const profile = Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
  if (!profile) {
    throw new Error(`The profile "${name}" is not saved. Save it with femtocms login --name ${name}`);
  }
  return profile;
}

function findProjectFile(cwd: string): string | undefined {
  let dir = resolve(cwd);
  const root = parse(dir).root;
  for (;;) {
    const candidate = join(dir, "femtocms.json");
    if (existsSync(candidate)) return candidate;
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

/** The connection `.femtocms/` selects, or undefined when there is no usable one here. */
function fromLocalDir(cwd: string, forceLocal: boolean | undefined): { name: string; profile: Profile } | undefined {
  const dir = findLocalDir(cwd);
  const local = dir ? readLocalState(dir) : undefined;
  if (!local) return undefined;
  if (forceLocal || !local.production) return { name: "local", profile: { url: localUrl(local), key: local.key } };
  const config = loadConfig();
  if (!Object.hasOwn(config.profiles, local.production)) {
    throw new Error(
      `The local site is linked to the profile "${local.production}", which is not saved. Use --local for the local site, or run femtocms deploy again`,
    );
  }
  return { name: local.production, profile: lookup(config, local.production) };
}

export function resolveProfile(opts: {
  profile?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Force the local site started by femtocms dev (environment and --profile still win). */
  local?: boolean;
}): { name: string; profile: Profile } {
  const { FEMTOCMS_URL: envUrl, FEMTOCMS_KEY: envKey } = opts.env;
  if (envUrl && envKey) return { name: "env", profile: { url: envUrl, key: envKey } };

  if (opts.profile) return { name: opts.profile, profile: lookup(loadConfig(), opts.profile) };

  // An explicit --local outranks femtocms.json; otherwise femtocms.json comes first.
  if (opts.local) {
    const forced = fromLocalDir(opts.cwd, true);
    if (!forced) throw new Error("No local site here. Run femtocms dev first");
    return forced;
  }

  const projectFile = findProjectFile(opts.cwd);
  if (projectFile) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(projectFile, "utf8"));
    } catch {
      throw new Error(`Could not parse ${projectFile} as JSON`);
    }
    if (isRecord(parsed)) {
      if (typeof parsed.profile === "string") {
        return { name: parsed.profile, profile: lookup(loadConfig(), parsed.profile) };
      }
      if (typeof parsed.url === "string" && typeof parsed.key === "string") {
        return { name: "femtocms.json", profile: { url: parsed.url, key: parsed.key } };
      }
    }
    throw new Error(`${projectFile} must contain either "profile", or both "url" and "key"`);
  }

  const fromDir = fromLocalDir(opts.cwd, false);
  if (fromDir) return fromDir;

  const config = loadConfig();
  if (config.current) return { name: config.current, profile: lookup(config, config.current) };

  throw new Error("No site is configured. Run femtocms init or femtocms login");
}
