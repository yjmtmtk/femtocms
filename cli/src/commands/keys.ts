// `keys`: create (a key, a child key or an invitation), update, list, revoke and rotate API keys.
import type { Command } from "commander";
import { ApiError, type FemtoClient } from "../client";
import { KEY_ROLES_HINT, cliArg, noSuchUserHint, parseDuration } from "../../../worker/src/core/key-format";
import { loadConfig, saveConfig } from "../config";
import { humanList, print } from "../output";
import { clientFor, collect, connectionFor, guarded, isJson, messageOption, rolesOf } from "./shared";
import { VERSION } from "../../../worker/src/version";
import { handoverMessage, isWebsiteUrl } from "../../../worker/src/core/handover";
import { formatRolesArg, parseRolesArg, topRole, type RoleTable } from "../../../worker/src/core/roles";

/** How much of a new key `login` and `keys rotate` print. */
export const KEY_SHOWN = 16;

const IP_HELP = "Allow the key only from this IP address or range (as Cloudflare's CF-Connecting-IP shows it), such as 203.0.113.0/24. Repeat for up to 20";
const HOST_HELP = "Allow the key only on this host name, such as admin.example.com. Repeat for up to 20";

export interface KeysCreateOpts {
  child?: boolean; invite?: boolean; replace?: boolean; label?: string; website?: string; expires?: string; limit?: string[]; ip?: string[]; host?: string[];
  roles?: string;
}
/**
 * A new key (`{ key, info }`), or with `--invite` the invitation note (`{ info, invitation, ticket }`, no key): `invitation` is the
 * handover message and `ticket` the `fcmsi_...` text in it, which only `--json` shows (the human output is the note).
 */
export type KeysCreateResult = { key: string; info: KeyInfo } | { info: KeyInfo; invitation: string; ticket: string };

export interface KeyInfo {
  id: string; user: { id: string; name: string }; label: string | null; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
  parentKeyId: string | null; clientId: string | null;
  expiresAt: string | null; expired: boolean; limits: string[] | null; usage: { limit: string; count: number }[] | null;
  /** Where the key may be used from: the key's own rule (a child key also follows its parent's). Absent from an older Worker's answer. */
  where?: { ip?: string[]; host?: string[] } | null;
  /** When the key was last refused for its place. */
  refusedAt?: string | null;
  /** null for a key not made by an invitation; `{ until, used: false }` while the invitation is unused, `{ until: null, used: true }` once exchanged. Absent from an older Worker's answer. */
  invitation?: { until: string | null; used: boolean } | null;
  /** The key's own role table (a child key made with --roles), or null for none. Absent from an older Worker's answer. */
  roles?: RoleTable | null;
}

/** The `expires` column of `keys list`: the time (UTC), with `expired` once it has passed; `-` for a key that never expires. */
const expiresOf = (k: KeyInfo): string => (k.expiresAt ? (k.expired ? `${k.expiresAt} expired` : k.expiresAt) : "-");

/** The `limits` column: each limit with the writes counted in its current window, `5/minute 2/5, 100/day 40/100`. */
function limitsOf(k: KeyInfo): string {
  if (!k.limits) return "-";
  return k.limits.map((limit, i) => `${limit} ${k.usage?.[i]?.count ?? 0}/${limit.split("/")[0]}`).join(", ");
}

/** The `where` column: the key's own rule as its first value per kind and `+N` for the rest, `-` for none; a child key adds ` +parent` (it also follows its parent's rule), or is `(parent)` when it has none of its own. */
function whereOf(k: KeyInfo): string {
  const kinds = (["ip", "host"] as const).flatMap((kind) => {
    const values = k.where?.[kind];
    return values && values.length > 0 ? [`${kind} ${values[0]}${values.length > 1 ? ` +${values.length - 1}` : ""}`] : [];
  });
  const own = kinds.join("; ");
  if (k.parentKeyId) return own ? `${own} +parent` : "(parent)";
  return own || "-";
}

