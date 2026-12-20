# femtocms 0.36.0 design: one role table per user, and delegated invites

Against main 1216875 (0.35.0). Database version 19. Two owner decisions; this spec records them and designs how they land.
On 2026-12-21 the owner approved the 13 calls below, answered the four questions and approved three further proposals
(see Owner answers); this version records those as decided.
"Decided" means the owner decided it. "Recommended" means the owner saw it and did not object. "Proposed" means this spec
designs it and the owner has not seen it. "Designer's call" marks a minor point the builder may change without asking.
The implementation plan is `docs/superpowers/plans/2026-12-21-femtocms-0-36-0-role-table.md`.

## Calls (decided 2026-12-21)

The owner approved items 1 to 13 as written, the three *refined* ones included (4: editor rights on public media only
with `"*": editor`, or as a manager or admin; 6: the manager's reach as refined; 8: activity rows limited to collections
where the user is a contributor or editor, plus public-media rows). The reason follows each dash.

1. manager and admin stay site-wide roles: their table is exactly `{ "*": "manager" }` or `{ "*": "admin" }`. — Their work (the trash, people, the shape of the site) spans the site.
2. Values per collection are `reader`, `contributor` and `editor`. `submitter` stays a service user for forms: its table holds only `submitter` entries for named collections (no `"*"`) and never mixes with other roles. — A submitter key is public: one table that mixed it with reads would make a public key that reads.
3. `"*"` and specific entries may be mixed. A specific entry wins over `"*"`, upward or downward (`{ "*": "reader", "news": "editor" }`, `{ "*": "editor", "payroll": "reader" }`). In a collection that no entry matches, the user is a visitor. — This is the one lookup rule, and it replaces scope.
4. *Refined.* Public media (files that belong to no collection): editor rights only when `"*"` is `editor` (or the role is manager or admin). Any other table that holds a contributor or editor entry gets contributor rights. — Public media is shared by every collection. The literal wording ("the strongest role, capped at contributor without `*`") would give `{ "*": "contributor", "news": "editor" }` editor rights over images on pages where that user cannot publish.
5. Private files keep following the caller's role in their own collection. — It is per collection already.
6. *Refined.* Who manages a user: an admin manages anyone. A manager manages `{ "*": "manager" }` and any table that holds at least one contributor or editor entry, with nothing else in it but reader (and `visitor`) entries. A delegate manages only the users they created. — This keeps the current rule's intent: a table of readers only is a service account (a website's server, `femtocms php`), and an admin sets those up. A person's reader entries next to their working entries are within a manager's reach.
7. The MCP tool list follows the strongest role in the table. Calls are refused per collection, as today. The instructions name the collections and the role in each. — This keeps the tool list small and the refusals exact.
8. *Refined.* Activity log: the caller gets the view of their strongest role, limited to rows of collections where they are a contributor or editor, plus rows about public files. — "Collections they can read" would include reader entries, and the log names drafts that a reader never sees.
9. Delegation goes one level only: an invitee can never be given the invite permission. — A child key cannot make children either.
   (Owner answer 4 adds one way out: an admin may first make an invitee independent; see Independent invitees.)
