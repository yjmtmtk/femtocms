import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VERSION } from "../../worker/src/version";
import { WEBHOOK_CRON, WEBHOOK_IDLE_CRON, writeBuildOutput } from "../src/deploy/build-output";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "../src/deploy/site-config";
import { resolveTool, toolRunner } from "../src/deploy/tools";

const site = { workerName: "cafe-cms", d1Id: "11111111-2222-3333-4444-555555555555", bucket: "cafe-cms-media" };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "femtocms-build-output-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const v1 = () => join(root, ".cloudflare", "output", "v1");
const readJson = (rel: string) => JSON.parse(readFileSync(join(v1(), rel), "utf8"));

/** Every file under dir, relative and sorted. */
function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]))
    .sort();
}

describe("writeBuildOutput", () => {
  it("writes config.json naming femtocms as the producer", () => {
    writeBuildOutput(root, site);
    expect(readJson("config.json")).toEqual({ producer: { name: "femtocms", version: VERSION }, buildContext: { isPreview: false } });
  });

  it("writes the worker config with its bindings and the bundled module", () => {
    writeBuildOutput(root, site);
    expect(readJson("workers/default/worker.config.json")).toEqual({
      name: "cafe-cms",
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: COMPATIBILITY_FLAGS,
      env: {
        DB: { type: "d1", id: site.d1Id },
        MEDIA: { type: "r2", name: "cafe-cms-media" },
        SITE_NAME: { type: "text", value: "cafe-cms" },
      },
      manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } },
    });
  });

  it("carries the rebuild webhook's minute schedule only when asked (a site with a webhook set)", () => {
    writeBuildOutput(root, { ...site, schedule: WEBHOOK_CRON });
    const config = readJson("workers/default/worker.config.json");
    // The shape cf 1.0's own `cf build` writes for triggers.scheduled({ schedule }).
    expect(config.triggers).toEqual([{ type: "scheduled", schedule: "* * * * *" }]);
    expect(Object.keys(config)).toEqual(["name", "compatibilityDate", "compatibilityFlags", "env", "triggers", "manifest"]);
    writeBuildOutput(root, { ...site, schedule: WEBHOOK_IDLE_CRON });
    expect(readJson("workers/default/worker.config.json").triggers).toEqual([{ type: "scheduled", schedule: "0 0 1 1 *" }]);
    writeBuildOutput(root, site);
    expect(readJson("workers/default/worker.config.json")).not.toHaveProperty("triggers");
  });

  it("copies the bundled worker byte for byte", () => {
    writeBuildOutput(root, site);
    const copied = readFileSync(join(v1(), "workers/default/bundle/index.js"));
    expect(copied.equals(readFileSync(bundledPaths().main))).toBe(true);
  });

  it("leaves no stale files when it writes into the same root twice", () => {
    writeBuildOutput(root, site);
    const stale = join(v1(), "workers", "old-worker.txt");
    writeFileSync(stale, "left over");
    writeBuildOutput(root, site);
    expect(existsSync(stale)).toBe(false);
    expect(listFiles(v1())).toEqual(["config.json", "workers/default/bundle/index.js", "workers/default/worker.config.json"]);
  });
});

// The check that the hand-written tree matches cf's Build Output Specification. It needs cf 1.x on PATH
// (resolveTool would otherwise fall back to npx, which means a download in a unit test).
const cf = await resolveTool("cf");

describe("cf deploy --prebuilt", () => {
  it.skipIf(cf.command !== "cf")("accepts the tree in a dry run and lists the bindings", async () => {
    writeBuildOutput(root, site);
    const r = await toolRunner(cf)(["deploy", "--prebuilt", "--dry-run"], { cwd: root });
    const text = `${r.stdout}\n${r.stderr}`;
    expect(r.code, text).toBe(0);
    expect(text).toContain("env.DB");
    expect(text).toContain("env.MEDIA");
    expect(text).toContain("env.SITE_NAME");
  }, 60_000);
});