/** The `state` column: `revoked`, else `invited` (an unused invitation that has not ended), `invite expired`, else `expired` (past its expiry), else `active`. */
function stateOf(k: KeyInfo): string {
  if (k.revokedAt) return "revoked";
  if (k.invitation && !k.invitation.used) return k.invitation.until && Date.parse(k.invitation.until) > Date.now() ? "invited" : "invite expired";
  if (k.expired) return "expired";
  return "active";
}

/** The `via` column of `keys list`: the parent key, then the host of the app's client_id (the name an app gives itself is not proof of who it is). */
function viaOf(k: KeyInfo): string {
  let host = "";
  if (k.clientId) {
    try {
      host = new URL(k.clientId).host;
    } catch {
      host = k.clientId;
    }
  }
  return `${k.parentKeyId ?? "-"}${host ? ` (${host})` : ""}`;
}

/** The hosts of a local site: a teammate cannot reach it, and only it may use http://. */
export const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** ASCII-only case folding, like the server's name matching. */
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

interface WhereBody { ip?: string[]; host?: string[] }

/** The `where` of a request from `--ip` and `--host`; undefined when neither was given. */
function whereBody(opts: { ip?: string[]; host?: string[] }): WhereBody | undefined {
  const where: WhereBody = {};
  if (opts.ip && opts.ip.length > 0) where.ip = opts.ip;
  if (opts.host && opts.host.length > 0) where.host = opts.host;
  return Object.keys(where).length > 0 ? where : undefined;
}

/** The key an older Worker made without its rule is revoked at once, and the person is told to upgrade. Always throws. */
async function revokeUnruled(client: FemtoClient, id: string): Promise<never> {
  const older = "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule";
  try {
    await keysRevoke(client, id, {});
  } catch (e) {
    throw new Error(`${older}, and revoking it failed (${(e as Error).message}). Run femtocms keys revoke ${id} now, then femtocms upgrade`);
  }
  throw new Error(`${older}, so the key was revoked at once. Run femtocms upgrade, then create the key again`);
}

/**
 * Creates a key for an existing user and prints it once; the server never shows it again.
 * With `invite` it makes an invitation instead (`{ info, invitation, ticket }`, no key): the person exchanges its one-time ticket once for
 * their own key, and `invitation` is the handover message that holds it; `website` (only with `invite`) adds its Website line.
 * The user's role and the site name are read first, so a submitter, an unknown user or a failed read leaves no unused invitation behind.
 */