10. When a delegate is removed or loses the permission, their invitees stay, and managers and admins manage them. — Nothing is deleted on the delegate's account.
11. When a delegate's table is narrowed later, their invitees are not narrowed with it. The answer and the log row name the invitees who are now wider than the delegate, so that an admin decides. — The data never changes silently.
12. admin and manager manage everyone, invitees included (a manager within a manager's reach). — Delegation only adds a manager. It takes nothing away from the others.
13. A delegate may revoke the keys of their own invitees. — The person responsible for a leaked key must be able to stop it.

## Owner answers (decided 2026-12-21)

1. **A table may say `visitor`**, to take a collection out of `"*"`: `{ "*": "reader", "payroll": "visitor" }`. Without it,
   the only way to hide one department's data from a company-wide reader is to list every other collection by name, and that
   list does not cover collections made later.
2. **The permission is named `canInvite`** (CLI `--can-invite` / `--no-can-invite`).
3. **One `users update <name> [--roles <table>] [--can-invite | --no-can-invite] [--name <new>]`** replaces `set-role`,
   `set-collections` and `rename` (plus `--independent`, from answer 4).
4. **Delegation stays one level, with one way out (changed from the proposal).** A delegate can never give `canInvite`, and
   an invitee can never hold it. But an admin may make an invitee **independent** (clear `invited_by`); after that the user is
   like any user a manager or admin added, and may be given `canInvite`. The change is logged. See Independent invitees.

Three further proposals were approved as written: a delegate makes invitations only, never plain keys; a delegate's
`list_users` shows only their invitees; while a delegate holds `canInvite`, they see their invitees' `user.*` and `key.*`
rows in the activity log.

## Intent

The owner wants femtocms to grow from an "agent-native CMS" into an **agent data management system**: one femtocms that a
whole company uses as a business tool, where each department runs its own part. It must stay very small: remove before adding,
one rule set for the CLI, the HTTP API and MCP, never silently ignore mistaken input, and refinement over compatibility
before 1.0. The shape of femtocms is **api, data, schema, role, log**, and a role is a fixed 5W2H: Who (the user), What and
Where (now one table: a role per collection), When, How much and How (the key's expiry, write limits and where rule), Why
(the message).

Two things block company-wide use today:

- **One role per user.** A person who edits their department's collections and only reads the others cannot be expressed.
  "Use two users" (0.25.0's non-goal) does not fit a person and their AI.
- **Only managers add people.** A department head cannot onboard their own team without being given rights over everyone.

Both also help plain CMS use: a site with many authors (an editor in `column`, a contributor in `news`), and an agency
that hands a client one part of a site with the right to invite the client's own writers into that part.

The principle of delegation is the same as for child keys: **never wider than the creator.**

## The role table (decided)

Each user has **one role table**, `roles`: `{ "<collection>": role, "*": role }`. `"*"` means every other collection.
The role and scope pair goes away; scope is now part of the table. No other new concept comes in.

- Today's editor scoped to `news` and `column` becomes `{ "news": "editor", "column": "editor" }`.
- Today's unscoped editor becomes `{ "*": "editor" }`.

**Lookup.** `roleIn(user, c) = roles[c] ?? roles["*"] ?? visitor`. Inside that collection the role then works exactly as
in today's rights table. Outside every entry, the scope rule still applies: reads get what a visitor gets, and writes are refused.

**Valid tables** (anything else is `validation_failed` on `roles`, and every issue names its key as `roles.<key>`):

| Kind | Shape |
|---|---|
| admin, manager | exactly `{ "*": "admin" }` or `{ "*": "manager" }` |
| submitter | 1 to 100 named collections, every value `submitter`, no `"*"` |
| everyone else | 0 to 100 named collections plus an optional `"*"`, at least one entry. Values: `reader`, `contributor` or `editor`, and *Decided* `visitor` (only next to a `"*"` of reader or above, and never as the `"*"` value itself) |

- Keys are collection names (`COLLECTION_NAME_RE`) or `"*"`. Names that match no collection are allowed, as they are in scopes today.
- *Decided (owner answer 1):* `visitor` is the downward override that is otherwise missing. A `visitor` entry where
  `"*"` is missing or is itself `visitor` means nothing, so it is refused rather than stored.
- An entry equal to `"*"` (`{ "*": "editor", "news": "editor" }`) is accepted and stored as given. It is harmless, and
  refusing it would only get in the way when a table is narrowed later. (Designer's call.)
- The owner's table is `{ "*": "admin" }` and cannot change.

**Strongest role** (`topRole(roles)`): the highest value in the table, in the order admin > manager > editor >
contributor > reader, or `submitter` for a submitter table. It decides everything that names no collection: whether the
user may use `/mcp`, whether they can be invited, whether they may make child keys, the media list, `usage`, the view of
the activity log, and the MCP tool list.

**Public media role.** Editor rights on public media when `"*"` is `editor`, `manager` or `admin`. Otherwise contributor
rights, when the strongest role is contributor or editor. A table of readers only has no media rights (call 4).

## Delegated invites (decided)

A user may hold the **invite permission** (*Decided* name `canInvite`, owner answer 2). The holder, a **delegate**:

- **Adds users and invites them,** each new table no wider than their own: for every key in the union of both tables' keys
  plus `"*"`, `roleIn(invitee, k) ≤ roleIn(delegate, k)`, ranked visitor < reader < contributor < editor. Comparing over the
  union also covers the collections that only `"*"` reaches, for example the `"*"` of an invitee against the delegate's own
  `payroll: visitor`. A `"*"` entry is therefore possible only when the delegate holds `"*"` at that level or above. A
  delegate never gives `manager`, `admin` or `submitter`.
- **Manages only the users they created** (decided). The owner chose this over "everyone below me in my collections". A delegate
  may change an invitee's table (within the bound above), remove and restore them, invite them again, and list and revoke
  their keys (call 13).
- **Cannot pass the permission on** (call 9). The invite permission is given only by a manager or an admin.

A user a delegate creates gets `invited_by` = the delegate's id; a user a manager or admin creates gets `NULL`. It changes
only when an admin makes the user independent (it becomes `NULL`; see Independent invitees); nothing else ever sets it.

Details (*Decided* where marked, else *Proposed*):

- An invitee's table must hold at least one contributor or editor entry. A table of readers only is a service account
  (call 6) and cannot be invited anyway. Reader entries beside the working entries are allowed within the bound.
- *Decided:* delegates make invitations only (`invite_user`, `keys create <invitee> --invite`, `POST /api/users/<u>/keys` with
  `invitation: true`), never plain keys: the invitee exchanges the invitation for their own key. Expiry, limits, where and
  `replace` work as for any invitation (`requireUnrestrictedKey` applies as today).
- A delegate must be a person who works somewhere: `canInvite` is refused (`validation_failed` on `canInvite`) on a
  manager, an admin, a submitter, a table of readers only, and a user with `invitedBy` set (`forbidden`, call 9). A change
  that turns a delegate's table into one of those kinds must clear `canInvite` in the same request (`canInvite: false`,
  `--no-can-invite`); otherwise it is refused the same way, never cleared silently.
- Invitees who are wider than their delegate (after the delegate's table was narrowed, call 11) may still be removed by
  the delegate, and their keys revoked. Changing such an invitee's table must bring it within the bound. Inviting them
  again is refused, because it would hand out access wider than the delegate's.
- A delegate restores only removed users they invited. When a manager or admin restores a user, `invited_by` stays as it
  was (only independence clears it).
- `invite_user` without `roles`: a new user gets `{ "*": "editor" }` from a manager or admin, and a delegate must give
  `roles`; a removed user is restored with their stored table (checked like a given one: reach, the bound, invitable);
  an active user keeps theirs. (Designer's call: never widen a restored user by default.)
- A delegate's **child key** may invite, within the delegate's reach. As in 0.34.0, a child key may invite but manages no
  keys (`A child key cannot manage keys`), so revoking an invitee's key needs the delegate's root key. Over MCP, a session
  on a sign-in page can still stop a leak with `remove_user`, or with `invite_user` and `replace: true`.
- *Decided:* a delegate's `list_users` / `GET /api/users` lists only their invitees (removed ones too). Their `GET /api/keys` with no
  user lists their own keys and their invitees' keys, so the CLI's `users list` key column keeps working.
- A manager's or admin's child key may give and take away `canInvite` (it is a people action within a manager's reach).

## Independent invitees (decided 2026-12-21; details proposed)

Owner answer 4: an admin may make an invitee independent, after which the user may be given `canInvite`.

- **Who:** an admin's own (root) key only. A manager, a delegate and an admin's child key (which has a manager's reach)
  are refused. Messages: `Only an admin makes an invitee independent` (hint `Ask an admin.`); on an admin's child key
  `A child key cannot make an invitee independent` (hint `Use your own admin key, not an app's: femtocms users update <name> --independent in a terminal, the HTTP API, or MCP with the key in a header.`).
- **Form:** `PATCH /api/users/:user` `{ "invitedBy": null }`; MCP `update_user` `{ user, invitedBy: null }`; CLI
  `femtocms users update <name> --independent`. `null` is the only value accepted: anything else is `validation_failed` on
  `invitedBy` (`invitedBy can only be cleared (null)`, hint `A user's invitedBy is set only when a delegate invites them.`).
  On a user whose `invitedBy` is already `null` it changes nothing and logs nothing. A removed user is restored first, as for
  any update.
- **With other changes:** `invitedBy: null` may come with `roles`, `name` and `canInvite` in one request; the `canInvite`
  check reads the result, so an admin may write `{ "invitedBy": null, "canInvite": true }`
  (`users update hanako --independent --can-invite`).
- **After it:** the user is like any user a manager or admin added: managers and admins manage them by the usual reach, and
  `canInvite` follows the usual rule (a manager or admin gives it; designer's call: the owner's "an admin may grant" holds,
  and a manager may too, since a manager can add a new user with `canInvite` anyway. The admin's decision is the independence).
- **The former delegate:** a delegate's reach is `invited_by = <their id>`, so they lose the user at once: the user leaves
  their `list_users` and `GET /api/keys`, their changes, removals, invitations and key revokes are refused
  (`You manage only the users you invited`), and their log view no longer shows the user's `user.*` and `key.*` rows (past
  rows too, since the branch reads the current `invited_by`). A delegate write that races the change is refused by its guard
  (`AND invited_by = ?` in the `WHERE`, answered as `changedMeanwhile` or the refusal above).
- **Log:** `user.update` with detail `invitedBy: { from: "<the delegate's user id>", to: null }` (plus whatever else changed).
- **Export and import:** `invitedBy` is exported as stored (`null` after independence). Import refuses `invitedBy` that names
  no user of the file or the user itself, and a user with both `invitedBy` and `canInvite: true` (`validation_failed` on
  `users[i].canInvite`, one level). The named delegate need not hold `canInvite` (they may have lost it; their invitees stay).

## Storage and migration (Proposed)

Database version 19, migration `0017_v19.sql`. `users` is rebuilt the way `0010_v12.sql` rebuilt it (the same
`defer_foreign_keys` handling and the same comments about why; never rename the old table first):

```sql
CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  roles TEXT NOT NULL CHECK (json_valid(roles) AND json_type(roles) = 'object'),
  can_invite INTEGER NOT NULL DEFAULT 0 CHECK (can_invite IN (0, 1)),
  invited_by TEXT,            -- the delegate's user id when a delegate created the user; only independence clears it
  created_at TEXT NOT NULL,
  removed_at TEXT
);
INSERT INTO users_new (rowid, id, name, roles, created_at, removed_at)
  SELECT rowid, id, name,
    CASE WHEN collections IS NULL THEN json_object('*', role)
         ELSE (SELECT json_group_object(value, users.role) FROM (SELECT value FROM json_each(users.collections) ORDER BY value)) END,
    created_at, removed_at FROM users;
-- DROP TABLE users; ALTER TABLE users_new RENAME TO users; (as 0010)
CREATE INDEX users_invited_by ON users (invited_by) WHERE invited_by IS NOT NULL;
UPDATE settings SET value = '19' WHERE key = 'schema_version';
```

- **One JSON column, not a `user_roles` table.** The key lookup (`keyStatement`) already reads the user's row with the
  key, so `u.roles` and `u.can_invite` replace `u.role` and `u.collections` in the same statement: **no extra D1 read on any
  request**. Writes stay a single guarded `UPDATE` (`AND roles = ?` with the text that was read, as `AND role = ?` works today).
  Values are checked in code (`checkedRoles`). A side table would need several statements per change and would make the
  concurrency guards harder.
- **Stored form:** `"*"` first, then names sorted, as compact JSON (`{"*":"reader","news":"editor"}`, what `JSON.stringify`
  and SQLite's `json_object` both write). The code writes this form, and equality guards compare the text that was read.
- `role` and `collections` are dropped. SQL that tested `role` moves to small helpers in `users.ts` built on
  `json_each(<alias>.roles)`: `submitterSql(a)` (`EXISTS (... value = 'submitter')`), `staffSql(a)` (has an admin, manager,
  editor or contributor entry), and `inReachSql` (below).
- Upgrade prints **Action needed** (see Docs): CLI flags, HTTP fields and MCP arguments change. The data moves by itself.

## How access asks "role in this collection" (Proposed)

`ctx.role` keeps its name and becomes **the strongest role in the table**. That keeps every gate that names no collection
correct without change: `requireAdmin`, `requireManager`, `canManagePeople`, the `public` and `submitter` checks (submitter
tables are never mixed), `http/cache.ts` and `render-endpoint.ts`. `CallerUser.collections` goes and `CallerUser` gains
`roles` and `canInvite`. `scope.ts` becomes `role-table.ts`, the one hub:

- `roleIn(ctx, c): Role`: the table's role in `c`, or `"public"` (no entry, or `visitor`).
- `readRoleIn(ctx, c)`: `roleIn`, with `submitter` read as `"public"` (today's `roleIn`).
- `assertRoleIn(ctx, c)`: refuses a write where `roleIn` is `"public"`, before anything is said about the collection (today's `assertInScope`).
- `collectionsAtLeast(ctx, min)`: `{ all: true, except: string[] }` when `"*"` ≥ `min` (except: the named entries below `min`),
  else `{ all: false, only: string[] }`. Every SQL filter by collection comes from this one function (`collectionsSql(ctx, min, column)`).
- `publicMediaRole(ctx)`: `editor`, `contributor` or `null` (call 4).
- Pure helpers in `roles.ts` (the CLI imports them): `checkedRoles` / `parseRolesArg` (the CLI short form), `topRole`,
  `roleRank`, `widerKeys(invitee, delegate)` (the keys where an invitee is wider), `canManageUser(actor, target)`.

What each module asks:

| Module | Today | 0.36.0 |
|---|---|---|
| `access.ts` | `assertInScope` and then `canPublish(ctx.role)` / `isStaff(ctx.role)` in `assertCanPublish`, `assertCanCreate`, `assertCanEdit`, `assertCanTrash` | `assertRoleIn`, then the same checks on `roleIn(ctx, c)`. The submitter branch of `assertCanCreate` checks `roleIn(ctx, c) === "submitter"` |
| `access.ts` media | `canChangeAnyMedia`, `canChangeMediaOf`, `limitedMediaWho`, `assertCanCopyPublic`, `assertCanChangeMedia` read `scopeOf` | `collection === null ? publicMediaRole(ctx) === "editor" : roleIn(ctx, c)` is editor or above. `canChangeAnyMedia` = public media role editor |
| `access.ts` `assertStaff(ctx)` | role is staff | unchanged meaning, now "staff somewhere" (strongest role). Callers that have a collection (`revisions`, `preview`, `batch`, `entries.writeTarget`) also check `roleIn` |
| `entries.ts` | `assertInScope`, `roleIn`, `ctx.role === "submitter"` (lines 155, 175, 221, 242, 329, 360, 502, 522) | `assertRoleIn`, `readRoleIn`, and `roleIn(ctx, c) === "submitter"` |
| `write-plan.ts`, `batch.ts`, `preview.ts`, `revisions.ts` | `ctx.role === "submitter"`, `assertInScope`, `inScope` | `roleIn(ctx, c)`. Revisions and preview need a staff role in `c` |
| `collections.ts` `listCollections` | scope list, or public only for visitors | `collectionsSql(ctx, "reader")`; visitor and submitter unchanged. `getCollection` uses `readRoleIn` |
| `media-access.ts` `mediaOpenSql` | private files of scope collections | private files of `collectionsAtLeast(ctx, "reader")` |
| `media-usage.ts` (prune) | unscoped editor | public media role editor. *Proposed:* only private files of `collectionsAtLeast(ctx, "editor")` are moved (a downward override such as `payroll: reader` must not let prune trash payroll's files) |
| `media-delete.ts` `namedUses` | `inScope` | readable (`readRoleIn` is not `"public"`) |
| `media-upload.ts`, `media-forms.ts`, `media-sessions.ts` | `ctx.role === "submitter"`, `assertInScope` | unchanged for the submitter test (strongest role). `private=` / `for=` need staff (or submitter, for `for`) in that collection |
| `trash.ts` | scope lists entries and media, never collections | entries of `collectionsAtLeast(ctx, "contributor")`, media that can be opened, and collections only when `"*"` ≥ contributor (minus those below it). Restore uses `roleIn` |
| `balance.ts`, `stats.ts`, `present.ts`, `query.ts` | `roleIn` | `readRoleIn` (no other change) |
| `activity.ts` | scope branches; `inReachSql` for managers | staff view: `collectionsAtLeast(ctx, "contributor")`. With `all`, walk the log with `collection NOT IN (except)`; with `only`, one branch per name, as today. A delegate also gets the branch below |
| `users.ts` | `role`, `collections`, `assertScopeFitsRole`, `assertInReach`, `assertGrantable`, `inReachSql` | `roles`, `canInvite`, `invitedBy`, `checkedRoles`; the reach rules below |
| `keys.ts` | `u.role AS user_role`, `(role = 'submitter') = ?`, `u.role NOT IN ('reader','submitter')` (child keys) | `u.roles`, `submitterSql`, `staffSql`. Delegate paths in `listKeys`, `revokeKey` and `createKey` (invitations only) |
| `invitations.ts` | `checkedRole`, `assertInvitableRole(role)`, `TICKET_SELECT u.role` | `checkedRoles`, invitable = strongest role is staff, `u.roles` for `mcpRefusal(topRole)` |
| `key-auth.ts`, `context.ts`, `http/auth.ts` | `u.role, u.collections` | `u.roles, u.can_invite`; `ctx.role = topRole(roles)` |
| `oauth/routes.ts`, `handover.ts` | `mcpRefusal(role)`, `ROLE_LINE[role]` | `topRole`. The note names the table (`as hanako (editor in news, column)`) and keeps the line of the strongest role |
| `transfer.ts` | `role`, `collections` | see Export and import |
| `mcp/server.ts`, `mcp/instructions.ts` | `mcpRights(role, scoped)`, `assertInScope` in `create_entry` | see MCP |
| `http/routes.ts` | `role`, `collections` bodies; `ctx.role === "submitter"` | see HTTP |

**Who manages whom** (replaces `canManageRole`, `assertInReach`, `assertGrantable`, `inReachSql`):

- An admin's root key manages anyone. An admin's child key has a manager's reach (0.34.0, unchanged).
- Manager reach (call 6): not the owner, and either `{ "*": "manager" }`, or no value outside reader, contributor and
  editor with at least one contributor or editor. In SQL: `id != 'u_owner' AND NOT EXISTS (SELECT 1 FROM json_each(roles)
  WHERE value NOT IN ('manager','editor','contributor','reader','visitor')) AND EXISTS (SELECT 1 FROM json_each(roles) WHERE value IN
  ('manager','editor','contributor'))`. A manager gives only tables within that reach.
- Making an invitee independent: an admin's root key only (see Independent invitees).
- Delegate reach: `invited_by = <caller id>`. The write also guards that the delegate is unchanged:
  `AND EXISTS (SELECT 1 FROM users d WHERE d.id = ? AND d.can_invite = 1 AND d.removed_at IS NULL AND d.roles = ?)`, using the
  table the request authenticated with, so a delegate who was narrowed or demoted meanwhile writes nothing (`changedMeanwhile`).
  A delegate's grant is checked with `widerKeys(newTable, ctx.user.roles)`, which must be empty.
- The checks run in today's order: the role given, then the target in reach, then the write, which repeats the guards in its `WHERE`.

## Surfaces (Proposed)

**User object** (HTTP, MCP, `--json`): `{ id, name, roles, canInvite, invitedBy, createdAt, removedAt }`. `invitedBy` is
the delegate's user id, or `null`. `GET /api/me` answers `{ user: { id, name, roles, canInvite, role } }`, where `role` is
the strongest role, so a client need not compute it. (Designer's call: keep `role` there, read-only.)

**HTTP**

- `POST /api/users` `{ name, roles, canInvite? }`. `PATCH /api/users/:user` `{ name?, roles?, canInvite?, invitedBy? }`
  (`invitedBy` takes only `null`: Independent invitees). `roles` always replaces the whole table and never merges.
- `role` and `collections` are refused as unknown keys (`422 validation_failed`, as every unknown property), with the hint `role and collections became one table in
  0.36.0: {"roles": {"*": "editor"}} or {"roles": {"news": "editor"}}`.
- `requireManager` before the body (on `POST`/`PATCH /api/users` and `POST /api/users/:user/keys`) becomes `requirePeopleCaller`
  (a manager, an admin or a delegate). The remaining checks are in core.
- A `PATCH` that narrows a delegate answers `{ user, widerInvitees: ["hanako", ...] }`. The key is present only when that
  list is not empty (designer's call).

**CLI**: one form, no `--role` or `--collections` (owner answer 3).

```sh
femtocms users add akiko --roles news=editor,column=editor
femtocms users add hanako --roles reader,news=editor          # a bare role is "*": reader everywhere else
femtocms users add sales-head --roles editor,payroll=visitor --can-invite
femtocms users add contact-form --roles inquiries=submitter
femtocms users update akiko --roles editor                    # replaces the table
femtocms users update akiko --can-invite | --no-can-invite | --name aki
femtocms users update hanako --independent                    # admin: clears invitedBy (Independent invitees)
femtocms users list    # name, roles (same short form), invites (yes, or -), invited by, state, active keys, created
```

- The short form is a comma list of `<collection>=<role>` entries and at most one bare role, which stands for `"*"`.
  `'*=reader'` is accepted too (quoted, because zsh expands `*`). The parsing is in `roles.ts` and is pure. The server
  checks the result.
- Removed: `users set-role`, `users set-collections`, `users rename`. Commander refuses an unknown option. The builder adds
  a hint that names `--roles` and `users update` when `--role` or `--collections` is given (designer's call on how).
- `login`, `keys create --invite` (client-side checks for reader and submitter), `php` (`femtocms-render` gets
  `{ "*": "reader" }`, and its existence check reads `roles`) and `guide` (the form recipes use `--roles inquiries=submitter`
  and `--roles reservations=reader`) move to `roles`.

**MCP**

- `invite_user` `{ user, roles?, label?, website?, replace?, expiresAt?, limits?, where? }`. `roles` defaults to
  `{ "*": "editor" }` for a manager or admin (today's default) and is required from a delegate: no default is safe, and the
  refusal names the delegate's own table. `update_user` `{ user, roles?, name?, canInvite?, invitedBy? }` (`invitedBy`: `null` only). Both take `roles` as an
  object whose values are `reader`, `contributor`, `editor`, `visitor`, `manager` or `admin`. As today, no tool gives
  `submitter`. Re-inviting an active user with another table is `conflict`, as today.
- `list_users` returns the user object.
- **Rights** (they decide the tools and the instructions): `{ top, publish: some entry is editor or above, anyMedia: public media role editor, people: "all" | "invitees" | null, emptyTrash, admin }`.
  The people tools (`invite_user`, `update_user`, `remove_user`, `list_users`) are registered for `people !== null`, and
  their descriptions differ for `"invitees"`.
- **tools/list cache key:** `JSON.stringify([rights, caps])`. The descriptions depend only on these. The table itself is
  not in the key (it goes only into the instructions, which are not cached). A site has a handful of rights shapes, well
  within `MAX_TOOL_LISTS` (32).
- **Instructions** name the table ("Your roles: editor in news and column; reader in every other collection; none in
  payroll"). The workflow step says that `list_collections` holds what the user may read. A delegate gets the line "invite
  people into the collections you work in, at or below your own role there, and change or remove only the people you invited".
- `create_entry` asks `assertRoleIn` in place of `assertInScope`.

**Export and import**: the user objects in an export become `{ id, name, roles, canInvite, invitedBy, createdAt, removedAt }`.
The file's `version` stays 1. Import also takes the shape from before 0.36.0 (`role` plus `collections`), mapped exactly
as the migration maps it, so that sites exported by 0.35.x still move. A user that has both `roles` and `role` is
`validation_failed`. `invitedBy` must name another user in the same file, and a user with `invitedBy` cannot have
`canInvite: true` (see Independent invitees). Import runs `checkedRoles`, the `canInvite` kind rule and the submitter key rule
(today's line 452) on the table. `deploy`, which copies local users through export and import, follows.

## Activity log (Proposed; the delegate's view is decided)

- `user.add` detail `{ roles, canInvite? }` (plus `restored`). `user.update` detail `{ roles: {from, to}, canInvite: {from, to},
  name: {from, to}, invitedBy: {from, to: null}, widerInvitees? }`, with only what changed. Rows written before 0.36.0 keep `role` and `collections`
  (the log is never rewritten), and the reference says so.
- A delegate is the row's `user` on the rows they cause. No separate `invitedBy` is needed in the detail.
- **What a delegate reads** (*Decided*): the view of their strongest role (call 8), plus, while they hold `canInvite`, `user.*` and
  `key.*` rows whose target is one of their invitees (or an invitee's key), with `keyId` and `connection` set to `null`. This is one more branch in the
  union and one more `OR` when the log is walked. It is how a delegate sees a `key.reuse` row (a stolen invitation) for the
  people they are responsible for.
- A manager hides the key rows of users outside their reach, as today, now by the current table (`inReachSql`).

## Refusals (Proposed texts; all `403 forbidden` unless said otherwise)

| Case | Message | Hint |
|---|---|---|
| Write where the user has no role | `This key has no role in "<c>"` (the name as sent; the same for a collection that does not exist) | `Your roles: <table>. Ask a manager or admin to give you a role in "<c>".` |
| Role too low in that collection | today's text (for example `Publishing or unpublishing requires the editor, manager or admin role`) | today's hint, starting with `Your role in "<c>" is <role>.` when the table has more than one entry |
| Delegate acts on someone they did not invite | `You manage only the users you invited` | `Ask a manager or admin to change "<name>".` |
| Delegate gives more than they have | `A user you invite gets no more than you have` | `Wider than yours in: news (editor; you are contributor), * (reader; you are visitor in payroll). Give a lower role there, or ask a manager or admin.` |
| Delegate gives manager, admin or submitter, or a table of readers only | `You can give only reader, contributor and editor, with at least one contributor or editor` | `Ask a manager or admin for anything else.` |
| Delegate gives `canInvite` | `Only a manager or admin gives the invite permission` | — |
| `canInvite` for an invitee | `"<name>" was invited by <delegate>, so they cannot invite others` | `Delegation goes one level only. An admin can make them independent first: femtocms users update <name> --independent.` |
| Independence by anyone but an admin's root key | `Only an admin makes an invitee independent` (an admin's child key: `A child key cannot make an invitee independent`) | see Independent invitees |
| Re-invite of an invitee who is wider than the delegate | `"<name>" now has more than you have, so you cannot invite them again` | `Narrow their roles first (users update), or ask a manager or admin.` |
| Delegate makes a plain key | `You can make only invitations` | `femtocms keys create <user> --invite (MCP invite_user).` |
| Invalid table, `canInvite` on the wrong kind | `422 validation_failed`, issues on `roles.<key>` or `canInvite` | names the shapes in the Role table section |

## Docs (reference.md and others)

- **Users and roles:** the model paragraph (role table on the user; expiry, limits and where on the key). The rights table
  stays per role, with one line saying a role applies in the collections its table gives it. The "five-plus-one" order stays.
  The table rows that say "limited to some collections" become "an editor in that collection", and public media follows
  call 4. A child-key note is unchanged.
- **"Scope: limit a user to some collections"** is replaced by **"Role table: a role per collection"**: the shapes, the
  lookup, `"*"`, `visitor`, the strongest role, public media, who sets it, and restore (a table given replaces the stored
  one; `users add` always needs `--roles`).
- New **"Delegated invites"** section: what a delegate may do, the "no wider" rule with a worked example, one level, what
  happens when a delegate is removed or narrowed, independence (`--independent`, admin only), keys, and the activity log.
- **"What a manager may do with people"** follows call 6. **Submitter**, **Private files** ("follows the caller's role in
  its collection"; "an editor limited to some collections" becomes "an editor in that collection"), **Media and files**,
  **Uploading**, **Activity log** (visibility table and `detail` shapes), **Your own keys** (the "Be invited" row: a table
  whose strongest role is staff), **Invitations**, **Two worked examples** (A does news, B does columns with `--roles`), and
  **From build to handover** gains a department head who is a delegate.
- **CLI, HTTP API, MCP tools, Export and import, Database version (19), Upgrade** (Action needed: `--role` / `--collections`
  / `set-role` / `set-collections` / `rename` become `--roles` and `users update`; HTTP `role` / `collections` become `roles`;
  MCP `role` / `collections` become `roles`; existing users are migrated in place).
- README (roles paragraph and the use-case table: "a department runs its own part"), `guide.ts`, `php.ts`, CHANGELOG, upgrade notes.

## Performance

- Authenticating a request: the same single statement, with `u.roles, u.can_invite` in place of `u.role, u.collections`. No new read.
- `roleIn` is a lookup in an object that is already in memory. The SQL filters bind one JSON list, as scopes do today.
- Delegate checks read the target user, which is already read today (`findUser`). Narrowing a delegate costs one query of
  their invitees, and only on that write. A delegate's `list_users` filters by `users_invited_by`.
- Activity log with `"*"`: the log is walked as for an unscoped user today, with `NOT IN (except)`. Without `"*"`: one
  branch per collection, as today.

## Test plan

- **Unit (pure):** `checkedRoles` covers every valid and invalid shape in the table above, `parseRolesArg` (bare role,
  `*=`, duplicates, two bare roles), `topRole`, `roleRank`, `widerKeys` (including the carve-out case), `canManageUser`,
  and `collectionsAtLeast` for each `min` (`all` with `except`, and `only`).
- **Converted:** every scope test becomes a table test with the same expected result (`{ news: "editor" }` behaves as the
  old scope `news` with role editor). That is the proof that nothing moved.
- **New per collection:** `{ "*": "reader", news: "editor" }` publishes in news, reads but cannot write in column, reads
  private collections, lists media, cannot prune, and gets contributor rights on public media. `{ "*": "editor", payroll:
  "reader" }` reads payroll but cannot write there, has editor rights on public media, and prune leaves payroll's private
  files alone. `{ "*": "editor", payroll: "visitor" }` gets visitor reads in payroll. Trash list, activity rows, the MCP tool
  list and instructions, the `expand` of a reference into a reader collection and into a visitor collection, and stats and
  balance on a reader collection.
- **Delegation:** creating within the bound passes. Refused: wider in a named collection, a wider `"*"` against a
  carve-out, manager, admin, submitter, a table of readers only, `canInvite`, an invitee getting `canInvite`, a plain key,
  and acting on a non-invitee. Invitations with expiry, limits, where and replace work. A delegate's child key may invite
  but cannot revoke. A delegate's root key revokes an invitee's key. The delegate is removed: a manager manages the invitees,
  and the delegate's keys no longer manage them. The delegate is narrowed: `widerInvitees` appears in the answer and in the
  `user.update` row, the delegate may still remove the invitee and revoke their keys, and re-inviting is refused. Concurrency:
  narrow the delegate between their auth and their write (the guard refuses).
- **Independence:** an admin's root key clears `invitedBy` (logged with `invitedBy: {from, to: null}`), alone and together
  with `canInvite: true`; a manager, a delegate and an admin's child key are refused; any value but `null` is
  `validation_failed`; afterwards the former delegate can no longer list, change, remove, invite or revoke for the user, and no
  longer sees the user's rows in the log; a delegate write racing the change is refused.
- **Migration:** a v18 database with an owner, an unscoped manager, a scoped editor, a scoped submitter with keys, a reader,
  and a removed scoped user becomes v19 with the mapped tables, rowids kept, keys still referencing their users, and
  `users list` in the same order.
- **Export and import:** a round trip of the new shape. A 0.35.0 file (`role` plus `collections`) is imported and mapped.
  Both shapes in one user, an `invitedBy` that names no user in the file (or the user itself), and `invitedBy` with
  `canInvite: true`, are refused.
- **Surfaces:** HTTP `role` and `collections` give `422` with the hint. The CLI `--role` gives the hint. The MCP schemas
  refuse `submitter` in `roles`. The tools/list cache gives one entry per rights shape, and a delegate's list differs
  from a manager's.
- **Reads per request:** the existing query-count tests (an authenticated read, a write, an MCP `tools/list`) show the same
  number of D1 statements as on 0.35.0.
- **Real Cloudflare acceptance** (a throwaway site, destroyed afterwards; deployed with the 0.35.0 CLI, then upgraded):
  1. Before the upgrade, make a scoped editor, an unscoped contributor, a submitter with a form key and a reader. After
     `upgrade`, `users list` shows the mapped tables, and every old key still works with the same reach (publish in scope,
     refused outside, the form still posts).
  2. Give one person `{ "*": "reader", news: "editor" }` over the CLI. Check over HTTP and over MCP (key in a header) that
     they publish in news, are refused in column with the new text, and that `tools/list` and the instructions show their roles.
  3. Make a delegate (`--can-invite`). From the delegate's MCP sign-in session, `invite_user` someone within the bound
     (accepted) and someone wider (refused). The invitee exchanges the ticket. The delegate revokes the invitee's key from
     the CLI with a root key. Narrow the delegate as a manager and read `widerInvitees` and the log row.
  4. Export, then import into a second throwaway site. Compare `users list`.
  5. Compare the D1 rows read per request with the same calls on 0.35.0 (`wrangler d1 insights`, or the `meta` the
     guarded DB logs). They must not grow.

## Out of scope

- Delegating the shape of the site: creating or changing collections stays with an admin.
- Approval workflows (two approvals, sign-off chains). The AI and review requests cover them, as today.
- Departments, groups or teams as a new object (giving one table to many users at once). The AI writes each user's table.
- Per-collection manager or admin (emptying one collection's trash, per-collection people management beyond the
  delegate's own invitees).
- Key tables (narrowing a key below its user's table). Keys keep only expiry, limits and where.
- Multi-level delegation. Narrowing invitees automatically when their delegate is narrowed. Moving an invitee to another
  delegate (independence only clears `invited_by`).
- Row-level and field-level permissions.

## Left to the builder

- File and helper names (`role-table.ts`, `collectionsSql`, `requirePeopleCaller`), the exact wording of hints and of how
  a table is written in prose, and test layout.
- Whether `assertStaff`'s refusal for a table of readers only says "in no collection".
- How the CLI shows a hint for the removed flags.
