import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { print, table } from "../output";
import { canManageRole, type UserRole } from "../../../worker/src/core/roles";
import { clientFor, guarded, isJson, messageOption } from "./shared";

/** `collections`: the collections the user is limited to, or null for the whole site (absent from an older site's answers). */
export interface UserRecord { id: string; name: string; role: string; collections?: string[] | null; createdAt: string; removedAt: string | null }

/** "news, events" as ["news", "events"]; the server checks the names. */
const nameList = (list: string): string[] => list.split(",").map((n) => n.trim()).filter((n) => n !== "");

const userPath = (user: string) => `/api/users/${encodeURIComponent(user)}`;

/** Every user (removed ones too), each with the number of its active keys; null where the caller cannot manage the user (their keys are not listed to the caller). */
export async function usersList(client: FemtoClient): Promise<{ items: (UserRecord & { activeKeys: number | null })[] }> {
  const [me, { items }, keys] = await Promise.all([
    client.request<{ user: { role: string } }>("GET", "/api/me"),
    client.request<{ items: UserRecord[] }>("GET", "/api/users"),
    client.request<{ items: { user: { id: string }; revokedAt: string | null }[] }>("GET", "/api/keys"),
  ]);
  const active = new Map<string, number>();
  for (const k of keys.items) if (!k.revokedAt) active.set(k.user.id, (active.get(k.user.id) ?? 0) + 1);
  return {
    items: items.map((u) => ({ ...u, activeKeys: canManageRole(me.user.role as UserRole, u.role as UserRole) ? (active.get(u.id) ?? 0) : null })),
  };
}

/** `collections` (a comma-separated list) limits the user to those collections; leave it out for the whole site (a restored user keeps its stored scope). */
export async function usersAdd(client: FemtoClient, name: string, role: string, collections?: string): Promise<{ user: UserRecord; restored: boolean }> {
  return client.request("POST", "/api/users", { json: { name, role, ...(collections === undefined ? {} : { collections: nameList(collections) }) } });
}

/** A comma-separated list limits the user to those collections; `null` (--all) lifts the limit. */
export async function usersSetCollections(client: FemtoClient, name: string, collections: string | null): Promise<{ user: UserRecord }> {
  return client.request("PATCH", userPath(name), { json: { collections: collections === null ? null : nameList(collections) } });
}

/** The name is sent as typed: the server matches it in any case. */
export async function usersSetRole(client: FemtoClient, name: string, role: string, collections?: string | null): Promise<{ user: UserRecord }> {
  // With a scope the role and the scope change in one request: a manager or admin has none, a submitter needs one.
  const scope = collections === undefined ? {} : { collections: collections === null ? null : nameList(collections) };
  return client.request("PATCH", userPath(name), { json: { role, ...scope } });
}

export async function usersRename(client: FemtoClient, name: string, newName: string): Promise<{ user: UserRecord }> {
  return client.request("PATCH", userPath(name), { json: { name: newName } });
}

/** Removes the user and revokes their keys, without asking (like MCP remove_user): `users add <name>` brings them back. */
export async function usersRemove(client: FemtoClient, name: string): Promise<{ user: UserRecord }> {
  return client.request("DELETE", userPath(name));
}

export function registerUsers(program: Command): void {
  const users = program.command("users").description("Manage users and their roles (manager or admin; a manager manages managers, editors and contributors)");
  users
    .command("list")
    .description('List users: name, role, collections ("-" for the whole site), state, number of active keys ("-" when you cannot manage the user), created')
    .action(
      guarded(async (_o: object, cmd: Command) => {
        print(await usersList(clientFor(cmd)), {
          json: isJson(cmd),
          human: (r) => {
            const rows = (r as Awaited<ReturnType<typeof usersList>>).items.map((u) => [
              u.name, u.role, u.collections?.join(",") ?? "-", u.removedAt ? "removed" : "active", u.activeKeys === null ? "-" : String(u.activeKeys), u.createdAt,
            ]);
            return rows.length === 0 ? "(none)" : table([["name", "role", "collections", "state", "active keys", "created"], ...rows]);
          },
        });
      }),
    );
  messageOption(
    users
      .command("add <name>")
      .description("Add a user, or bring back a removed one. No key is created (use keys create)")
      .requiredOption("--role <role>", "admin | manager | editor | contributor | reader | submitter")
      .option("--collections <a,b>", "Limit the user to these collections (editor, contributor, reader or submitter). A submitter needs them; a manager or admin cannot have them. Without it a restored user keeps the stored ones")
  )
    .action(
      guarded(async (name: string, o: { role: string; collections?: string }, cmd: Command) => {
        print(await usersAdd(clientFor(cmd), name, o.role, o.collections), {
          json: isJson(cmd),
          human: (r) => {
            const { user, restored } = r as { user: UserRecord; restored: boolean };
            return `${restored ? "Restored" : "Added"} ${user.name} (${user.role})`;
          },
        });
      }),
    );
  messageOption(
    users
      .command("set-role <name> <role>")
      .description("Change a user's role (admin | manager | editor | contributor | reader | submitter)")
      .option("--collections <a,b>", "In the same change, limit the user to these collections (a submitter needs them)")
      .option("--all", "In the same change, lift the limit: the whole site (a manager or admin has no limit; a scoped user needs this to become one)")
  )
    .action(
      guarded(async (name: string, role: string, o: { collections?: string; all?: boolean }, cmd: Command) => {
        if (o.all && o.collections !== undefined) throw new Error("Give --collections or --all, not both");
        print(await usersSetRole(clientFor(cmd), name, role, o.all ? null : o.collections), {
          json: isJson(cmd),
          human: (r) => `${(r as { user: UserRecord }).user.name} is now ${(r as { user: UserRecord }).user.role}`,
        });
      }),
    );
  messageOption(
    users
      .command("set-collections <name> [collections]")
      .description("Limit a user to some collections (a comma-separated list such as news,events), or lift the limit with --all (the whole site)")
      .option("--all", "No limit: the user works on the whole site (a submitter cannot)")
  )
    .action(
      guarded(async (name: string, collections: string | undefined, o: { all?: boolean }, cmd: Command) => {
        if ((collections === undefined) === !o.all) throw new Error("Give the collections as a comma-separated list, or --all, not both");
        const { user } = await usersSetCollections(clientFor(cmd), name, o.all ? null : collections!);
        print({ user }, {
          json: isJson(cmd),
          human: () => `${user.name} works ${user.collections ? `only in ${user.collections.join(", ")}` : "on the whole site"}`,
        });
      }),
    );
  messageOption(
    users
      .command("rename <name> <new-name>")
      .description("Rename a user")
  )
    .action(
      guarded(async (name: string, newName: string, _o: object, cmd: Command) => {
        print(await usersRename(clientFor(cmd), name, newName), {
          json: isJson(cmd),
          human: (r) => `Renamed ${name} to ${(r as { user: UserRecord }).user.name}`,
        });
      }),
    );
  messageOption(
    users
      .command("remove <name>")
      .description("Remove a user and revoke all of their keys (users add <name> brings the user back; keys create issues a new key)")
  )
    .action(
      guarded(async (name: string, _o: object, cmd: Command) => {
        print(await usersRemove(clientFor(cmd), name), {
          json: isJson(cmd),
          human: (r) => `Removed ${(r as { user: UserRecord }).user.name}`,
        });
      }),
    );
}
