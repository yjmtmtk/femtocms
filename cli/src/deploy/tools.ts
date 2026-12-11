import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { MINIFLARE_VERSION } from "./site-config";

export interface RunResult { code: number; stdout: string; stderr: string }

export interface RunOptions {
  /** Inherit the terminal (login, workers.dev registration). Nothing is captured then. */
  interactive?: boolean;
  /** With `interactive`: the tool's stdout goes to our stderr (stdin and stderr stay inherited), so our stdout holds only JSON. */
  stdoutToStderr?: boolean;
  /**
   * For a long-running tool (the local server): a SIGINT, SIGTERM or SIGHUP sent to femtocms is passed to the tool, and
   * femtocms waits for it to exit instead of dying first. Otherwise a stop signal sent to femtocms alone (an AI agent
   * stopping a background `femtocms dev`) leaves wrangler and workerd running and holding the port. A run that ends
   * after such a signal counts as a normal stop (code 0).
   */
  stopOnSignal?: boolean;
  cwd?: string;
  /** Added to the environment; this is how the chosen account reaches every call (CLOUDFLARE_ACCOUNT_ID). */
  env?: Record<string, string>;
}

export type Runner = (args: string[], opts?: RunOptions) => Promise<RunResult>;

/** A program plus the arguments that always come first (e.g. `node` + a script, or `npx` + `-y cf@1`), and optionally environment variables it needs on top of ours. */
export interface ToolSpec { command: string; args: string[]; env?: Record<string, string> }

type ToolName = "cf" | "wrangler";

const TOOLS: Record<ToolName, { major: number; pkg: string; envVar: string }> = {
  cf: { major: 1, pkg: "cf@1", envVar: "FEMTOCMS_CF" },
  wrangler: { major: 4, pkg: "wrangler@4", envVar: "FEMTOCMS_WRANGLER" },
};

const PROBE_TIMEOUT_MS = 10_000;

// --- resolution ----------------------------------------------------------------------------------

/**
 * How to run npx without a shell: npm's own npx-cli.js under the running node (Unix installs keep it in
 * `<prefix>/lib/node_modules`, Windows installs next to node.exe), else plain `npx` from PATH.
 */
function npxSpec(): ToolSpec {
  const nodeDir = dirname(process.execPath);
  const candidates = [
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
    join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"),
  ];
  const script = candidates.find((p) => existsSync(p));
  return script ? { command: process.execPath, args: [script] } : { command: "npx", args: [] };
}

/**
 * How to run the local runner (dist/cli/local-runner.js) under this node. With FEMTOCMS_MINIFLARE set the runner finds that
 * miniflare folder itself and we spawn node directly. Otherwise npx fetches the pinned miniflare and puts it on the runner's
 * PATH. We spawn npx without a shell, but npx runs its command through one (`sh -c`, `cmd /c`) and npm before 11.17 does
 * not quote the first word, so that word is the bare `node` (never a path that may hold a space), and the folder of the
 * running node is put first on PATH so the same node runs. The runner path is a later argument, which npx escapes.
 */
export function miniflareSpec(runner: string, env: NodeJS.ProcessEnv = process.env): ToolSpec {
  if (env.FEMTOCMS_MINIFLARE?.trim()) return { command: process.execPath, args: [runner] };
  const npx = npxSpec();
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const path = [dirname(process.execPath), env[pathKey]].filter(Boolean).join(delimiter);
  return {
    command: npx.command,
    args: [...npx.args, "-y", "-p", `miniflare@${MINIFLARE_VERSION}`, "node", runner],
    env: { [pathKey]: path },
  };
}

/** Runs `<command> --version` without a shell. Timeout, spawn error and non-zero exit all give undefined. */
function probeVersion(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child;
    try {
      child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(undefined);
    }, PROBE_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("error", () => finish(undefined));
    child.on("close", (code) => finish(code === 0 ? out : undefined));
  });
}

/**
 * Picks the program that runs `cf` / `wrangler`: the env override (FEMTOCMS_CF / FEMTOCMS_WRANGLER, a command line
 * split on whitespace), else the one on PATH when its major version is the supported one, else `npx -y <pkg>`.
 */
export async function resolveTool(
  name: ToolName,
  deps: { env?: NodeJS.ProcessEnv; probe?: (command: string) => Promise<string | undefined> } = {},
): Promise<ToolSpec> {
  const { major, pkg, envVar } = TOOLS[name];
  const override = (deps.env ?? process.env)[envVar]?.trim();
  if (override) {
    const [command, ...args] = override.split(/\s+/);
    return { command: command!, args };
  }
  const output = await (deps.probe ?? probeVersion)(name);
  const found = output === undefined ? undefined : /\d+\.\d+\.\d+/.exec(output)?.[0];
  if (found && Number(found.split(".")[0]) === major) return { command: name, args: [] };
  const npx = npxSpec();
  return { command: npx.command, args: [...npx.args, "-y", pkg] };
}

