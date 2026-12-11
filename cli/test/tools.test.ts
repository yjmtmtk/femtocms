import { describe, expect, it, vi } from "vitest";
import { delimiter, dirname } from "node:path";
import { commandLabel, miniflareSpec, npxFailureHint, resolveTool, toolRunner } from "../src/deploy/tools";

describe("resolveTool", () => {
  it("uses cf from PATH when its major version is 1", async () => {
    const spec = await resolveTool("cf", { probe: async () => "1.0.0", env: {} });
    expect(spec).toEqual({ command: "cf", args: [] });
  });

  it("falls back to npx when the installed cf is an older build", async () => {
    const spec = await resolveTool("cf", { probe: async () => "🍊☁️  cf · v0.15.0", env: {} });
    expect(spec.args.slice(-2)).toEqual(["-y", "cf@1"]);
  });

  it("falls back to npx when cf is not installed", async () => {
    const spec = await resolveTool("cf", { probe: async () => undefined, env: {} });
    expect(spec.args.slice(-2)).toEqual(["-y", "cf@1"]);
  });

  it("falls back to npx when the probe output has no version", async () => {
    const spec = await resolveTool("cf", { probe: async () => "not a version", env: {} });
    expect(spec.args.slice(-2)).toEqual(["-y", "cf@1"]);
  });

  it("takes FEMTOCMS_CF as a command line split on whitespace, without probing", async () => {
    const probe = vi.fn(async () => "1.0.0");
    const spec = await resolveTool("cf", { probe, env: { FEMTOCMS_CF: "node /x/cf.js" } });
    expect(spec).toEqual({ command: "node", args: ["/x/cf.js"] });
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("commandLabel", () => {
  it("shows the tool as a person would type it", async () => {
    expect(commandLabel(await resolveTool("cf", { probe: async () => "1.0.0", env: {} }))).toBe("cf");
    expect(commandLabel(await resolveTool("cf", { probe: async () => undefined, env: {} }))).toBe("npx cf@1");
    expect(commandLabel(await resolveTool("cf", { probe: async () => undefined, env: { FEMTOCMS_CF: "node /x/cf.js" } }))).toBe("node /x/cf.js");
  });
});

describe("npxFailureHint", () => {
  const refused = { code: 1, stdout: "", stderr: "npm error code ETARGET\nnpm error notarget No matching version found for cf@1 with a date before 12/1/2026" };

  it("explains a version refused by min-release-age", () => {
    const hint = npxFailureHint(refused, "cf");
    expect(hint).toContain("npm i -g cf@1");
    expect(hint).toContain("FEMTOCMS_CF");
  });

  it("names the pinned miniflare and its package folder variable for miniflare", () => {
    expect(npxFailureHint(refused, "miniflare")).toBe(
      "npx could not fetch miniflare@5.20261208.1 (npm may be holding back recent releases with min-release-age). "
      + "Install it once with `npm i -g miniflare@5.20261208.1` and set FEMTOCMS_MINIFLARE to its package folder.",
    );
  });

  it("returns undefined for an unrelated error", () => {
    expect(npxFailureHint({ code: 1, stdout: "", stderr: "Authentication error [code: 10000]" }, "cf")).toBeUndefined();
  });

  it("returns undefined for a successful run", () => {
    expect(npxFailureHint({ code: 0, stdout: "No matching version found", stderr: "" }, "cf")).toBeUndefined();
  });
});

describe("miniflareSpec", () => {
  it("FEMTOCMS_MINIFLARE runs the runner with this node", () => {
    expect(miniflareSpec("/pkg/dist/cli/local-runner.js", { FEMTOCMS_MINIFLARE: " /opt/miniflare " }))
      .toEqual({ command: process.execPath, args: ["/pkg/dist/cli/local-runner.js"] }); // no npx, no shell, no env change
  });

  it("without it, runs the runner through npx -y -p miniflare@5.20261208.1 node <runner>", () => {
    const spec = miniflareSpec("/pkg/dist/cli/local-runner.js", {});
    expect(spec.args.slice(-5)).toEqual(["-y", "-p", "miniflare@5.20261208.1", "node", "/pkg/dist/cli/local-runner.js"]);
    expect(spec.command === "npx" || spec.command === process.execPath).toBe(true); // npx itself, never a shell
  });

  it("the word npx runs is the bare `node` (npm before 11.17 does not quote it), and this node's folder leads PATH", () => {
    const spec = miniflareSpec("/pkg/dist/cli/local-runner.js", { PATH: "/usr/bin" });
    const word = spec.args[spec.args.length - 2]!;
    expect(word).toBe("node");
    expect(word).not.toMatch(/[\\/\s]/);
    expect(spec.env).toEqual({ PATH: `${dirname(process.execPath)}${delimiter}/usr/bin` });
  });

  it("keeps the PATH key's own casing (Windows has `Path`) and copes with no PATH", () => {
    expect(miniflareSpec("/r.js", { Path: "C:\\x" }).env).toEqual({ Path: `${dirname(process.execPath)}${delimiter}C:\\x` });
    expect(miniflareSpec("/r.js", {}).env).toEqual({ PATH: dirname(process.execPath) });
  });

  it("treats a blank FEMTOCMS_MINIFLARE as unset", () => {
    expect(miniflareSpec("/r.js", { FEMTOCMS_MINIFLARE: "  " }).args).toContain("miniflare@5.20261208.1");
  });
});

describe("toolRunner", () => {
  const node = (script: string) => toolRunner({ command: process.execPath, args: ["-e", script] });

  it("passes arguments verbatim, without a shell", async () => {
    const r = await node("console.log(process.argv[1])")(["a'b $c"]);
    expect(r).toMatchObject({ code: 0, stdout: "a'b $c\n" });
  });

  it("reports the exit code and stderr", async () => {
    const r = await node("console.error('boom'); process.exit(3)")([]);
    expect(r).toMatchObject({ code: 3, stderr: "boom\n" });
  });

  it("gives captured runs NO_COLOR, no stdin, and strips ANSI", async () => {
    const r = await node("process.stdin.on('end', () => console.log(process.env.NO_COLOR + '\\u001b[31mred\\u001b[0m')); process.stdin.resume()")([]);
    expect(r.stdout).toBe("1red\n");
  });

  it("adds opts.env and runs in opts.cwd", async () => {
    const r = await node("console.log(process.env.FOO, process.cwd())")([], { env: { FOO: "bar" }, cwd: "/" });
    expect(r.stdout).toBe("bar /\n");
  });

  it("returns code 1 when the command cannot be started", async () => {
    const r = await toolRunner({ command: "femtocms-no-such-command", args: [] })([]);
    expect(r.code).toBe(1);
    expect(r.stderr).not.toBe("");
  });
});