export async function keysCreate(client: FemtoClient, user: string | undefined, opts: KeysCreateOpts = {}): Promise<KeysCreateResult> {
  if (opts.child) return keysCreateChild(client, user, opts);
  if (opts.roles !== undefined) throw new Error(KEY_ROLES_HINT);
  if (user === undefined) throw new Error("Give <user>, or --child for a key of your own");
  if (opts.website !== undefined && !opts.invite) throw new Error("--website is only used with --invite");
  if (opts.website !== undefined && !isWebsiteUrl(opts.website)) {
    throw new Error(`--website must be an absolute http:// or https:// URL, got "${opts.website}"`);
  }
  const body: { invitation?: true; label?: string; replace?: true; expiresAt?: string; limits?: string[]; where?: WhereBody } = {};
  if (opts.invite) body.invitation = true;
  if (opts.label !== undefined) body.label = opts.label;
  if (opts.replace) body.replace = true;
  // `7d` and `12h` count from now; anything else (a date or a date-time) is for the server to read and check.
  if (opts.expires !== undefined) body.expiresAt = parseDuration(opts.expires, new Date()) ?? opts.expires;
  if (opts.limit && opts.limit.length > 0) body.limits = opts.limit;
  const where = whereBody(opts);
  if (where) body.where = where;
  const path = `/api/users/${encodeURIComponent(user)}/keys`;
  if (!opts.invite) {
    const made = await client.request<{ key: string; info: KeyInfo }>("POST", path, { json: Object.keys(body).length > 0 ? body : undefined });
    // An older Worker ignores the rule and makes a key that works from anywhere: never keep that.
    if (where && made.info.where === undefined) await revokeUnruled(client, made.info.id);
    return made;
  }

  const { items: users } = await client.request<{ items: { id: string; name: string; roles: RoleTable; removedAt: string | null }[] }>("GET", "/api/users");
  const found = users.find((u) => u.id === user) ?? users.find((u) => fold(u.name) === fold(user));
  if (found?.removedAt) {
    throw new ApiError(404, "not_found", `User "${user}" not found`, { hint: noSuchUserHint(user, found.name) });
  }
  if (!found) {
    // Not in the caller's list: the server says why (no such user, or, for a delegate, someone they did not invite, such
    // as a former invitee made independent). It refuses; if the user appeared meanwhile, its ticket is revoked at once.
    const made = await client.request<{ info: KeyInfo }>("POST", path, { json: body });
    await keysRevoke(client, made.info.id, {});
    throw new Error(`User "${user}" was added while this ran, so its invitation was revoked at once. Run this again`);
  }
  const top = topRole(rolesOf(found));
  if (top === "submitter") {
    throw new ApiError(400, "bad_request", `${found.name} is a submitter, and submitters cannot use MCP, so there is no handover message`, {
      hint: `A submitter gets a key, not an invitation: femtocms keys create ${cliArg(found.name)} makes one for the form's server.`,
    });
  }

  if (LOCAL_HOSTS.has(new URL(client.url).hostname)) {
    process.stderr.write("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.\n");
  }
  // GET /api, not GET /: on a site deployed with --site, / is the site's page.
  const root = await client.request<{ site?: unknown }>("GET", "/api");
  // A Worker older than 0.33.0 refuses `invitation` as an unknown property, so no ticket is ever made without the rule.
  const { invitation: ticket, info } = await client.request<{ invitation: string; info: KeyInfo }>("POST", path, { json: body });
  const invitation = handoverMessage({
    siteName: typeof root?.site === "string" && root.site !== "" ? root.site : new URL(client.url).host,
    url: client.url,
    invitation: ticket,
    until: info.invitation!.until!,
    userName: found.name,
    roles: found.roles,
    version: VERSION,
    website: opts.website,
  });
  return { info, invitation, ticket };
}

/**
 * A child key of the caller's own key for one app: shares its write limits, ends no later, is revoked with it, and with `roles` (the
 * `users add` short form) has fewer rights than the caller. Printed once, like any new key.
 */
async function keysCreateChild(client: FemtoClient, user: string | undefined, opts: KeysCreateOpts): Promise<{ key: string; info: KeyInfo }> {
  if (user !== undefined) throw new Error("--child makes a key of your own: leave out <user>");
  const clash = opts.invite ? "invite" : opts.replace ? "replace" : opts.limit?.length ? "limit" : opts.website !== undefined ? "website" : undefined;
  if (clash) throw new Error(`--${clash} cannot be combined with --child`);
  if (opts.label === undefined) throw new Error("--child needs --label <app>: name the app that will use the key");
  const body: { label: string; expiresAt?: string; where?: WhereBody; roles?: Record<string, string> } = { label: opts.label };
  if (opts.expires !== undefined) body.expiresAt = parseDuration(opts.expires, new Date()) ?? opts.expires;
  const where = whereBody(opts);
  if (where) body.where = where;
  if (opts.roles !== undefined) body.roles = parseRolesArg(opts.roles);
  return client.request<{ key: string; info: KeyInfo }>("POST", "/api/keys", { json: body });
}

/** What `keys rotate` answers: the new key is saved in the profile and never part of this. */
export interface KeysRotateResult { profile: string; id: string; keyPrefix: string; children: { kept: number; revoked: number } }

/**
 * Gives the caller's own key a new secret and saves it in `profile` of the config file. The config is written back unchanged first,
 * so a file that cannot be written stops before the old key is lost. The key is never returned.
 */
