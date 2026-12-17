#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { registerActivity } from "./commands/activity";
import { registerAdmin } from "./commands/admin";
import { registerCheck } from "./commands/check";
import { registerContent } from "./commands/content";
import { registerDeploy } from "./commands/deploy";
import { registerGuide } from "./commands/guide";
import { registerUsers } from "./commands/users";
import { registerWebhook } from "./commands/webhook";
import { registerPhp } from "./commands/php";
import { VERSION } from "../../worker/src/version";

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("femtocms")
    .description("femtocms command line interface")
    // Only -v is registered: commander would read --version anywhere, which `media restore --version <n>` needs for itself.
    // `femtocms --version` (as the first argument) is answered in main below.
    .version(VERSION, "-v", "Print the femtocms version (also: femtocms --version)")
    .option("--json", "Print the result as JSON")
    .option("--profile <name>", "Profile to use")
    .option("--local", "Use the local site started by femtocms dev in this folder");
  registerAdmin(program);
  registerContent(program);
  registerDeploy(program);
  registerCheck(program);
  registerGuide(program);
  registerUsers(program);
  registerActivity(program);
  registerWebhook(program);
  registerPhp(program);
  return program;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  if (process.argv[2] === "--version") process.stdout.write(`${VERSION}\n`);
  else await buildProgram().parseAsync(process.argv);
}
