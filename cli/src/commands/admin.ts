// `login` and `logout`, and the registration of every command of this file group (login, logout, keys, export, import), in that order.
import type { Command } from "commander";
import { FemtoClient, isSameWorker, messageWithIssues } from "../client";
import { TICKET_RE } from "../../../worker/src/core/key-format";
import { describeRoles, type RoleTable } from "../../../worker/src/core/roles";
import { PROFILE_NAME_RE, loadConfig, saveConfig, savedProfile, type Profile } from "../config";
import { parseHeaderFlag } from "../headers";
import { print } from "../output";
import { KEY_SHOWN, LOCAL_HOSTS, registerKeys } from "./keys";
import { collect, guarded, isJson } from "./shared";
import { registerTransfer } from "./transfer";

/** Default profile name: the URL's hostname reduced to [a-z0-9-]. */
function profileNameFromUrl(url: URL): string {
  const name = url.hostname.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return name.slice(0, 64) || "default";
}

export function registerAdmin(program: Command): void {
  program
    .command("login")
    .description("Save a site connection. The key is checked with GET /api/me before it is saved, and any role can log in")
    .requiredOption("--url <url>", "URL of the site")
    .requiredOption("--key <key>", "API key (fcms_...) or invitation (fcmsi_...): an invitation is exchanged once for your own key, which is saved and never shown")
    .option("--name <profile>", "Profile name (default: the host name of the URL)")
    .option(
      "--header <header>",
      'Send this header on every request to this site, such as an Access service token (CF-Access-Client-Id: ...). Repeat for more. Only header names are ever printed',
      collect,
    )
    .action(
      guarded(async (o: { url: string; key: string; name?: string; header?: string[] }, cmd: Command) => {
        let parsed: URL;
        try {
          parsed = new URL(o.url);
        } catch {
          throw new Error(`Not a valid URL: ${o.url}`);
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("The URL must start with http:// or https://");
        }
        if (parsed.protocol === "http:" && !LOCAL_HOSTS.has(parsed.hostname)) {
          throw new Error("Use https://: over http:// the key and the profile's headers travel in cleartext. Only a local site (127.0.0.1, localhost) may use http://");
        }
        const name = o.name ?? profileNameFromUrl(parsed);
        if (!PROFILE_NAME_RE.test(name)) {
          throw new Error(`The profile name "${name}" is not allowed. Use lowercase letters, digits and hyphens, starting with a letter or digit`);
        }
        const url = o.url.replace(/\/+$/, "");
        const given = o.header ? parseHeaderFlag(o.header) : {};
        const headers = Object.keys(given).length > 0 ? given : undefined;

        const redeem = TICKET_RE.test(o.key);
        if (!redeem && o.key.startsWith("fcmsi_")) {
          throw new Error("This looks like an invitation but is not complete: copy the whole fcmsi_... text (fcmsi_ and 32 letters and digits)");
        }
        let key = o.key;
        let keyId = "";
        if (redeem) {
          // Proves the config can be written before the invitation is spent: it is exchanged once, and a key that cannot be saved is lost.
          saveConfig(loadConfig());
          const redeemed = await new FemtoClient({ url, key: null, headers }).request<{ key: string; info: { id: string } }>(
            "POST", "/api/keys/redeem", { json: { invitation: o.key } },
          );
          key = redeemed.key;
          keyId = redeemed.info.id;
        }
        const client = new FemtoClient({ url, key, headers });
        // A key login checks the key before it is saved; an exchanged key is saved first, so nothing is lost if the check fails.
        // roles: the role table (a Worker before 0.36.0 answers only role, so login works there before upgrade).
        const check = async () => (await client.request<{ user: { name: string; role: string; roles?: RoleTable } }>("GET", "/api/me")).user;
        let user = redeem ? undefined : await check();

        const config = loadConfig();
        const profile: Profile = { url, key, ...(headers ? { headers } : {}) };
        // A deployed profile that moves behind another URL (Access) keeps its Cloudflare details, but only when that URL
        // answers as the same Worker: a login to another site under the same name never inherits them.
        const before = savedProfile(config, name);
        if (before?.site && (await isSameWorker(client, before.site.workerName))) profile.site = before.site;
        config.profiles[name] = profile;
        config.current = name;
        try {
          saveConfig(config);
        } catch (e) {
          if (!redeem) throw e;
          // The key is never shown; the invitation is used up, so the way on is a new invitation.
          throw new Error(
            `The invitation was exchanged, but saving the key in profile ${name} failed (${e instanceof Error ? e.message : String(e)}): the invitation is used up. Ask whoever invited you to revoke key ${keyId} and invite you again`,
          );
        }
        if (!user) {
          try {
            user = await check();
          } catch (e) {
            throw new Error(`The invitation was exchanged and the key saved in profile ${name}, but GET /api/me failed: ${messageWithIssues(e)}`);
          }
        }

        const keyPrefix = key.slice(0, KEY_SHOWN);
        print(
          { profile: name, url, keyPrefix, user: { name: user.name, role: user.role, roles: user.roles }, headers: Object.keys(headers ?? {}), ...(redeem ? { redeemed: true } : {}) },
          {
            json: isJson(cmd),
            human: () =>
              (redeem ? `Exchanged the invitation for your own key, saved in profile ${name} (it is not shown).\n` : "") +
              `Logged in as ${user.name} (${user.roles ? describeRoles(user.roles) : user.role})\nProfile: ${name} (${url}) key: ${keyPrefix}...` +
              (headers ? `\nHeaders: ${Object.keys(headers).join(", ")}` : ""),
          },
        );
      }),
    );

  program
    .command("logout")
    .description("Remove a saved profile")
    .option("--name <profile>", "Profile to remove (default: the current profile)")
    .action(
      guarded(async (o: { name?: string }, cmd: Command) => {
        const config = loadConfig();
        const name = o.name ?? config.current;
        if (!name) throw new Error("There is no profile to remove. Pass --name");
        if (!Object.hasOwn(config.profiles, name)) {
          throw new Error(`The profile "${name}" is not saved`);
        }
        delete config.profiles[name];
        if (config.current === name) delete config.current;
        saveConfig(config);
        print(
          { removed: name },
          { json: isJson(cmd), human: () => `Logged out: ${name}` },
        );
      }),
    );

  registerKeys(program);
  registerTransfer(program);
}
