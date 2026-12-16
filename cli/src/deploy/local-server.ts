import { spawn } from "node:child_process";
import type { RunnerConfig, RunnerResult } from "../local-runner";
import { type LocalState, stateDir } from "./local";
import { bundledPaths } from "./site-config";
import { miniflareSpec, npxFailureHint, type ToolSpec } from "./tools";
import type { Plan } from "../../../worker/src/core/plan";

export interface LocalRun {
  result: RunnerResult;
  /** exit code; 0 after stop() or a forwarded stop signal */
  exited: Promise<number>;
  stop(): Promise<void>;
}
export type LocalStarter = (config: RunnerConfig, opts: { cwd: string; foreground: boolean }) => Promise<LocalRun>;

/** The runner ended before its result because femtocms passed it a stop signal (Ctrl-C during the first npx fetch): a normal stop. */
export class StoppedBeforeReady extends Error {
  constructor() {
    super("The local server was stopped before it was ready");
  }
}

const STOP_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const KILL_AFTER_MS = 5_000;
const TAIL_CHARS = 4_000;

/**
 * The runner's config for a site folder: the bundled Worker and migrations, and the local state under `<dir>/state`.
 * site: a static site folder (absolute) to serve with it (`dev --site`).
 */
export function runnerConfig(dir: string, state: LocalState, mode: "check" | "serve", site?: string, plan: Plan = "paid"): RunnerConfig {
  const { main, wasm, migrationsDir } = bundledPaths();
  return { mode, main, wasm, migrationsDir, state: stateDir(dir), d1Id: state.d1Id, port: state.port, key: state.key, ...(site ? { site } : {}), plan };
}

function parseResult(line: string): RunnerResult | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null && (parsed as { femtocmsLocal?: unknown }).femtocmsLocal === 1
      ? (parsed as RunnerResult)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The default LocalStarter: runs the local runner as its own process (no shell), hands it the config on stdin and
 * resolves on its result line. `foreground` shows the runner's output on stderr and passes SIGINT, SIGTERM and SIGHUP
 * sent to femtocms on to it, so the runner can stop workerd (a stop signal sent to femtocms alone would leave workerd
 * holding the port); such a stop counts as normal (exit 0, or StoppedBeforeReady before the result line). `stop()` sends
 * SIGTERM, then SIGKILL after 5 seconds. Never SIGKILL first: that would orphan workerd.
 */
export function localStarter(deps: { spec?: ToolSpec; env?: NodeJS.ProcessEnv } = {}): LocalStarter {
  return (config, { cwd, foreground }) =>
    new Promise<LocalRun>((resolveStart, rejectStart) => {
      const baseEnv = deps.env ?? process.env;
      const spec = deps.spec ?? miniflareSpec(bundledPaths().runner, baseEnv);
      const env = { ...baseEnv, ...spec.env };
      const child = spawn(spec.command, spec.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

      let output = ""; // the end of everything the runner printed, for the error message
      let pending = ""; // stdout of the line being read
      let ready = false;
      let closed = false;
      let stopped = false;
      const keep = (text: string) => void (output = (output + text).slice(-TAIL_CHARS));
      const show = (text: string) => {
        keep(text);
        if (foreground) process.stderr.write(text);
      };

      let signalExit: (code: number) => void;
      const exited = new Promise<number>((resolve) => (signalExit = resolve));

      const forward = (signal: NodeJS.Signals) => {
        stopped = true;
        child.kill(signal);
      };
      if (foreground) for (const s of STOP_SIGNALS) process.on(s, forward);

      const finish = (code: number | null) => {
        if (closed) return;
        closed = true;
        if (foreground) for (const s of STOP_SIGNALS) process.off(s, forward);
        if (!ready && stopped) rejectStart(new StoppedBeforeReady());
        else if (!ready) {
          const hint = npxFailureHint({ code: code ?? 1, stdout: output, stderr: "" }, "miniflare");
          rejectStart(new Error(
            `The local server stopped before it was ready (exit code ${code ?? 1}). End of its output:\n${output.trim().split("\n").slice(-15).join("\n")}`
            + (hint ? `\n${hint}` : ""),
          ));
        }
        signalExit(stopped ? 0 : (code ?? 1));
      };

      const stop = async () => {
        if (closed) return;
        stopped = true;
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
        await exited;
        clearTimeout(timer);
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        pending += chunk;
        for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          const result = ready ? undefined : parseResult(line);
          if (result) {
            ready = true;
            resolveStart({ result, exited, stop });
          } else {
            show(`${line}\n`);
          }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", show);
      child.on("error", (e) => {
        keep(`\n${e.message}`);
        finish(1);
      });
      child.on("close", finish);

      // A runner that dies early closes the pipe under us; its exit is reported through "close".
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(config));
    });
}
