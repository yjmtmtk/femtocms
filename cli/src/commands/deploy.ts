// The commander wiring of dev, deploy, upgrade and destroy. The work is in deploy/dev.ts, deploy/run-deploy.ts and
// deploy/production.ts.
import { InvalidArgumentError, type Command } from "commander";
import { DEFAULT_PORT, runDev } from "../deploy/dev";
import { localStarter } from "../deploy/local-server";
import { parsePlanFlag, type Plan } from "../deploy/plan";
import { runDestroy, runUpgrade } from "../deploy/production";
import { runDeploy } from "../deploy/run-deploy";
import { print } from "../output";
import { assertBundled, cfTool, connectionFor, guarded, isJson, stderrLog, stdoutLog } from "./shared";


function profileNameOf(cmd: Command): string {
  const { name, profile } = connectionFor(cmd);
  if (name === "local" && !profile.site) {
    throw new Error("The local site has nothing to upgrade or destroy on Cloudflare. Pass --profile <name> to pick a deployed site");
  }
  if (!profile.site) throw new Error("This profile was not created by femtocms deploy, so it has no Cloudflare details. Run femtocms dev, then femtocms deploy to create the site");
  return name;
}

const accountHelp =
  "ID of the Cloudflare account to use (default: the CLOUDFLARE_ACCOUNT_ID environment variable, else the account the site was created on; " +
  "with several accounts and neither, the command lists them and stops)";

const PLAN_HELP = "The Cloudflare Workers plan of the account (default: detected; it sets the site's list and batch maximums)";
const DEV_PLAN_HELP = "Caps of which Workers plan the local site uses (default: paid)";
/** `--plan`'s parser: a bad value stops the command before any work. */
const planOption = (v: string): Plan => {
  try {
    return parsePlanFlag(v);
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
};

const SITE_HELP =
  "Serve this folder as the site, with its embeds rendered by the Worker (remembered in .femtocms; \"none\" detaches it)";

export function registerDeploy(program: Command): void {
  program
    .command("dev")
    .description("Run femtocms on this machine, with no Cloudflare account (data lives in ./.femtocms)")
    .option("--port <n>", `Port for the local server (default: the saved port, else ${DEFAULT_PORT})`, (v) => {
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new InvalidArgumentError("Use a whole number from 1 to 65535");
      return Number(v);
    })
    .option("--reset", "Start the local site over: delete its database and media and make a new one (keeps the port, the production link and the key)")
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", DEV_PLAN_HELP, planOption)
    .action(
      guarded(async (o: { port?: number; reset?: boolean; site?: string; plan?: Plan }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress and the server's output go to stderr; the connection details (with the key) go to stdout once it is ready.
        await runDev({
          cwd: process.cwd(), port: o.port, reset: o.reset, site: o.site, plan: o.plan, local: localStarter(),
          log: json ? stderrLog : stdoutLog, showSummary: !json,
          onReady: json ? (out) => print(out, { json: true }) : undefined,
        });
      }),
    );

  program
    .command("deploy")
    .description("Create production on Cloudflare with cf and, the first time only, move the local content there (only into an empty site)")
    .option("--name <name>", "Name for the Worker, D1 database, R2 bucket and profile (default: the production this folder is linked to, else femtocms)")
    .option("--account <id>", accountHelp)
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", PLAN_HELP, planOption)
    .option(
      "--new-owner-key",
      "Register a new owner key even when the saved one works, such as when the saved key cannot be used from here; the old keys stay until you revoke them",
    )
    .action(
      guarded(async (o: { name?: string; account?: string; site?: string; plan?: Plan; newOwnerKey?: boolean }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress goes to stderr and the result (including the key) only to stdout.
        const out = await runDeploy({
          cwd: process.cwd(), name: o.name, site: o.site, plan: o.plan, newOwnerKey: o.newOwnerKey, account: o.account ?? (process.env.CLOUDFLARE_ACCOUNT_ID || undefined),
          ...(await cfTool()), terminal: Boolean(process.stdin.isTTY),
          log: json ? stderrLog : stdoutLog, showSummary: !json, local: localStarter(),
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("upgrade")
    .description("Apply database migrations, then deploy the Worker bundled with this package")
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", PLAN_HELP, planOption)
    .action(
      guarded(async (o: { site?: string; plan?: Plan }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        const out = await runUpgrade({
          profile: profileNameOf(cmd), cf: (await cfTool()).cf, terminal: Boolean(process.stdin.isTTY),
          log: json ? stderrLog : stdoutLog, site: o.site, cwd: process.cwd(), plan: o.plan,
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("destroy")
    .description("Delete the Worker, D1 database and R2 bucket on Cloudflare (requires --confirm <worker-name>)")
    .option("--confirm <worker-name>", "The Worker name, to confirm (nothing is deleted if it does not match)")
    .action(
      guarded(async (o: { confirm?: string }, cmd: Command) => {
        const json = isJson(cmd);
        await runDestroy({
          profile: profileNameOf(cmd), confirm: o.confirm, ...(await cfTool()),
          log: json ? stderrLog : stdoutLog, cwd: process.cwd(),
        });
        if (json) print({ destroyed: true }, { json: true });
      }),
    );
}