export async function keysRotate(client: FemtoClient, profile: string, opts: { revokeChildren?: boolean } = {}): Promise<KeysRotateResult> {
  saveConfig(loadConfig());
  const { key, info, children } = await client.request<{ key: string; info: KeyInfo; children: { kept: number; revoked: number } }>(
    "POST", "/api/keys/rotate", { json: opts.revokeChildren ? { revokeChildren: true } : undefined },
  );
  try {
    const config = loadConfig();
    if (!Object.hasOwn(config.profiles, profile)) throw new Error(`the profile "${profile}" is not saved any more`);
    config.profiles[profile]!.key = key;
    saveConfig(config);
  } catch (e) {
    throw new Error(
      `The key was rotated, but saving it in profile ${profile} failed (${(e as Error).message}): the old key no longer works. ` +
        "Ask a manager or admin for a new key (the owner: femtocms deploy --new-owner-key)",
    );
  }
  return { profile, id: info.id, keyPrefix: key.slice(0, KEY_SHOWN), children };
}

/** Every key (revoked ones too), or only those of one user. */
export async function keysList(client: FemtoClient, user?: string): Promise<{ items: KeyInfo[] }> {
  return client.request("GET", "/api/keys", { query: { user } });
}

export interface KeysUpdateOpts { ip?: string[]; host?: string[]; anywhere?: boolean }

/** Changes where a key may be used from: the rule given replaces the old one, `--anywhere` removes it. Answers the key. */
export async function keysUpdate(client: FemtoClient, id: string, opts: KeysUpdateOpts = {}): Promise<KeyInfo> {
  const where = whereBody(opts);
  if (opts.anywhere && where) throw new Error("--anywhere cannot be combined with --ip or --host");
  if (!opts.anywhere && !where) throw new Error("Give --ip and/or --host, or --anywhere");
  return client.request<KeyInfo>("PATCH", `/api/keys/${encodeURIComponent(id)}`, { json: { where: where ?? null } });
}

export async function keysRevoke(client: FemtoClient, id: string, _opts: object): Promise<unknown> {
  return client.request("DELETE", `/api/keys/${encodeURIComponent(id)}`);
}