/** The tool as a person would type it, for messages: `cf`, `npx cf@1`, or the FEMTOCMS_CF / FEMTOCMS_WRANGLER command line. */
export function commandLabel(spec: ToolSpec): string {
  const n = spec.args.length;
  if (n >= 2 && spec.args[n - 2] === "-y" && Object.values(TOOLS).some((t) => t.pkg === spec.args[n - 1])) return `npx ${spec.args[n - 1]}`;
  return [spec.command, ...spec.args].join(" ");
}

/** `npx` cannot fetch a release that is younger than the user's npm `min-release-age`; say how to get past that. */
export function npxFailureHint(r: RunResult, name: ToolName | "miniflare"): string | undefined {
  if (r.code === 0 || !/ETARGET|notarget|No matching version found/i.test(`${r.stdout}\n${r.stderr}`)) return undefined;
  if (name === "miniflare") {
    const pkg = `miniflare@${MINIFLARE_VERSION}`;
    return `npx could not fetch ${pkg} (npm may be holding back recent releases with min-release-age). `
      + `Install it once with \`npm i -g ${pkg}\` and set FEMTOCMS_MINIFLARE to its package folder.`;
  }
  const { pkg, envVar } = TOOLS[name];
  return `npx could not fetch ${pkg} (npm may be holding back recent releases with min-release-age). `
    + `Install it once with \`npm i -g ${pkg}\`, or point ${envVar} at an existing install.`;
}

// --- running -------------------------------------------------------------------------------------

const STOP_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Runs the tool, never through a shell: arguments reach it verbatim (the bootstrap SQL has quotes, `$` and
 * backticks). Captured runs get no stdin, so a prompt can never hang them.
 */
export function toolRunner(spec: ToolSpec): Runner {
  return (args, opts = {}) =>
    new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
      if (!opts.interactive) {
        env.NO_COLOR = "1";
        delete env.FORCE_COLOR; // node warns when both are set
      }
      let child;
      try {
        child = spawn(spec.command, [...spec.args, ...args], {
          cwd: opts.cwd,
          env,
          stdio: opts.interactive ? ["inherit", opts.stdoutToStderr ? 2 : "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        resolve({ code: 1, stdout: "", stderr: (e as Error).message });
        return;
      }
      let stdout = "";
      let stderr = "";
      let stopped = false;
      const forward = (signal: NodeJS.Signals) => {
        stopped = true;
        child.kill(signal);
      };
      const signals = opts.stopOnSignal ? STOP_SIGNALS : [];
      for (const s of signals) process.on(s, forward);
      const done = (r: RunResult) => {
        for (const s of signals) process.off(s, forward);
        resolve(r);
      };
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", (e) => done({ code: 1, stdout, stderr: stderr + e.message }));
      child.on("close", (code) =>
        done({ code: stopped ? 0 : (code ?? 1), stdout: stdout.replace(ANSI_RE, ""), stderr: stderr.replace(ANSI_RE, "") }));
    });
}

// --- output parsing ------------------------------------------------------------------------------

/** The tool may print a banner around JSON: parse the whole text, else the outermost {...} / [...]. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  for (const [open, close] of [["{", "}"], ["[", "]"]] as const) {
    const start = trimmed.indexOf(open);
    const end = trimmed.lastIndexOf(close);
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // try the next shape
    }
  }
  return undefined;
}

/** `https://<worker>.<subdomain>.workers.dev` from deploy output; a URL that starts with the worker's name wins. */
export function findWorkersDevUrl(text: string, workerName: string): string | undefined {
  const urls = [...text.matchAll(/https:\/\/[a-z0-9][a-z0-9.-]*\.workers\.dev/gi)].map((m) => m[0]);
  return urls.find((u) => u.toLowerCase().startsWith(`https://${workerName.toLowerCase()}.`)) ?? urls[0];
}

/** R2 is opt-in per account: the API answers with code 10042 / "Please enable R2 through the Cloudflare Dashboard". */
export function isR2NotEnabled(r: RunResult): boolean {
  return r.code !== 0 && /\b10042\b|enable R2/i.test(`${r.stdout}\n${r.stderr}`);
}

/** The last lines of a failed run, for error messages. */
export function outputTail(r: RunResult, lines = 15): string {
  return `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-lines).join("\n");
}
