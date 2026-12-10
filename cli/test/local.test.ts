import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "../src/deploy/site-config";
import {
  LOCAL_DIR,
  type LocalState,
  ensureLocalDir,
  findLocalDir,
  localUrl,
  readLocalState,
  stateDir,
  writeDevConfig,
  writeLocalState,
} from "../src/deploy/local";

const state: LocalState = {
  version: 1,
  d1Id: "11111111-2222-3333-4444-555555555555",
  key: "fcms_admin_" + "a".repeat(32),
  port: 8787,
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "femtocms-local-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ensureLocalDir / findLocalDir", () => {
  it("creates <cwd>/.femtocms with a .gitignore that is exactly '*\\n'", () => {
    const dir = ensureLocalDir(root);
    expect(dir).toBe(join(root, LOCAL_DIR));
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
  });

  it("is idempotent and keeps existing files", () => {
    const dir = ensureLocalDir(root);
    writeLocalState(dir, state);
    expect(ensureLocalDir(root)).toBe(dir);
    expect(readLocalState(dir)).toEqual(state);
  });

  it("findLocalDir finds the .femtocms of a parent folder from a nested one", () => {
    const dir = ensureLocalDir(root);
    const nested = join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(findLocalDir(nested)).toBe(dir);
    expect(findLocalDir(root)).toBe(dir);
  });

  it("findLocalDir prefers the nearest .femtocms", () => {
    ensureLocalDir(root);
    const inner = join(root, "site");
    mkdirSync(inner);
    const innerDir = ensureLocalDir(inner);
    mkdirSync(join(inner, "x"));
    expect(findLocalDir(join(inner, "x"))).toBe(innerDir);
  });

  it("findLocalDir returns undefined when there is none above", () => {
    expect(findLocalDir(root)).toBeUndefined();
  });
});

describe("readLocalState / writeLocalState", () => {
  it("round-trips, including the optional production fields", () => {
    const dir = ensureLocalDir(root);
    const full: LocalState = { ...state, production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" };
    writeLocalState(dir, full);
    expect(readLocalState(dir)).toEqual(full);
    expect(readFileSync(join(dir, "local.json"), "utf8").endsWith("\n")).toBe(true);
  });

  it("returns undefined when local.json does not exist", () => {
    expect(readLocalState(ensureLocalDir(root))).toBeUndefined();
  });

  it("throws an error naming the file when local.json is not JSON", () => {
    const dir = ensureLocalDir(root);
    writeFileSync(join(dir, "local.json"), "{ nope");
    expect(() => readLocalState(dir)).toThrow(join(dir, "local.json"));
  });

  it("throws an error naming the file when local.json has the wrong shape", () => {
    const dir = ensureLocalDir(root);
    const bad: unknown[] = [
      [],
      { ...state, version: 2 },
      { ...state, d1Id: 5 },
      { ...state, key: undefined },
      { ...state, port: "8787" },
      { ...state, port: 70000 },
      { ...state, production: 1 },
      { ...state, transferredAt: false },
    ];
    for (const b of bad) {
      writeFileSync(join(dir, "local.json"), JSON.stringify(b));
      expect(() => readLocalState(dir)).toThrow(join(dir, "local.json"));
    }
  });

  it("never echoes the key in an error", () => {
    const dir = ensureLocalDir(root);
    writeFileSync(join(dir, "local.json"), JSON.stringify({ ...state, port: "x" }));
    expect(() => readLocalState(dir)).not.toThrow(state.key);
  });
});

describe("localUrl / stateDir", () => {
  it("localUrl is the loopback address with the port", () => {
    expect(localUrl({ ...state, port: 9000 })).toBe("http://127.0.0.1:9000");
  });
  it("stateDir is <dir>/state", () => {
    expect(stateDir("/x/.femtocms")).toBe(join("/x/.femtocms", "state"));
  });
});

describe("writeDevConfig", () => {
  it("writes <dir>/wrangler.json pointing at the bundled worker and the local D1 id", () => {
    const dir = ensureLocalDir(root);
    const path = writeDevConfig(dir, state);
    expect(path).toBe(join(dir, "wrangler.json"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      name: "femtocms-local",
      main: bundledPaths().main,
      no_bundle: true,
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: COMPATIBILITY_FLAGS,
      d1_databases: [{ binding: "DB", database_name: "femtocms-local", database_id: state.d1Id }],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "femtocms-local" }],
      vars: { SITE_NAME: "local" },
    });
  });
});