export function registerKeys(program: Command): void {
  const keys = program.command("keys").description("Manage API keys. Anyone but a submitter rotates, lists and revokes their own keys; managers and admins manage everyone's");
  messageOption(
    keys
      .command("create [user]")
      .description("Create a key for an existing user, or with --child a child key of your own (a key is shown only once)"),
  )
    .option("--child", "Make a child key of your own key for one app (needs --label): it shares your key's write limits, ends no later than it, and is revoked with it")
    .option("--invite", "Print a short invitation for the person (CMS URL, a one-time invitation they exchange for their own key within 7 days, a link to the docs, role) instead of a key; with --json the answer also holds the ticket (fcmsi_...) alone as ticket")
    .option("--website <url>", "With --invite: the public website whose pages show the CMS content, added to the invitation")
    .option("--label <text>", "Name what uses this key (for example claude-code), so you can tell your keys apart")
    .option("--replace", "Revoke the user's other keys")
    .option("--expires <date|7d|12h>", "The key stops working then: a date (2026-12-31, ends that day in UTC), a date-time with Z or an offset, or a duration from now")
    .option("--limit <n/per>", "At most n writes per minute, hour, day, month or year (UTC), such as 5/minute. Repeat for up to three. A submitter's key gets 5/minute and 100/day when none is given", collect)
    .option("--ip <range>", IP_HELP, collect)
    .option("--host <name>", HOST_HELP, collect)
    .option("--roles <table>", "With --child: fewer rights for the child key, such as reader, or reader,payroll=visitor; never wider than yours")
    .action(
      guarded(async (user: string | undefined, o: KeysCreateOpts, cmd: Command) => {
        print(await keysCreate(clientFor(cmd), user, o), {
          json: isJson(cmd),
          human: (r) => {
            if ("invitation" in (r as KeysCreateResult)) return (r as { invitation: string }).invitation;
            const { key, info } = r as { key: string; info: KeyInfo };
            if (o.child) return `${key}\nid: ${info.id}  child of: ${info.parentKeyId}\nPaste it into the app's secret settings now; it will not be shown again`;
            return `${key}\nid: ${info.id}  user: ${info.user.name}\nThis key will not be shown again. Save it now`;
          },
        });
      }),
    );
  messageOption(
    keys
      .command("update <id>")
      .description("Change where a key may be used from: the rule given replaces the old one (connection keys follow their parent)"),
  )
    .option("--ip <range>", IP_HELP, collect)
    .option("--host <name>", HOST_HELP, collect)
    .option("--anywhere", "Remove the rule: the key works from anywhere")
    .action(
      guarded(async (id: string, o: KeysUpdateOpts, cmd: Command) => {
        print(await keysUpdate(clientFor(cmd), id, o), {
          json: isJson(cmd),
          human: (r) => `Updated: ${id} (where: ${whereOf(r as KeyInfo)})`,
        });
      }),
    );
  keys
    .command("list [user]")
    .description("List your own keys (a manager or admin: every key, or the keys of one user)")
    .action(
      guarded(async (user: string | undefined, _o: object, cmd: Command) => {
        print(await keysList(clientFor(cmd), user), {
          json: isJson(cmd),
          human: (r) => {
            const rows = (r as { items: KeyInfo[] }).items.map((k) => [
              k.id, k.user.name, k.label ?? "-", k.prefix, viaOf(k), k.createdAt, k.lastUsedAt ?? "-", expiresOf(k), limitsOf(k),
              k.roles ? formatRolesArg(k.roles) : "-", whereOf(k), k.refusedAt ?? "-", stateOf(k),
            ]);
            return humanList(["id", "user", "label", "prefix", "via", "created", "last used", "expires", "limits", "roles", "where", "refused", "state"], rows);
          },
        });
      }),
    );
  messageOption(
    keys.command("revoke <id>").description("Revoke an API key and its child keys (your own; a manager or admin: anyone's in reach). The owner's last active key cannot be revoked"),
  ).action(
      guarded(async (id: string, o: object, cmd: Command) => {
        print(await keysRevoke(clientFor(cmd), id, o), { json: isJson(cmd), human: () => `Revoked: ${id}` });
      }),
    );
  messageOption(
    keys
      .command("rotate")
      .description("Give your key a new secret and save it in the profile (the old one stops at once); child keys are kept unless --revoke-children"),
  )
    .option("--revoke-children", "Also revoke every child key of this key: use it when the key may have leaked (whoever had it could have made child keys)")
    .action(
      guarded(async (o: { revokeChildren?: boolean }, cmd: Command) => {
        // The connection is checked before any config is read or request is sent: a key from the environment or the local site cannot be saved.
        const connection = connectionFor(cmd);
        if (connection.name === "env" && process.env.FEMTOCMS_URL && process.env.FEMTOCMS_KEY) {
          throw new Error("The key comes from FEMTOCMS_KEY, so the CLI cannot save a new one: rotate with a saved profile (femtocms login), or call POST /api/keys/rotate and store the key yourself");
        }
        if (connection.local) throw new Error("The local site's owner key belongs to femtocms dev and is not rotated");
        print(await keysRotate(clientFor(cmd, connection), connection.name, o), {
          json: isJson(cmd),
          human: (r) => {
            const x = r as KeysRotateResult;
            const [n, what] = o.revokeChildren ? [x.children.revoked, "revoked"] : [x.children.kept, "kept"];
            return `Rotated ${x.id}: new key ${x.keyPrefix}... saved in profile ${x.profile}; ${n} child key${n === 1 ? "" : "s"} ${what}`;
          },
        });
      }),
    );
}
