import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configPath, loadConfig, resolveProfile, saveConfig } from "../src/config";
import { ensureLocalDir, writeLocalState, type LocalState } from "../src/deploy/local";

let tmp: string;
let savedXdg: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "femtocms-cfg-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
});
afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(tmp, { recursive: true, force: true });
});

describe("configPath / loadConfig / saveConfig", () => {
  it("points to femtocms/config.json under XDG_CONFIG_HOME", () => {
    expect(configPath()).toBe(join(tmp, "xdg", "femtocms", "config.json"));
  });

  it("uses ~/.config when XDG_CONFIG_HOME is not set", () => {
    delete process.env.XDG_CONFIG_HOME;
    expect(configPath().endsWith(join(".config", "femtocms", "config.json"))).toBe(true);
  });

  it("returns an empty config when the file does not exist", () => {
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it("can be saved and read back", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "k" } } });
    expect(loadConfig()).toEqual({ current: "a", profiles: { a: { url: "https://a", key: "k" } } });
  });

  it("saves the config file with mode 0600 and the directory with 0700", () => {
    saveConfig({ profiles: { a: { url: "https://a", key: "k" } } });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(configPath())).mode & 0o777).toBe(0o700);
  });

  it("keeps mode 0600 when overwritten and leaves no temporary file", () => {
    saveConfig({ profiles: {} });
    saveConfig({ profiles: { a: { url: "https://a", key: "k" } } });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(configPath()))).toEqual(["config.json"]);
  });

  it("reports corrupt JSON with a clear error (without including the key)", () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), "{ not json");
    expect(() => loadConfig()).toThrow(/config\.json/);
  });
});

describe("resolveProfile", () => {
  const env = {};

  it("environment variables take precedence", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://cfg", key: "cfgkey" } } });
    const r = resolveProfile({
      profile: "a",
      cwd: tmp,
      env: { FEMTOCMS_URL: "https://a", FEMTOCMS_KEY: "k" },
    });
    expect(r.profile).toEqual({ url: "https://a", key: "k" });
  });

  it("a URL alone is not treated as environment configuration", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://cfg", key: "cfgkey" } } });
    const r = resolveProfile({ cwd: tmp, env: { FEMTOCMS_URL: "https://a" } });
    expect(r.name).toBe("a");
  });

  it("--profile takes precedence over femtocms.json and current", () => {
    saveConfig({
      current: "a",
      profiles: { a: { url: "https://a", key: "ka" }, b: { url: "https://b", key: "kb" } },
    });
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ profile: "a" }));
    const r = resolveProfile({ profile: "b", cwd: tmp, env });
    expect(r).toEqual({ name: "b", profile: { url: "https://b", key: "kb" } });
  });

  it("an unknown --profile is an error", () => {
    expect(() => resolveProfile({ profile: "nope", cwd: tmp, env })).toThrow(/nope/);
  });

  it("uses the profile from a femtocms.json in a parent directory", () => {
    saveConfig({
      current: "a",
      profiles: { a: { url: "https://a", key: "ka" }, b: { url: "https://b", key: "kb" } },
    });
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ profile: "b" }));
    const sub = join(tmp, "sub", "deeper");
    mkdirSync(sub, { recursive: true });
    const r = resolveProfile({ cwd: sub, env });
    expect(r).toEqual({ name: "b", profile: { url: "https://b", key: "kb" } });
  });

  it("femtocms.json can hold url and key directly", () => {
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ url: "https://x", key: "kx" }));
    const r = resolveProfile({ cwd: tmp, env });
    expect(r.profile).toEqual({ url: "https://x", key: "kx" });
  });

  it("is an error when femtocms.json points to an unknown profile", () => {
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ profile: "ghost" }));
    expect(() => resolveProfile({ cwd: tmp, env })).toThrow(/ghost/);
  });

  it("falls back to current", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" } } });
    expect(resolveProfile({ cwd: tmp, env })).toEqual({
      name: "a",
      profile: { url: "https://a", key: "ka" },
    });
  });

  it("with none of them, errors and points to init / login", () => {
    expect(() => resolveProfile({ cwd: tmp, env })).toThrow(/femtocms init.*femtocms login/);
  });
});

