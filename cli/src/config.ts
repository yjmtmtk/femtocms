import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isObject } from "../../worker/src/core/ids";
import type { Plan } from "../../worker/src/core/plan";
import { findLocalDir, localUrl, readLocalState } from "./deploy/local";
import { checkHeaders, parseHeadersEnv } from "./headers";

export interface Profile {
  url: string;
  key: string;
  /** Sent on every request to this site (an Access service token in front of it): `login --header`, FEMTOCMS_HEADERS. Absent when none. Values are secrets. */
  headers?: Record<string, string>;
  site?: {
    workerName: string;
    d1Id: string;
    bucket: string;
    accountId: string;
    /**
     * The Workers plan the last deploy or upgrade detected or was given with --plan. Read by commands that write the
     * Build Output again without detecting (webhook), and by deploy and upgrade when the detection fails.
     */
    plan?: Plan;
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
  if (!isObject(parsed) || (parsed.profiles !== undefined && !isObject(parsed.profiles))) {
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

/**
 * The headers of a profile read from the file, checked (a hand-edited file must not send what login would refuse); undefined
 * when it has none. Throws a message that names the profile, never a value.
 */
export function profileHeaders(name: string, profile: Profile): Record<string, string> | undefined {
  if (profile.headers === undefined) return undefined;
  const headers = checkHeaders(profile.headers, { kind: "profile", name });
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/** `profileHeaders`, but only for a `url` on the profile's own site (same origin): a Worker's other address never gets a header meant for the first. */
export function headersForUrl(name: string, profile: Profile, url: string): Record<string, string> | undefined {
  const headers = profileHeaders(name, profile);
  return headers && new URL(url).origin === new URL(profile.url).origin ? headers : undefined;
}

/** The profile saved under `name`, or undefined (an inherited key such as "constructor" is never a profile). */
export function savedProfile(config: ConfigFile, name: string): Profile | undefined {
  return Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
}

function lookup(config: ConfigFile, name: string): Profile {
  const profile = savedProfile(config, name);
  if (!profile) {
    throw new Error(`The profile "${name}" is not saved. Save it with femtocms login --name ${name}`);
  }
  const { headers: _, ...rest } = profile;
  const headers = profileHeaders(name, profile);
  return headers ? { ...rest, headers } : rest;
}

/** A resolved connection. `local` is true for the local site started by femtocms dev (a saved profile may be named "local" too). */
export interface Connection { name: string; profile: Profile; local?: true }

/** The connection `.femtocms/` selects, or undefined when there is no usable one here. */
function fromLocalDir(cwd: string, forceLocal: boolean | undefined): Connection | undefined {
  const dir = findLocalDir(cwd);
  const local = dir ? readLocalState(dir) : undefined;
  if (!local) return undefined;
  if (forceLocal || !local.production) return { name: "local", profile: { url: localUrl(local), key: local.key }, local: true };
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
}): Connection {
  const { FEMTOCMS_URL: envUrl, FEMTOCMS_KEY: envKey, FEMTOCMS_HEADERS: envHeaders } = opts.env;
  if (envHeaders && !(envUrl && envKey)) {
    throw new Error("FEMTOCMS_HEADERS is read only with FEMTOCMS_URL and FEMTOCMS_KEY; set both, or unset FEMTOCMS_HEADERS");
  }
  if (envUrl && envKey) {
    const headers = envHeaders ? parseHeadersEnv(envHeaders) : {};
    return { name: "env", profile: { url: envUrl, key: envKey, ...(Object.keys(headers).length > 0 ? { headers } : {}) } };
  }

  if (opts.profile) return { name: opts.profile, profile: lookup(loadConfig(), opts.profile) };

  if (opts.local) {
    const forced = fromLocalDir(opts.cwd, true);
    if (!forced) throw new Error("No local site here. Run femtocms dev first");
    return forced;
  }

  const fromDir = fromLocalDir(opts.cwd, false);
  if (fromDir) return fromDir;

  const config = loadConfig();
  if (config.current) return { name: config.current, profile: lookup(config, config.current) };

  throw new Error("No site is configured. Run femtocms dev (then femtocms deploy to publish), or femtocms login to use an existing site");
}
