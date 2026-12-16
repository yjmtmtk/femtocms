import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundledPaths } from "../src/deploy/site-config";
import { StoppedBeforeReady, localStarter, runnerConfig, type LocalRun } from "../src/deploy/local-server";
import type { LocalState } from "../src/deploy/local";
import type { RunnerConfig } from "../src/local-runner";

// A fake runner: reads the config from stdin to EOF, records it in its cwd, makes noise on stderr, prints the result line
// and waits for SIGTERM. The "fail" variant exits 3 after an npm ETARGET error.
const FAKE = `
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (text += d));
process.stdin.on("end", () => {
  require("fs").writeFileSync("seen", text);
  const config = JSON.parse(text);
  console.error("noise from the runner");
  console.log("not json, ignored before the result");
  console.log(JSON.stringify({ femtocmsLocal: 1, schema: "current", version: "3", key: config.key, keyIsNew: false, state: config.state }));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
});
`;
// A runner still fetching (npx): no result yet; a SIGTERM ends it with exit code 1, as npx does.
const SLOW = `
process.stdin.resume();
console.error("npm warn exec The following package was not found and will be installed: miniflare@5.20261208.1");
process.on("SIGTERM", () => process.exit(1));
setInterval(() => {}, 1000);
`;
const FAIL = `
process.stdin.resume();
console.error("npm error code ETARGET");
console.error("npm error notarget No matching version found for miniflare@5.20261208.1");
process.exit(3);
`;

const temps: string[] = [];
const runs: LocalRun[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "femtocms-local-server-"));
  temps.push(dir);
  return dir;
}

function script(source: string): { command: string; args: string[] } {
  const file = join(tempDir(), "fake-runner.cjs");
  writeFileSync(file, source);
  return { command: process.execPath, args: [file] };
}

function config(over: Partial<RunnerConfig> = {}): RunnerConfig {
  return { mode: "serve", main: "/m.js", wasm: "/md2html.wasm", migrationsDir: "/mig", state: "/s", d1Id: "d1", port: 8787, key: "fck_x", ...over };
}

async function start(source: string, cfg: RunnerConfig, cwd: string, foreground = false): Promise<LocalRun> {
  const run = await localStarter({ spec: script(source) })(cfg, { cwd, foreground });
  runs.push(run);
  return run;
}

afterEach(async () => {
  // Never leave a fake runner behind, even when a test failed half way.
  await Promise.all(runs.splice(0).map((r) => r.stop()));
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("localStarter", () => {
  it("resolves with the result line; the config reaches the runner on stdin intact", async () => {
    const cwd = tempDir();
    const cfg = config({ state: join(cwd, "it's a dir", "state"), key: "fck_it's \"quoted\" $HOME `x`" });
    const run = await start(FAKE, cfg, cwd);
    expect(run.result).toEqual({ femtocmsLocal: 1, schema: "current", version: "3", key: cfg.key, keyIsNew: false, state: cfg.state });
    expect(JSON.parse(readFileSync(join(cwd, "seen"), "utf8"))).toEqual(cfg);
  });

  it("a spec's env reaches the runner on top of the inherited environment", async () => {
    const source = FAKE.replace("keyIsNew: false,", "keyIsNew: false, extra: process.env.FEMTOCMS_TEST_EXTRA + '|' + typeof process.env.PATH,");
    const spec = { ...script(source), env: { FEMTOCMS_TEST_EXTRA: "from-spec" } };
    const run = await localStarter({ spec })(config(), { cwd: tempDir(), foreground: false });
    runs.push(run);
    expect(run.result).toMatchObject({ extra: "from-spec|string" });
  });

  it("stop() ends it and exited resolves 0", async () => {
    const run = await start(FAKE, config(), tempDir());
    await run.stop();
    expect(await run.exited).toBe(0);
    await run.stop(); // stopping a stopped runner is fine
  });

  it("a runner that exits before its result rejects with the end of its output and the miniflare npx hint", async () => {
    const error = await start(FAIL, config(), tempDir()).then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain("The local server stopped before it was ready (exit code 3). End of its output:\n");
    expect(error?.message).toContain("npm error code ETARGET");
    expect(error?.message).toContain("\nnpx could not fetch miniflare@5.20261208.1");
  });

  it("an unrelated early exit has no npx hint", async () => {
    const error = await start("console.error('boom'); process.exit(1);", config(), tempDir()).then(() => undefined, (e: Error) => e);
    expect(error?.message).toBe("The local server stopped before it was ready (exit code 1). End of its output:\nboom");
  });

  it("a stop signal sent to femtocms is forwarded (foreground)", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const before = process.listenerCount("SIGTERM");
      const run = await start(FAKE, config(), tempDir(), true);
      expect(process.listenerCount("SIGTERM")).toBe(before + 1);
      process.emit("SIGTERM", "SIGTERM");
      expect(await run.exited).toBe(0);
      expect(process.listenerCount("SIGTERM")).toBe(before); // the handler is removed once the runner has exited
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("noise from the runner"); // foreground shows the runner's output
    } finally {
      stderr.mockRestore();
    }
  });

  it("a stop signal before the runner is ready rejects with StoppedBeforeReady, not a failure (foreground)", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const before = process.listenerCount("SIGTERM");
      const starting = localStarter({ spec: script(SLOW) })(config(), { cwd: tempDir(), foreground: true });
      // wait until the runner has started and printed, so its SIGTERM handler is in place
      for (let i = 0; i < 200 && !stderr.mock.calls.some((c) => String(c[0]).includes("will be installed")); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      process.emit("SIGTERM", "SIGTERM");
      const error = await starting.then(() => undefined, (e: Error) => e);
      expect(error).toBeInstanceOf(StoppedBeforeReady);
      expect(error?.message).toBe("The local server was stopped before it was ready");
      expect(process.listenerCount("SIGTERM")).toBe(before);
    } finally {
      stderr.mockRestore();
    }
  });

  it("an early exit that femtocms did not ask for is a plain failure, not StoppedBeforeReady", async () => {
    const error = await start(FAIL, config(), tempDir()).then(() => undefined, (e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(StoppedBeforeReady);
  });

  it("background installs no signal handlers", async () => {
    const before = process.listenerCount("SIGTERM");
    await start(FAKE, config(), tempDir());
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("rejects when the command cannot be started", async () => {
    const error = await localStarter({ spec: { command: "femtocms-no-such-command", args: [] } })(config(), { cwd: tempDir(), foreground: false })
      .then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain("The local server stopped before it was ready (exit code 1)");
  });
});

describe("runnerConfig", () => {
  it("takes the bundled paths, the state folder and the local state", () => {
    const state: LocalState = { version: 1, d1Id: "abc", key: "fck_k", port: 4321 };
    expect(runnerConfig("/site/.femtocms", state, "check")).toEqual({
      mode: "check",
      main: bundledPaths().main,
      wasm: bundledPaths().wasm,
      migrationsDir: bundledPaths().migrationsDir,
      state: join("/site/.femtocms", "state"),
      d1Id: "abc",
      port: 4321,
      key: "fck_k",
      plan: "paid",
    });
    expect(runnerConfig("/site/.femtocms", state, "serve").mode).toBe("serve");
  });

  it("dev uses the Paid caps", () => {
    const state: LocalState = { version: 1, d1Id: "abc", key: "fck_k", port: 4321 };
    expect(runnerConfig("/site/.femtocms", state, "serve").plan).toBe("paid");
    expect(runnerConfig("/site/.femtocms", state, "serve", undefined, "free").plan).toBe("free");
  });
});