describe("resolveProfile with a .femtocms/ folder", () => {
  const env = {};
  const state: LocalState = { version: 1, d1Id: "d1", key: "localkey", port: 8799 };
  const localProfile = { url: "http://127.0.0.1:8799", key: "localkey" };

  function seedLocal(dir: string, s: Partial<LocalState> = {}): void {
    writeLocalState(ensureLocalDir(dir), { ...state, ...s });
  }

  it("uses the local site when .femtocms has no production profile", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" } } });
    seedLocal(tmp);
    expect(resolveProfile({ cwd: tmp, env })).toEqual({ name: "local", profile: localProfile });
  });

  it("uses the saved production profile when .femtocms has one", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" }, shop: { url: "https://shop", key: "ks" } } });
    seedLocal(tmp, { production: "shop" });
    expect(resolveProfile({ cwd: tmp, env })).toEqual({ name: "shop", profile: { url: "https://shop", key: "ks" } });
  });

  it("local: true picks the local site even when production is set", () => {
    saveConfig({ profiles: { shop: { url: "https://shop", key: "ks" } } });
    seedLocal(tmp, { production: "shop" });
    expect(resolveProfile({ cwd: tmp, env, local: true })).toEqual({ name: "local", profile: localProfile });
  });

  it("femtocms.json beats .femtocms", () => {
    saveConfig({ profiles: { b: { url: "https://b", key: "kb" } } });
    seedLocal(tmp);
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ profile: "b" }));
    expect(resolveProfile({ cwd: tmp, env }).name).toBe("b");
  });

  it("local: true beats femtocms.json", () => {
    saveConfig({ profiles: { b: { url: "https://b", key: "kb" } } });
    seedLocal(tmp);
    writeFileSync(join(tmp, "femtocms.json"), JSON.stringify({ profile: "b" }));
    expect(resolveProfile({ cwd: tmp, env, local: true }).name).toBe("local");
  });

  it("environment and --profile still beat .femtocms and local: true", () => {
    saveConfig({ profiles: { b: { url: "https://b", key: "kb" } } });
    seedLocal(tmp);
    expect(resolveProfile({ cwd: tmp, local: true, env: { FEMTOCMS_URL: "https://e", FEMTOCMS_KEY: "ke" } }).name).toBe("env");
    expect(resolveProfile({ cwd: tmp, local: true, env, profile: "b" }).name).toBe("b");
  });

  it("finds a .femtocms in a parent folder", () => {
    seedLocal(tmp);
    const sub = join(tmp, "src", "pages");
    mkdirSync(sub, { recursive: true });
    expect(resolveProfile({ cwd: sub, env })).toEqual({ name: "local", profile: localProfile });
  });

  it("local: true without .femtocms says to run femtocms dev first", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" } } });
    expect(() => resolveProfile({ cwd: tmp, env, local: true })).toThrow(/No local site here\. Run femtocms dev first/);
  });

  it("a .femtocms folder without local.json is treated as absent", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" } } });
    ensureLocalDir(tmp);
    expect(resolveProfile({ cwd: tmp, env }).name).toBe("a");
    expect(() => resolveProfile({ cwd: tmp, env, local: true })).toThrow(/femtocms dev first/);
  });

  it("errors when the production profile is not saved, pointing to --local and femtocms deploy", () => {
    saveConfig({ profiles: {} });
    seedLocal(tmp, { production: "ghost" });
    expect(() => resolveProfile({ cwd: tmp, env })).toThrow(/"ghost".*--local.*femtocms deploy/);
  });

  it("surfaces a corrupt local.json instead of ignoring it", () => {
    const dir = ensureLocalDir(tmp);
    writeFileSync(join(dir, "local.json"), "{ nope");
    expect(() => resolveProfile({ cwd: tmp, env })).toThrow(/local\.json/);
  });
});
