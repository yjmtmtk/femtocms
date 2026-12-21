// What every command file shares: the error routing, --json, the connection and client a command uses, -m, the collector
// of repeatable options, and (for the commands that run cf) the log lines, cf and the check that the Worker is bundled.
import { existsSync } from "node:fs";
import type { Command } from "commander";
import { FemtoClient } from "../client";
import { resolveProfile, type Connection } from "../config";
import { bundledPaths } from "../deploy/site-config";
import { commandLabel, resolveTool, toolRunner, type Runner } from "../deploy/tools";
import { print, printError } from "../output";
import type { RoleTable } from "../../../worker/src/core/roles";

/** Run a command body, routing any failure through printError (never prints keys). */
export function guarded<A extends unknown[]>(
  fn: (...args: A) => Promise<void> | void,
): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      const cmd = args[args.length - 1] as Command;
      printError(e, { json: isJson(cmd) });
    }
  };
}

/** The answer of a Worker older than 0.36.0: its users have a role and collections, not a role table. */
export const ROLES_NEED_UPGRADE =
  "This site's Worker is older than 0.36.0 and answers without role tables. Run femtocms upgrade, then run this again";

/** A user's role table from an answer; throws ROLES_NEED_UPGRADE when the answer has none (a Worker older than 0.36.0). */
export function rolesOf(user: { roles?: unknown }): RoleTable {
  if (typeof user.roles !== "object" || user.roles === null) throw new Error(ROLES_NEED_UPGRADE);
  return user.roles as RoleTable;
}

export const isJson = (cmd: Command): boolean => Boolean(cmd.optsWithGlobals().json);

/** Prints a command's result: JSON with --json, else `human` (JSON without it). */
export const out = (cmd: Command, result: unknown, human?: (r: unknown) => string) => print(result, { json: isJson(cmd), human });

/** The connection that --profile, the environment, .femtocms/ or the current profile selects. */
export function connectionFor(cmd: Command): Connection {
  return resolveProfile({
    profile: cmd.optsWithGlobals().profile as string | undefined,
    local: cmd.optsWithGlobals().local as boolean | undefined,
    cwd: process.cwd(),
    env: process.env,
  });
}

/** The API client for `connection` (default: the one --profile, the environment, .femtocms/ or the current profile selects), sending the command's -m. */
export function clientFor(cmd: Command, connection: Connection = connectionFor(cmd)): FemtoClient {
  return new FemtoClient(connection.profile, undefined, { message: messageOf(cmd) });
}

/** The help text of `-m`, and the option itself: added to write commands only, so Commander refuses it on a read. */
export function messageOption(cmd: Command): Command {
  return cmd.option("-m, --message <text>", "Why you make this change, in one line (up to 500 characters); shown in femtocms activity and entries revisions");
}

/** The `-m/--message` the command was given (never checked here: the server is the one place that does). */
export const messageOf = (cmd: Command): string | undefined => cmd.opts().message as string | undefined;

/** `--limit` and `--offset` as query values, each left out when not given. */
export const pageQuery = (o: { limit?: string | number; offset?: string | number }) => ({
  limit: o.limit === undefined ? undefined : String(o.limit),
  offset: o.offset === undefined ? undefined : String(o.offset),
});

/** The parser of a repeatable option: each use adds its value to the list. */
export const collect = (v: string, all: string[] = []): string[] => [...all, v];

// --- commands that run cf ------------------------------------------------------------------------

export const stderrLog = (s: string) => void process.stderr.write(s + "\n");
export const stdoutLog = (s: string) => void process.stdout.write(s + "\n");

/** The prebuilt worker must exist before anything is created in the user's account. */
export function assertBundled(): void {
  const { main, wasm, migrationsDir } = bundledPaths();
  for (const file of [main, wasm]) {
    if (!existsSync(file)) throw new Error(`The bundled Worker (${file}) was not found. If you run from the repository, run npm run build:worker first`);
  }
  if (!existsSync(migrationsDir)) throw new Error(`The migrations (${migrationsDir}) were not found`);
}

/** cf resolved once per command, with how to show it to the user. */
export async function cfTool(): Promise<{ cf: Runner; cfCommand: string }> {
  const spec = await resolveTool("cf");
  return { cf: toolRunner(spec), cfCommand: commandLabel(spec) };
}
